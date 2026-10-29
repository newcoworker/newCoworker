-- Scheduled SMS claim business filter: per-tenant VPS workers.
--
-- The central scheduled-sms-sweep claims due rows for ALL businesses from one
-- shared queue, so one tenant's bulk scheduled sends can delay another
-- tenant's sends. The per-tenant VPS scheduled-sms worker (vps/scheduled-sms-worker)
-- claims only its own tenant's rows instead.
--
-- This migration adds an optional p_business_id filter to
-- claim_due_scheduled_sms:
--   - p_business_id NULL (the default): current behavior, all businesses.
--     The central sweep passes nothing during migration, so it keeps working
--     unchanged.
--   - p_business_id set: only rows for that business are claimed. The VPS
--     worker passes its own BUSINESS_ID (fixed at deploy time) on every claim.
--
-- Signature note: the previous form was claim_due_scheduled_sms(integer).
-- A two-argument form with a DEFAULT would be ambiguous for one-argument
-- calls while the old form still exists, so the old signature is dropped
-- first and replaced by the single (integer, uuid default null) form.
-- Existing one-argument callers (the Edge sweep, PostgREST) keep working:
-- Postgres applies the NULL default for the omitted argument.
--
-- Everything else is preserved exactly: pending rows due now, stale
-- 'sending' rows reclaimed after 10 minutes, oldest send_at first, the
-- 1..100 limit clamp, FOR UPDATE SKIP LOCKED, and the 'sending' +
-- claimed_at stamp.

drop function if exists public.claim_due_scheduled_sms(integer);

create or replace function public.claim_due_scheduled_sms(p_limit integer, p_business_id uuid default null)
returns setof public.scheduled_sms
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  return query
  update public.scheduled_sms s
  set status = 'sending', claimed_at = now()
  where s.id in (
    select id from public.scheduled_sms
    where (p_business_id is null or business_id = p_business_id)
      and ((status = 'pending' and send_at <= now())
        or (status = 'sending' and claimed_at < now() - interval '10 minutes'))
    order by send_at
    limit greatest(1, least(p_limit, 100))
    for update skip locked
  )
  returning s.*;
end;
$$;

revoke execute on function public.claim_due_scheduled_sms(integer, uuid) from public;
grant execute on function public.claim_due_scheduled_sms(integer, uuid) to service_role;

comment on function public.claim_due_scheduled_sms(integer, uuid) is
  'Claims due scheduled SMS rows: pending rows whose send_at has passed, plus stale sending rows unclaimed for 10 minutes, oldest first, FOR UPDATE SKIP LOCKED. p_business_id NULL claims across all businesses (central sweep); a set value scopes the claim to one tenant (per-tenant VPS worker).';
