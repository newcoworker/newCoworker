-- Per-box operational telemetry.
--
-- The box POSTs metrics, journals, docker events, and bridge logs.
-- A cron on the platform adds Hostinger VM state and action history,
-- because the box does not have the Hostinger token.
-- Bodies are redacted before insert. This is not person content.
-- Rows cascade with the business. Service role only. Kept 30 days.

create table public.vps_box_events (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  kind text not null,
  observed_at timestamptz not null,
  body text not null,
  created_at timestamptz not null default now(),
  constraint vps_box_events_kind_check check (kind in (
    'host_metrics',
    'container_stats',
    'docker_event',
    'kernel_ring',
    'unit_failure',
    'ssh_auth',
    'ntp',
    'disk_health',
    'bridge_log',
    'heartbeat_error',
    'shutdown',
    'boot',
    'journal_excerpt',
    'hostinger_state',
    'hostinger_actions',
    'hostinger_metrics'
  ))
);

create index vps_box_events_business_observed
  on public.vps_box_events (business_id, observed_at desc);

create index vps_box_events_created
  on public.vps_box_events (created_at);

alter table public.vps_box_events enable row level security;

revoke all on table public.vps_box_events from public;
revoke all on table public.vps_box_events from anon;
revoke all on table public.vps_box_events from authenticated;

grant select, insert, update, delete on table public.vps_box_events to service_role;

comment on table public.vps_box_events is
  'Redacted per-box telemetry. Metrics, journals, docker, and Hostinger actions. Service-role only. Kept 30 days.';

-- Hostinger action history does not wait for a box redeploy. The box
-- collector is separate and ships the on-box half.
create extension if not exists pg_cron;
create extension if not exists pg_net;

do $unschedule$
begin
  perform cron.unschedule('edge-vps-box-history')
  where exists (
    select 1 from cron.job where jobname = 'edge-vps-box-history'
  );
end
$unschedule$;

select cron.schedule(
  'edge-vps-box-history',
  '*/5 * * * *',
  $$
  select net.http_post(
    url := public._cron_vault_read('edge_base_url') || '/functions/v1/vps-box-history',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || public._cron_vault_read('internal_cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
  $$
);
