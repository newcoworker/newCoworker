-- Extend a hardware-migration lease without stealing it.
--
-- try_claim_vps_migration only replaces a row after locked_until has passed.
-- A two-tenant VPS swap can wait for days on an unreachable VM, so a 60
-- minute claim would expire and let Move hardware stop that VM. The
-- provisioning retry renews the lease every few minutes while the swap job
-- is still open. The update matches requested_by, so another caller cannot
-- extend a lease it does not hold.
--
-- grants: renew_vps_migration_lock is called through PostgREST .rpc(). // pragma: allowlist secret

create or replace function public.renew_vps_migration_lock(
  p_business_id uuid,
  p_requested_by text,
  p_lease_minutes integer default 60
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_count int;
begin
  update public.vps_migration_locks
  set locked_until = now() + make_interval(mins => p_lease_minutes)
  where business_id = p_business_id
    and requested_by = p_requested_by
    and locked_until > now();
  get diagnostics v_count = row_count;
  return v_count > 0;
end;
$$;

revoke execute on function public.renew_vps_migration_lock(uuid, text, integer) from public;
revoke execute on function public.renew_vps_migration_lock(uuid, text, integer) from anon, authenticated;
grant execute on function public.renew_vps_migration_lock(uuid, text, integer) to service_role;
