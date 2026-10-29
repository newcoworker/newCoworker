-- Shared VPS worker heartbeat system (all 7 per-tenant workers).
--
-- PR #2131 (AiFlow VPS worker) designed a single-purpose
-- `aiflow_worker_heartbeats` table (business_id, last_seen_at). This shared
-- table SUPERSEDES that design: one table, with worker_type as a dimension,
-- so all seven workers (aiflow, coworker, messenger, social, email, sms,
-- outreach) report to the same place and one sweeper covers all of them.
-- If the AiFlow-specific heartbeat follow-up already merged its own table,
-- a follow-up migration copies its rows here with worker_type = 'aiflow'
-- and drops the old table; do not run both systems.
--
-- Protocol (full spec in vps/worker-heartbeat-protocol.md):
--   - Each VPS worker upserts its row every 60s via
--     record_vps_worker_heartbeat(business_id, worker_type, worker_version).
--   - The fallback sweeper (pg_cron every 2 min -> Edge bridge
--     vps-worker-fallback-sweep -> /api/internal/vps-worker-fallback-sweep)
--     treats a heartbeat older than 5 minutes as stale.
--   - A stale heartbeat WITH queued work for that worker type sets
--     fallback_active = true and logs a warn row to system_logs. The flag is
--     the contract: each worker type's central path claims that tenant's
--     work while the flag is set (central ai-flow-worker claims globally
--     today; once central claim exclusion lands, it must exempt
--     fallback_active tenants). When the heartbeat resumes, the sweeper
--     clears the flag and logs deactivation. The sweeper itself never
--     executes runs; it only flips the flag and logs.
--   - A heartbeat row existing at all means the tenant HAS a VPS worker
--     deployed. Tenants with no row were never migrated; their central
--     sweeps remain primary and need no fallback.

create table if not exists public.vps_worker_heartbeats (
  business_id uuid not null references public.businesses(id) on delete cascade,
  worker_type text not null check (worker_type in (
    'aiflow', 'coworker', 'messenger', 'social', 'email', 'sms', 'outreach'
  )),
  last_seen_at timestamptz not null default now(),
  worker_version text,
  fallback_active boolean not null default false,
  fallback_activated_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (business_id, worker_type)
);

comment on table public.vps_worker_heartbeats is
  'One row per (business, worker type) for per-tenant VPS workers. Workers upsert every 60s; the fallback sweeper treats last_seen_at older than 5 minutes as stale.';

create index if not exists idx_vps_worker_heartbeats_stale
  on public.vps_worker_heartbeats (worker_type, last_seen_at);

alter table public.vps_worker_heartbeats enable row level security;
grant select, insert, update, delete on table public.vps_worker_heartbeats to service_role;

-- Heartbeat upsert. Workers call this via PostgREST .rpc() with the service
-- role key. It deliberately does NOT clear fallback_active: only the
-- sweeper clears the flag, so activation/deactivation is logged exactly once
-- per transition.
create or replace function public.record_vps_worker_heartbeat(
  p_business_id uuid,
  p_worker_type text,
  p_worker_version text default null
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $fn$
begin
  insert into public.vps_worker_heartbeats
    (business_id, worker_type, last_seen_at, worker_version, updated_at)
  values (p_business_id, p_worker_type, now(), p_worker_version, now())
  on conflict (business_id, worker_type)
  do update set
    last_seen_at = now(),
    worker_version = excluded.worker_version,
    updated_at = now();
end;
$fn$;

comment on function public.record_vps_worker_heartbeat(uuid, text, text) is
  'Upsert a VPS worker heartbeat row. Called by VPS workers every 60s with the service role key.';

grant execute on function public.record_vps_worker_heartbeat(uuid, text, text) to service_role;

create extension if not exists pg_cron;
create extension if not exists pg_net;

do $unschedule$
begin
  perform cron.unschedule('edge-vps-worker-fallback-sweep')
  where exists (
    select 1 from cron.job where jobname = 'edge-vps-worker-fallback-sweep'
  );
end
$unschedule$;

-- Every 2 minutes. The sweeper only flips flags and logs; it never executes
-- runs, so a short tick is safe and fallback activates within ~2 min of the
-- 5-minute staleness threshold being crossed.
select cron.schedule(
  'edge-vps-worker-fallback-sweep',
  '*/2 * * * *',
  $$
  select net.http_post(
    url := public._cron_vault_read('edge_base_url') || '/functions/v1/vps-worker-fallback-sweep',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || public._cron_vault_read('internal_cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 120000
  );
  $$
);
