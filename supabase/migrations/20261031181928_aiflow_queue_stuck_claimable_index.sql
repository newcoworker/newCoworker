-- queue-health-index
--
-- CREATE INDEX CONCURRENTLY cannot run here. Supabase CLI 2.78.1 (the
-- version CI pins) applies each migration file inside a transaction, and
-- the database rejects CONCURRENTLY in that block. Same constraint as
-- 20261022235648_vps_box_events_kind_observed_index.sql.
--
-- The claimable index is partial: status = 'queued' and queued_since is
-- not null. Measured 2026-10-31: 201 queued rows out of 4144 ai_flow_runs.
-- The build scans that table and writes about 201 index entries, not one
-- per finished run. It takes SHARE for that short build, not ACCESS
-- EXCLUSIVE, and it is its own migration so the column-add lock is already
-- gone. The expression is inlined. An index that calls
-- ai_flow_run_claimable_at would check EXECUTE as the role doing the
-- insert, and that function is revoked from authenticated.
--
-- system_logs already has idx_system_logs_created (created_at) and
-- idx_system_logs_business_created (business_id, created_at desc). The
-- incident read is created_at >= p_since plus a short event list, across
-- every business. The created_at index can serve the time bound and then
-- filter event. The partial index below keeps that 14 day read on the
-- health events only.

set local lock_timeout = '5s';
set local statement_timeout = '180s';

create index if not exists ai_flow_runs_queued_claimable_idx
  on public.ai_flow_runs (
    business_id,
    (greatest(coalesce(earliest_claim_at, queued_since), queued_since)),
    id
  )
  where status = 'queued' and queued_since is not null;

create index if not exists system_logs_queue_health_event_idx
  on public.system_logs (business_id, created_at desc, id desc)
  where event in (
    'aiflow_queue_stuck',
    'aiflow_queue_stuck_clear',
    'aiflow_queue_stuck_pending',
    'aiflow_queue_stuck_pending_clear',
    'aiflow_calendar_precheck_burst',
    'aiflow_calendar_precheck_burst_clear'
  );
