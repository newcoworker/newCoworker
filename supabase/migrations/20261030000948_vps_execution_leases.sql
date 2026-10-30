-- Scoped per-business execution leases (PR 5 of the tenant VPS execution series).
--
-- Central-side lease ledger for the scoped execution API
-- (src/app/api/internal/vps-execution). A VPS worker never touches the
-- queue tables directly and never holds a platform secret: it calls the
-- API with its own business's vps_gateway_tokens credential, and this
-- table is the only execution state the API writes. PR 6 builds the VPS
-- executor that calls the API; this migration is the API's state only.
--
-- One row per (business, run, run kind) lease attempt. At most one ACTIVE
-- lease (leased or claimed) exists per run: the partial unique index
-- below is the atomicity anchor, so two workers racing to lease the same
-- run cannot both win. Terminal rows (completed, failed) and expired rows
-- are kept as the audit trail; complete is idempotent because a second
-- complete finds the completed row instead of re-applying anything.
-- Expired leases are freed lazily: any operation first flips stale active
-- rows to expired, so an expired lease never blocks a re-lease or re-claim.
-- Rows cascade with the business, like vps_worker_heartbeats.

create table if not exists public.vps_execution_leases (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  run_id uuid not null,
  run_kind text not null default 'aiflow',
  worker_id text,
  status text not null default 'leased'
    check (status in ('leased', 'claimed', 'completed', 'failed', 'expired')),
  leased_at timestamptz not null default now(),
  lease_expires_at timestamptz not null,
  claimed_at timestamptz,
  last_heartbeat_at timestamptz,
  completed_at timestamptz,
  failed_at timestamptz,
  failure_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.vps_execution_leases is
  'Central lease ledger for the scoped per-business execution API. One active (leased or claimed) lease per (business, run, run kind); expired leases free the run for re-lease. No person columns; rows cascade with the business.';

create unique index if not exists uq_vps_execution_leases_active
  on public.vps_execution_leases (business_id, run_id, run_kind)
  where status in ('leased', 'claimed');

create index if not exists idx_vps_execution_leases_expiry
  on public.vps_execution_leases (lease_expires_at)
  where status in ('leased', 'claimed');

create index if not exists idx_vps_execution_leases_business
  on public.vps_execution_leases (business_id, created_at desc);

alter table public.vps_execution_leases enable row level security;
grant select, insert, update, delete on table public.vps_execution_leases to service_role;
