-- Maintenance failover ledger.
--
-- One open row per tenant while Hostinger reports that tenant's home VM
-- as maintenance. The home VM stays assigned. A temp VM is claimed from
-- the pool or purchased under the spend cap. When maintenance ends, the
-- tenant moves back and the temp VM returns to the pool.
--
-- This is an ops ledger (VM ids, phase, spend). It is not person content.
-- Service role only. The row cascades with the business so a deleted
-- tenant cannot leave an open failover.

create table public.vps_failovers (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  home_vm_id text not null,
  temp_vm_id text,
  plan text not null,
  phase text not null,
  detail text not null default '',
  attempt_count integer not null default 0,
  purchase_count integer not null default 0,
  spend_cents integer,
  locked_until timestamptz,
  home_media_origin text,
  home_route_origin text,
  temp_media_origin text,
  last_email_step text,
  cooldown_until timestamptz,
  step_started_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint vps_failovers_phase_check check (phase in (
    'seek',
    'purchase',
    'adopt',
    'deploy_temp',
    'repoint',
    'verify',
    'active',
    'quiesce_temp',
    'deploy_home',
    'verify_home',
    'restore_temp',
    'restore_verify',
    'release',
    'completed',
    'failed'
  ))
);

create unique index vps_failovers_one_open
  on public.vps_failovers (business_id)
  where phase not in ('completed', 'failed');

create index vps_failovers_open_updated
  on public.vps_failovers (updated_at)
  where phase not in ('completed', 'failed');

alter table public.vps_failovers enable row level security;

revoke all on table public.vps_failovers from public;
revoke all on table public.vps_failovers from anon;
revoke all on table public.vps_failovers from authenticated;

grant select, insert, update, delete on table public.vps_failovers to service_role;

comment on table public.vps_failovers is
  'Ops ledger for Hostinger maintenance failover. Home VM stays the tenant box. Service-role only.';
