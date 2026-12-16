-- Portal drift snapshots and browse-heal telemetry.
--
-- Additive only. Nothing here changes an existing table, and no tenant
-- row is inserted. Operators add a browse_portal_watches row for a page
-- they want checked. The daily sweep reads the page without clicking and
-- stores a snapshot. A label change is flagged once, then the same page
-- stays quiet until it changes again.
--
-- browse_heal_events records what a live browse did when a control or an
-- expected line was missing: already on the page, continued with an
-- equivalent control, or handed to a person. The flow definition is not
-- rewritten.

-- ---------------------------------------------------------------------------
-- browse_portal_watches
-- ---------------------------------------------------------------------------
create table if not exists public.browse_portal_watches (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  portal_key text not null check (char_length(portal_key) between 1 and 80),
  url text not null check (char_length(url) between 1 and 2000),
  integration_label text,
  expected_labels jsonb not null default '[]'::jsonb
    check (jsonb_typeof(expected_labels) = 'array'),
  enabled boolean not null default true, -- pragma: allowlist secret
  -- Stays set until the dashboard notification for the latest drift is sent.
  -- A failed send leaves it set, so the next sweep alerts again.
  alert_pending boolean not null default false,
  last_snapshot_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (business_id, portal_key)
);

alter table public.browse_portal_watches enable row level security;
grant select, insert, update, delete on table public.browse_portal_watches to service_role;

create index if not exists browse_portal_watches_due_idx
  on public.browse_portal_watches (enabled, last_snapshot_at);

-- ---------------------------------------------------------------------------
-- browse_portal_snapshots
-- ---------------------------------------------------------------------------
create table if not exists public.browse_portal_snapshots (
  id uuid primary key default gen_random_uuid(),
  watch_id uuid not null references public.browse_portal_watches(id) on delete cascade,
  business_id uuid not null references public.businesses(id) on delete cascade,
  structure_hash text not null,
  labels jsonb not null,
  drifted boolean not null default false,
  drift_detail text,
  final_url text,
  created_at timestamptz not null default now()
);

alter table public.browse_portal_snapshots enable row level security;
grant select, insert, update, delete on table public.browse_portal_snapshots to service_role;

create index if not exists browse_portal_snapshots_watch_created_idx
  on public.browse_portal_snapshots (watch_id, created_at desc);

-- ---------------------------------------------------------------------------
-- browse_heal_events
-- ---------------------------------------------------------------------------
create table if not exists public.browse_heal_events (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  flow_id uuid,
  run_id uuid,
  step_id text,
  decision text not null check (decision in ('already_done', 'retried', 'handoff', 'drift')),
  failure_kind text not null check (failure_kind in ('missing_control', 'expect_text', 'snapshot')),
  configured_target text,
  healed_target text,
  confidence text,
  destructive boolean not null default false,
  applied boolean not null default false,
  detail text,
  controls jsonb,
  created_at timestamptz not null default now()
);

alter table public.browse_heal_events enable row level security;
grant select, insert, update, delete on table public.browse_heal_events to service_role;

create index if not exists browse_heal_events_business_created_idx
  on public.browse_heal_events (business_id, created_at desc);

-- Daily at 13:25 UTC (06:25 in Phoenix), before the workday's first leads.
-- pg_cron -> net.http_post -> Edge portal-drift-sweep -> Next.js
-- POST /api/internal/portal-drift-sweep

do $unschedule$
begin
  perform cron.unschedule('edge-portal-drift-sweep')
  where exists (
    select 1 from cron.job where jobname = 'edge-portal-drift-sweep'
  );
end
$unschedule$;

select cron.schedule(
  'edge-portal-drift-sweep',
  '25 13 * * *',
  $$
  select net.http_post(
    url := public._cron_vault_read('edge_base_url') || '/functions/v1/portal-drift-sweep',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || public._cron_vault_read('internal_cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 150000
  );
  $$
);
