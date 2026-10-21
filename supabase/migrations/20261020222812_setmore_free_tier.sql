-- Free-tier Setmore for every tenant.
--
-- Three owner-controlled pieces, none of which call Setmore's approval-gated
-- API:
--   1. a booking-page URL the coworker texts as a tracked link
--   2. a per-tenant webhook secret for Zapier (Setmore appointment triggers)
--   3. an iCal feed URL polled on a 15-minute sweep
--
-- Busy blocks from the webhook and the feed are what the scheduler subtracts.
-- Pro OAuth lives in a later migration and stays dormant until Setmore
-- approves API access. This file does not touch any live tenant row.

create table if not exists public.setmore_settings (
  business_id uuid primary key references public.businesses(id) on delete cascade,
  booking_page_url text
    check (
      booking_page_url is null
      or (booking_page_url ~ '^https://' and char_length(booking_page_url) <= 500)
    ),
  disable_native_booking boolean not null default false,
  ical_feed_url text
    check (
      ical_feed_url is null
      or (ical_feed_url ~ '^https://' and char_length(ical_feed_url) <= 500)
    ),
  ical_etag text,
  ical_fetched_at timestamptz,
  webhook_secret text not null
    check (char_length(webhook_secret) between 16 and 200),
  last_webhook_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.setmore_settings is
  'Per-tenant Setmore free tier: booking page URL, webhook secret, iCal feed. Service role only.';

create index if not exists setmore_settings_ical_due
  on public.setmore_settings (ical_fetched_at)
  where ical_feed_url is not null;

create table if not exists public.setmore_busy_blocks (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  source text not null check (source in ('zapier', 'ical')),
  external_id text not null check (char_length(btrim(external_id)) between 1 and 300),
  status text not null check (status in ('active', 'cancelled')),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  title text,
  customer_name text,
  customer_email text,
  customer_phone text,
  service_name text,
  staff_name text,
  updated_at timestamptz not null default now(),
  unique (business_id, source, external_id),
  check (ends_at > starts_at)
);

comment on table public.setmore_busy_blocks is
  'Setmore appointments that block open times. zapier rows arrive within seconds. ical rows lag with the feed.';

create index if not exists setmore_busy_blocks_window
  on public.setmore_busy_blocks (business_id, starts_at, ends_at)
  where status = 'active';

alter table public.setmore_settings enable row level security;
alter table public.setmore_busy_blocks enable row level security;

grant select, insert, update, delete on table public.setmore_settings to service_role;
grant select, insert, update, delete on table public.setmore_busy_blocks to service_role;

-- Poll iCal feeds. The webhook path does not wait on this sweep.
create extension if not exists pg_cron;
create extension if not exists pg_net;

do $unschedule$
begin
  perform cron.unschedule('edge-setmore-ical-sweep')
  where exists (
    select 1 from cron.job where jobname = 'edge-setmore-ical-sweep'
  );
end
$unschedule$;

-- Every 15 minutes. Setmore's own feed can lag much longer than our poll.
select cron.schedule(
  'edge-setmore-ical-sweep',
  '*/15 * * * *',
  $$
  select net.http_post(
    url := public._cron_vault_read('edge_base_url') || '/functions/v1/setmore-ical-sweep',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || public._cron_vault_read('internal_cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
  $$
);
