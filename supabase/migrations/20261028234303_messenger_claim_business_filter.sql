-- Messenger claim business filter (per-tenant VPS worker follow-up).
--
-- The per-tenant VPS messenger worker must claim only its own tenant's
-- reply jobs, so one busy business can never starve another's replies.
-- This adds an optional p_business_id filter to claim_messenger_job:
--
--   - p_business_id NOT NULL: only jobs where j.business_id matches.
--     The VPS worker passes its own BUSINESS_ID (fixed at deploy time).
--   - p_business_id NULL (default): current behavior, oldest queued job
--     across all tenants. The central worker passes NULL during migration,
--     so existing callers are unaffected.
--
-- Everything else is unchanged: status = 'queued', attempts < 3, the
-- per-conversation serialization guards (skip conversations with a
-- 'processing' job; lock the conversation row FOR UPDATE SKIP LOCKED so
-- racing claims serialize), the claim stamps (status, claimed_by,
-- claimed_at, attempts + 1, started_at), and the 0-or-1-row return shape.
--
-- CREATE OR REPLACE cannot change a function's argument list (adding a
-- parameter would leave the old 1-arg overload in place and make the
-- PostgREST .rpc() call ambiguous), so the old signature is dropped
-- first. Nothing else depends on this function: the only callers are
-- src/lib/messenger/db.ts (claimMessengerJob) and, through it,
-- src/lib/messenger/worker.ts. The stale-reclaim function is separate
-- and untouched.

drop function if exists public.claim_messenger_job(text);

create or replace function public.claim_messenger_job(
  p_worker_id text,
  p_business_id uuid default null
)
returns setof public.messenger_jobs
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_id uuid;
begin
  select j.id into v_id
  from public.messenger_jobs j
  join public.messenger_conversations c on c.id = j.conversation_id
  where j.status = 'queued'
    and j.attempts < 3
    and (p_business_id is null or j.business_id = p_business_id)
    and not exists (
      select 1 from public.messenger_jobs p
      where p.conversation_id = j.conversation_id
        and p.status = 'processing'
    )
  order by j.created_at
  for update of j, c skip locked
  limit 1;

  if v_id is null then
    return;
  end if;

  return query
  update public.messenger_jobs
  set status = 'processing',
      claimed_by = p_worker_id,
      claimed_at = now(),
      attempts = attempts + 1,
      started_at = coalesce(started_at, now())
  where id = v_id
  returning *;
end;
$$;

comment on function public.claim_messenger_job is
  'Atomic FOR UPDATE SKIP LOCKED claim of the next queued Messenger reply job (attempts < 3), serialized per conversation (skips conversations with a processing job; locks the conversation row against racing claims). Optional p_business_id scopes the claim to one tenant (per-tenant VPS worker); NULL claims across all tenants (central worker). Returns 0 or 1 row.';

revoke all on function public.claim_messenger_job(text, uuid) from public;
grant execute on function public.claim_messenger_job(text, uuid) to service_role;
