-- Account-wide Hostinger purchase lock (PR #2346 round 2, Brian's decision
-- Nov 27 2026).
--
-- Two concurrent purchases for different businesses can each attribute the
-- same freshly created VM to themselves: the pending-order poll matches an
-- unbuilt box by plan + creation window, and nothing in that window says
-- whose purchase created it. The provisioner serializes purchases at the
-- account level on this lock instead of refusing on overlap (a 4 AM signup
-- plus a term renewal must both land, not one stall the other).
--
-- One sentinel row (lock_key = 'account'): the lock is account-wide, not
-- per-business, so the row is keyed by lock_key, not by business.
-- business_id names the purchasing business that holds the lease.
-- holder_id is a per-claim uuid minted by try_claim: renew and release
-- must present the holder id they were given, so a stale attempt whose
-- lease expired cannot renew or release a newer attempt's claim for the
-- same business. Modeled on
-- vps_migration_locks (20260731000100): lease semantics, not a plain unique
-- insert. A holder that dies without cleanup (deploy restart, function
-- timeout) must self-expire, so try_claim takes over only when
-- locked_until has passed, the holder heartbeats (renew) while the poll
-- runs, and release only works for the holder that owns the lease.
-- business_id is the purchasing business's id (text, not a businesses FK: the
-- row is a fleet-wide sentinel, and a tenant deletion must never cascade
-- it away mid-purchase).
create table if not exists public.hostinger_purchase_locks (
  lock_key text primary key,
  locked_until timestamptz not null,
  business_id text not null,
  holder_id uuid not null,
  created_at timestamptz not null default now()
);

alter table public.hostinger_purchase_locks enable row level security;

drop policy if exists "Service role manages hostinger_purchase_locks" on public.hostinger_purchase_locks;
create policy "Service role manages hostinger_purchase_locks"
  on public.hostinger_purchase_locks for all
  using (auth.role() = 'service_role');

grant select, insert, update, delete on table public.hostinger_purchase_locks to service_role;

-- Returns the per-claim holder id (uuid) exactly once per lease window:
-- the caller that gets a uuid owns the account-wide purchase lock;
-- everyone else gets null and waits or yields. The upsert's WHERE clause
-- makes takeover of an expired lease atomic (no read-then-write race).
-- RETURNING ... INTO yields null when the WHERE refuses a live lease, so
-- null is exactly "held by someone else". The holder id must be presented
-- to renew and release: a stale attempt cannot touch a newer claim.
create or replace function public.try_claim_hostinger_purchase_lock(
  p_business_id text,
  p_lease_minutes integer default 30
)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_holder_id uuid;
begin
  v_holder_id := gen_random_uuid();
  insert into public.hostinger_purchase_locks (lock_key, locked_until, business_id, holder_id)
  values ('account', now() + make_interval(mins => p_lease_minutes), p_business_id, v_holder_id)
  on conflict (lock_key) do update
    set locked_until = excluded.locked_until,
        business_id = excluded.business_id,
        holder_id = excluded.holder_id,
        created_at = now()
    where hostinger_purchase_locks.locked_until < now()
  returning holder_id into v_holder_id;
  return v_holder_id;
end;
$$;

revoke execute on function public.try_claim_hostinger_purchase_lock(text, integer) from public;
revoke execute on function public.try_claim_hostinger_purchase_lock(text, integer) from anon, authenticated;
grant execute on function public.try_claim_hostinger_purchase_lock(text, integer) to service_role;

-- Release the lease. Returns true only when the caller holds it: the
-- holder id must match the claim, so a stale attempt whose lease expired
-- cannot release a newer attempt's claim. A non-holder release is
-- refused (false) and the row survives, so one purchaser can never free
-- another's lease.
create or replace function public.release_hostinger_purchase_lock(
  p_business_id text,
  p_holder_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_count int;
begin
  delete from public.hostinger_purchase_locks
  where lock_key = 'account'
    and business_id = p_business_id
    and holder_id = p_holder_id;
  get diagnostics v_count = row_count;
  return v_count > 0;
end;
$$;

revoke execute on function public.release_hostinger_purchase_lock(text, uuid) from public;
revoke execute on function public.release_hostinger_purchase_lock(text, uuid) from anon, authenticated;
grant execute on function public.release_hostinger_purchase_lock(text, uuid) to service_role;

-- Extend a lease this caller already holds. False when the row is missing,
-- expired, or owned by another holder. The holder id must match the claim,
-- so a stale attempt cannot extend a newer attempt's lease. An expired row
-- is claimed again with try_claim_hostinger_purchase_lock, which is the only
-- path that may take it over.
create or replace function public.renew_hostinger_purchase_lock(
  p_business_id text,
  p_holder_id uuid,
  p_lease_minutes integer default 30
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_count int;
begin
  update public.hostinger_purchase_locks
  set locked_until = now() + make_interval(mins => p_lease_minutes)
  where lock_key = 'account'
    and business_id = p_business_id
    and holder_id = p_holder_id
    and locked_until > now();
  get diagnostics v_count = row_count;
  return v_count > 0;
end;
$$;

revoke execute on function public.renew_hostinger_purchase_lock(text, uuid, integer) from public;
revoke execute on function public.renew_hostinger_purchase_lock(text, uuid, integer) from anon, authenticated;
grant execute on function public.renew_hostinger_purchase_lock(text, uuid, integer) to service_role;
