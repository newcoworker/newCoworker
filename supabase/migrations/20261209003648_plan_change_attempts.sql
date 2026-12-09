-- Plan-change cutover guard (August 2026 audit, #998 F4; Brian's decision
-- Oct 5 2026).
--
-- A change-plan or resubscribe checkout charges the customer up front, then
-- the webhook buys and deploys the new box. Before this table, a run that
-- failed partway (deploy did not finish) cancelled the fresh Stripe
-- subscription but kept the first charge and left businesses.hostinger_vps_id
-- on the half-deployed box, and a run that Vercel killed mid-flight left the
-- fresh subscription live and renewing with nothing tracking it.
--
-- One row per fresh Stripe subscription. The webhook inserts it as 'pending'
-- before any hardware or billing change and marks it 'committed' the moment
-- the new subscriptions row is written. Anything that never commits is rolled
-- back (old box re-pointed, fresh subscription cancelled and its first charge
-- refunded): inline on a failed deploy, or by the provisioning watchdog once
-- a 'pending' row has outlived the 30-minute route budget.
--
-- status:
--   pending      the webhook run owns it
--   committed    the new plan is live; never rolled back
--   aborted      an existing pre-provision abort (lifetime cap) handled it
--   rolling_back a rollback claimed it (retried by the watchdog if it stalls)
--   rolled_back  rollback finished (detail says what was refunded)
create table if not exists public.plan_change_attempts (
  stripe_subscription_id text primary key,
  business_id uuid not null references public.businesses(id) on delete cascade,
  flow text not null check (flow in ('changePlan', 'resubscribe')),
  old_vm_id text,
  old_vps_size text,
  old_business_status text,
  customer_profile_id uuid,
  lifetime_bumped boolean not null default false,
  lifetime_rolled_back boolean not null default false,
  status text not null default 'pending'
    check (status in ('pending', 'committed', 'aborted', 'rolling_back', 'rolled_back')),
  detail jsonb not null default '{}'::jsonb,
  started_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists plan_change_attempts_open_idx
  on public.plan_change_attempts (status, updated_at)
  where status in ('pending', 'rolling_back');

alter table public.plan_change_attempts enable row level security;

grant select, insert, update, delete on table public.plan_change_attempts to service_role;
