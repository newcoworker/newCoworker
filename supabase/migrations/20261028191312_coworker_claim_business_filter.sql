-- Coworker job claim business filter: let a per-tenant VPS worker claim only
-- its own business's reply jobs, so one tenant's message flood cannot starve
-- another tenant's replies (the same starvation shape as the AiFlow queue).
--
-- Backward compatible: p_business_id defaults to NULL, which preserves the
-- current all-business, age-ordered claim exactly. The central worker passes
-- NULL during migration; a VPS worker passes its own BUSINESS_ID.
--
-- The 1-arg signature is replaced, not overloaded: the new 2-arg signature
-- carries a default, so existing 1-arg callers keep working unchanged.

drop function if exists public.claim_coworker_job(text);

create or replace function public.claim_coworker_job(p_worker_id text, p_business_id uuid default null)
returns setof public.coworker_jobs
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_id uuid;
begin
  select j.id into v_id
  from public.coworker_jobs j
  join public.coworker_conversations c on c.id = j.conversation_id
  where j.status = 'queued'
    and j.attempts < 3
    and (p_business_id is null or j.business_id = p_business_id)
    and not exists (
      select 1 from public.coworker_jobs p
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
  update public.coworker_jobs
  set status = 'processing',
      claimed_by = p_worker_id,
      claimed_at = now(),
      attempts = attempts + 1,
      started_at = coalesce(started_at, now())
  where id = v_id
  returning *;
end;
$$;

comment on function public.claim_coworker_job is
  'Atomic FOR UPDATE SKIP LOCKED claim of the next queued coworker reply job (attempts < 3), serialized per conversation. p_business_id NULL claims across every business (central worker); a business id scopes the claim to that tenant only (VPS worker). Returns 0 or 1 row.';

revoke all on function public.claim_coworker_job(text, uuid) from public;
grant execute on function public.claim_coworker_job(text, uuid) to service_role;

-- The filtered claim needs the tenant first; the existing (status, created_at)
-- index still serves the unfiltered central claim.
create index if not exists idx_coworker_jobs_business_status_created
  on public.coworker_jobs (business_id, status, created_at);
