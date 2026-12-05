-- Reclaim stale explicit-stop claim rows in the inbound sweep (PR #2442 round 6, revised round 7).
--
-- A crash between the claim insert and the settle orphans a claimed row,
-- and a crash while confirming orphans a confirming row. Neither is ever
-- reclaimed by the processing-only sweep, so the text is lost. The
-- inbound sweep (voice_run_maintenance_sweeps) now also reclaims them.
-- Claimed rows have processing_started_at NULL, so staleness is by
-- created_at. Round 7: a stale claimed row ALWAYS returns to pending with
-- the reply unsuppressed, so the worker classifies it and alerts the
-- owner. The sweep never closes a stale claimed job based on a per-sender
-- opt-out row: that row is per sender, not per event, so an old stop
-- would drop a wants_human or not_now text with no owner alert. A stale
-- confirming row always goes back to pending: its opt-out may be written
-- but its confirmation may not have gone out, so the worker finishes it
-- under this event's idempotency key. The function still returns the
-- total count reclaimed (processing + claimed + confirming).

create or replace function sms_reclaim_stale_processing_jobs(p_stale interval default interval '15 minutes')
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  n int;
  n_claimed_pending int;
  n_confirming int;
begin
  update sms_inbound_jobs
  set
    status = 'pending',
    processing_started_at = null,
    updated_at = now()
  where status = 'processing'
    and processing_started_at is not null
    and processing_started_at < now() - p_stale;
  get diagnostics n = row_count;

  -- Requeue orphaned claimed rows so the worker still processes the
  -- text. The reply is unsuppressed, like a normal pending row: the
  -- worker gates its reply on suppress_reply. Never settle on a
  -- per-sender opt-out row: only the worker, classifying this event's
  -- text, may decide it is a stop.
  update sms_inbound_jobs j
  set
    status = 'pending',
    suppress_reply = false,
    processing_started_at = null,
    updated_at = now()
  where j.status = 'claimed'
    and j.created_at < now() - p_stale;
  get diagnostics n_claimed_pending = row_count;

  -- A confirming row is a stop whose opt-out may be written but whose
  -- confirmation may not have gone out. Always requeue it: the worker
  -- finishes it under this event's idempotency key, so a confirmation
  -- that already went out is deduped and one that did not is sent.
  update sms_inbound_jobs j
  set
    status = 'pending',
    suppress_reply = false,
    processing_started_at = null,
    updated_at = now()
  where j.status = 'confirming'
    and j.created_at < now() - p_stale;
  get diagnostics n_confirming = row_count;

  return coalesce(n, 0) + coalesce(n_claimed_pending, 0) + coalesce(n_confirming, 0);
end;
$$;

grant execute on function sms_reclaim_stale_processing_jobs(interval) to service_role;
