-- Re-kick admin ops jobs whose chain call was lost.
--
-- The worker saves the row and then makes one HTTP call to start the next
-- box. A lost call leaves status running, lease_until null, and
-- inflight_index null, and nothing retries it. Job 784a7af5 sat at step
-- 4/6 for 30 minutes on 2026-10-17.
--
-- stall_kicks counts those re-kicks. The worker's save does not write the
-- column, so the count survives the next box. stall_alerted_at is set once
-- the ops mail has gone out. No new table, so the existing service_role
-- grant on admin_ops_jobs covers the columns.

alter table public.admin_ops_jobs
  add column if not exists stall_kicks integer not null default 0;

alter table public.admin_ops_jobs
  add column if not exists stall_alerted_at timestamptz;

comment on column public.admin_ops_jobs.stall_kicks is
  'How many times the stall sweep re-sent the worker kick after the chain call was lost. The worker save does not reset it.';

comment on column public.admin_ops_jobs.stall_alerted_at is
  'When the ops alert fired because stall_kicks passed the sweep limit. Null means not alerted yet.';

create extension if not exists pg_cron;
create extension if not exists pg_net;

do $unschedule$
begin
  perform cron.unschedule('edge-admin-ops-stall-sweep')
  where exists (
    select 1 from cron.job where jobname = 'edge-admin-ops-stall-sweep'
  );
end
$unschedule$;

-- Every minute. The route ignores a row touched in the last two minutes,
-- and the kick itself returns 202, so 60s covers the chain.
select cron.schedule(
  'edge-admin-ops-stall-sweep',
  '* * * * *',
  $$
  select net.http_post(
    url := public._cron_vault_read('edge_base_url') || '/functions/v1/admin-ops-stall-sweep',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || public._cron_vault_read('internal_cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
  $$
);
