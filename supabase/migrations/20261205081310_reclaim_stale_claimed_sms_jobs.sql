-- Reclaim stale explicit-stop claim rows in the inbound sweep (PR #2442 round 6).
--
-- A crash between the claim insert and the settle orphans a claimed row,
-- and a crash while confirming orphans a confirming row. Neither is ever
-- reclaimed by the processing-only sweep, so the text is lost. The
-- inbound sweep (voice_run_maintenance_sweeps) now also reclaims them.
-- Claimed rows have processing_started_at NULL, so staleness is by
-- created_at. A stale claimed row whose stop was already handled (an
-- sms_opt_outs row exists for the sender) settles to done with the reply
-- suppressed; otherwise it goes back to pending with the reply
-- unsuppressed, so the worker still processes the text. A stale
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
  n_claimed_done int;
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

  -- Settle orphans whose stop was already handled (an opt-out row
  -- exists): the stop was stored by another attempt, so the text needs
  -- no further processing and no second confirmation.
  update sms_inbound_jobs j
  set
    status = 'done',
    suppress_reply = true,
    processing_started_at = null,
    updated_at = now()
  where j.status = 'claimed'
    and j.created_at < now() - p_stale
    and exists (
      select 1
      from sms_opt_outs o
      where o.business_id = j.business_id
        and o.sender_e164 = j.customer_e164
    );
  get diagnostics n_claimed_done = row_count;

  -- Requeue orphans whose stop was never handled, so the worker still
  -- processes the text. The reply is unsuppressed, like a normal
  -- pending row: the worker gates its reply on suppress_reply.
  update sms_inbound_jobs j
  set
    status = 'pending',
    suppress_reply = false,
    processing_started_at = null,
    updated_at = now()
  where j.status = 'claimed'
    and j.created_at < now() - p_stale
    and not exists (
      select 1
      from sms_opt_outs o
      where o.business_id = j.business_id
        and o.sender_e164 = j.customer_e164
    );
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

  return coalesce(n, 0) + coalesce(n_claimed_done, 0) + coalesce(n_claimed_pending, 0) + coalesce(n_confirming, 0);
end;
$$;

grant execute on function sms_reclaim_stale_processing_jobs(interval) to service_role;
