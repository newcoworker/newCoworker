-- Partner-portal status write-back (stacked on #2300 nurture mode).
--
-- Amy's ReferralExchange portal still says "Will keep following up" for
-- leads whose cadence already sent "this is our last message" and ended.
-- RE scores referral quality from these updates, so a stale promise costs
-- referrals. Two tables:
--
--   contact_partner_links: the partner lead page per contact, recorded at
--     intake by the browse step that opened it (or by the backfill script
--     from past intake runs). One row per (business, contact, partner).
--   portal_updates: one queued write-back per cadence state transition,
--     claimed by the portal-update-sweep. Idempotent per (run, state,
--     partner): a repeat transition is a no-op, and a retry reuses the row.
--
-- The per-business flag gates the sweep; it defaults off and is enabled
-- per business (Amy first) after this lands. No business is enabled here.

-- ---------------------------------------------------------------------------
-- contact_partner_links
-- ---------------------------------------------------------------------------
create table if not exists public.contact_partner_links (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  contact_id uuid not null references public.contacts(id) on delete cascade,
  partner text not null check (partner in ('referral_exchange', 'homelight', 'clever')),
  lead_url text not null,
  external_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (business_id, contact_id, partner)
);

alter table public.contact_partner_links enable row level security;
grant select, insert, update, delete on table public.contact_partner_links to service_role;

create index if not exists contact_partner_links_business_contact_idx
  on public.contact_partner_links (business_id, contact_id);

-- ---------------------------------------------------------------------------
-- portal_updates
-- ---------------------------------------------------------------------------
create table if not exists public.portal_updates (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  run_id uuid,
  flow_id uuid,
  contact_id uuid references public.contacts(id) on delete set null,
  partner text check (partner in ('referral_exchange', 'homelight', 'clever')),
  state text not null check (state in ('active', 'paused', 'nurture', 'ended', 'converted')),
  reason text,
  conversion_kind text check (conversion_kind in ('booked', 'listed', 'claimed')),
  -- Nurture stop tag that converted the run, when it is not Booked or
  -- Listed (a custom goal tag such as "Sold"); named in the portal note.
  stop_tag text,
  reached boolean not null default false,
  first_name text,
  next_touch_at timestamptz,
  lead_phone text,
  lead_email text,
  lead_url text,
  idempotency_key text not null,
  status text not null default 'pending'
    check (status in ('pending', 'processing', 'posted', 'skipped', 'failed', 'dry_run', 'superseded')),
  attempts integer not null default 0,
  next_attempt_at timestamptz,
  planned_actions jsonb,
  last_error text,
  screenshot_path text,
  dry_run boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  posted_at timestamptz,
  unique (business_id, idempotency_key)
);

alter table public.portal_updates enable row level security;
grant select, insert, update, delete on table public.portal_updates to service_role;

create index if not exists portal_updates_pending_idx
  on public.portal_updates (status, created_at)
  where status = 'pending';

create index if not exists portal_updates_business_created_idx
  on public.portal_updates (business_id, created_at desc);

-- ---------------------------------------------------------------------------
-- Feature flag: one column on business_configs, off by default.
-- ---------------------------------------------------------------------------
alter table public.business_configs
  add column if not exists portal_status_writeback_enabled boolean not null default false;

comment on column public.business_configs.portal_status_writeback_enabled is
  'Portal status write-back (ReferralExchange / HomeLight / Clever) consumes cadence state transitions and posts the honest status to the partner portal. Off by default; enable per business, Amy first.';

-- ---------------------------------------------------------------------------
-- Schedule the sweep (mirrors 20260822222835_segment_actions.sql):
-- every 15 minutes, pg_cron -> net.http_post -> Edge `portal-update-sweep`
-- -> Next.js POST /api/internal/portal-update-sweep
--
-- Security model mirrors 20260815000001_schedule_data_retention_sweep.sql:
-- Bearer <redacted> Vault (`internal_cron_secret`) via public._cron_vault_read,
-- Edge base URL from Vault (`edge_base_url`).
-- ---------------------------------------------------------------------------

do $unschedule$
begin
  perform cron.unschedule('edge-portal-update-sweep')
  where exists (
    select 1 from cron.job where jobname = 'edge-portal-update-sweep'
  );
end
$unschedule$;

select cron.schedule(
  'edge-portal-update-sweep',
  '*/15 * * * *',
  $$
  select net.http_post(
    url := public._cron_vault_read('edge_base_url') || '/functions/v1/portal-update-sweep',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || public._cron_vault_read('internal_cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 280000
  );
  $$
);
