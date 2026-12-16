-- Unified connection health for Zoom, Calendly, and Google.
--
-- needs_reauth on each connection table stays the auth flag. This table
-- remembers the richer state the sweeps need: a transient provider outage
-- (HTTP 429/502/503/504) with a backoff window, a missing OAuth scope, and
-- the last time we told the owner. Sweeps read it so a dead grant or a
-- provider 503 does not write a new warning on every tick.
--
-- Additive: no existing column changes. connection_id is not a foreign key
-- because the row may belong to zoom_connections, calendly_connections, or
-- workspace_oauth_connections. Service-role only.

create table if not exists public.integration_connection_health (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  provider text not null check (provider in ('zoom', 'calendly', 'google')),
  connection_id uuid not null,
  status text not null default 'healthy' check (
    status in ('healthy', 'degraded', 'needs_reauth', 'missing_scope')
  ),
  http_status integer,
  fail_count integer not null default 0,
  backoff_until timestamptz,
  degraded_since timestamptz,
  last_notice_at timestamptz,
  last_outage_notice_at timestamptz,
  detail text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (provider, connection_id)
);

alter table public.integration_connection_health enable row level security;

grant select, insert, update, delete on table public.integration_connection_health to service_role;

create index if not exists integration_connection_health_business_idx
  on public.integration_connection_health (business_id, provider);
