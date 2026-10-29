-- ---------------------------------------------------------------------------
-- AiFlow claim: optional per-business filter (p_business_id).
--
--   Follow-up to PR #2130 (fair claim) and PR #2131 (per-tenant VPS AiFlow
--   worker scaffolding). The VPS worker design says each tenant's VPS
--   claims ONLY its own business's runs, so one tenant's backlog can never
--   touch another tenant's queue at all, not even through a shared claim
--   batch. The central Edge Function keeps passing no filter (NULL) as
--   the fallback during migration.
--
--   Change: claim_ai_flow_runs gains an optional p_business_id (uuid,
--   default NULL).
--     - p_business_id IS NULL: exactly the PR #2130 behavior. Runs are
--       ranked oldest-first WITHIN each business and claimed round-robin
--       across businesses, so one business's bulk backlog cannot starve
--       others. Existing callers (the central Edge Function passes only
--       p_limit) are unaffected.
--     - p_business_id IS NOT NULL: only runs of that business are
--       claimable. The same ranked-CTE code path handles it (a single
--       partition), so the order is oldest-first within that business.
--
--   Signature change note: CREATE OR REPLACE only replaces a function
--   with the identical argument list, so adding a parameter would leave
--   the old claim_ai_flow_runs(integer) in place and old calls would
--   keep resolving to it. The old function is therefore dropped first
--   (precedent: claim_chat_job in 20261008230526_dashboard_chat_turn_lease.sql).
--   The service_role EXECUTE grant is re-stated in this file per the
--   migration-grants convention.
--
--   Preserved behavior: status='queued' filter, quiet-hour deferral
--   (earliest_claim_at in the future is not claimable), FOR UPDATE SKIP
--   LOCKED leasing, claimed_at stamping, attempt_count bump, and
--   earliest_claim_at clearing on claim. search_path stays pinned
--   (pg_catalog, public). The locking SELECT and the UPDATE repeat
--   status = 'queued', the earliest_claim_at predicate, AND the business
--   predicate, so the EvalPlanQual recheck after another worker commits
--   cannot lease an already-running row, a newly deferred row, or a row
--   of a different business (see the PR #2130 header comment for why the
--   repeats are load-bearing).
-- ---------------------------------------------------------------------------

drop function if exists public.claim_ai_flow_runs(integer);

create function public.claim_ai_flow_runs(p_limit int default 5, p_business_id uuid default null)
returns setof public.ai_flow_runs
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  return query
  with ranked as materialized (
    select r.id,
           r.created_at,
           row_number() over (
             partition by r.business_id
             order by r.created_at, r.id
           ) as rn
    from public.ai_flow_runs r
    where r.status = 'queued'
      and (r.earliest_claim_at is null or r.earliest_claim_at <= now())
      and (p_business_id is null or r.business_id = p_business_id)
  ),
  claimed as (
    select r.id
    from public.ai_flow_runs r
    join ranked k on k.id = r.id
    where r.status = 'queued'
      and (r.earliest_claim_at is null or r.earliest_claim_at <= now())
      and (p_business_id is null or r.business_id = p_business_id)
    order by k.rn, k.created_at, k.id
    for update of r skip locked
    limit greatest(1, p_limit)
  )
  update public.ai_flow_runs r
  set status = 'running',
      claimed_at = now(),
      attempt_count = r.attempt_count + 1,
      earliest_claim_at = null
  from claimed
  where r.id = claimed.id
    and r.status = 'queued'
    and (r.earliest_claim_at is null or r.earliest_claim_at <= now())
    and (p_business_id is null or r.business_id = p_business_id)
  returning r.*;
end;
$$;

comment on function public.claim_ai_flow_runs is
  'Atomically lease up to p_limit queued ai_flow_runs to a worker (FOR UPDATE SKIP LOCKED), flipping queued->running and stamping claimed_at. Fair across businesses when p_business_id is NULL: runs are ranked oldest-first within each business and claimed round-robin (oldest per business first), so one business''s bulk backlog cannot starve other businesses'' runs. When p_business_id is given, only that business''s runs are claimable (per-tenant VPS worker). Skips runs whose earliest_claim_at (quiet-hour deferral) has not passed yet. The locking select rechecks status, earliest_claim_at, and business so a row another worker already committed is not leased again.';

-- The worker calls this via .rpc() with the service-role key. The
-- function was dropped and recreated above (new signature), so the
-- grant must be re-stated here.
grant execute on function public.claim_ai_flow_runs(integer, uuid) to service_role;
