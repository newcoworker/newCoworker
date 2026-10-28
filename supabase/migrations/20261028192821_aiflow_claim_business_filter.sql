-- ---------------------------------------------------------------------------
-- AiFlow claim business filter: claim_ai_flow_runs gains p_business_id.
--
--   Why: the per-tenant VPS aiflow-worker (PR #2131) can only replace the
--   central worker if it can claim runs scoped to its OWN business. Today
--   claim_ai_flow_runs leases globally; a VPS worker calling it would lease
--   other tenants' runs. This migration adds the optional filter so the VPS
--   worker passes its own BUSINESS_ID on every claim and never touches
--   another tenant's runs. It completes follow-up #1 from PR #2131 and is
--   the prerequisite for the execution port (PR #2144), whose plan already
--   assumes this parameter exists.
--
--   Relation to the shared heartbeat system (PR #2152, open): that PR
--   provides the shared vps_worker_heartbeats table and the fallback flag
--   sweeper for all seven VPS workers. This migration is the AiFlow-side
--   complement, not a competing system: it adds no heartbeat table and no
--   sweeper of its own. The AiFlow worker reports worker_type = 'aiflow' to
--   the shared table, and the shared sweeper flags fallback_active when its
--   heartbeat goes stale; the central claim path then keeps covering that
--   tenant (see vps/aiflow-worker/HEARTBEAT.md). The original AiFlow-only
--   heartbeat table + kick-based sweeper design from PR #2131 is superseded
--   by #2152 and is deliberately NOT built here.
--
--   Behavior guard: with p_business_id NULL (the default), the claim is
--   exactly the fair-claim behavior from PR #2130. No healthy tenant's
--   claim behavior changes. Only an explicit business_id narrows the claim.
--
--   The fair-claim logic from 20261028163936_aiflow_fair_claim.sql is
--   reproduced exactly, with the business filter added in BOTH the ranked
--   CTE and the locking SELECT recheck (the recheck matters: the
--   MATERIALIZED CTE is a snapshot, and in READ COMMITTED a concurrent
--   worker could claim a run after the CTE was evaluated).
--
--   Dependency: PR #2130 (fair claim) is merged; this file drops its
--   single-argument overload and replaces it with the two-argument form.
--   Calls that pass only p_limit keep working: both parameters have
--   defaults. search_path stays pinned (pg_catalog, public) per
--   20260618194956_pin_function_search_path.sql; the SET clause is repeated
--   here because DROP + CREATE drops attributes set by ALTER FUNCTION.
-- ---------------------------------------------------------------------------

-- DROP first: CREATE OR REPLACE only replaces a function with the SAME
-- argument signature, so adding a parameter without dropping would leave
-- the old single-argument overload in place and every existing one-argument
-- call would keep hitting the unscoped version.
drop function if exists public.claim_ai_flow_runs(integer);

create or replace function public.claim_ai_flow_runs(
  p_limit int default 5,
  p_business_id uuid default null
)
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
  returning r.*;
end;
$$;

comment on function public.claim_ai_flow_runs is
  'Atomically lease up to p_limit queued ai_flow_runs to a worker (FOR UPDATE SKIP LOCKED), flipping queued->running and stamping claimed_at. Fair across businesses: runs are ranked oldest-first within each business and claimed round-robin (oldest per business first), so one business''s bulk backlog cannot starve other businesses'' runs. When p_business_id is set, only that business''s runs are claimed (VPS worker self-claim); when NULL, all businesses are claimed as before. Skips runs whose earliest_claim_at (quiet-hour deferral) has not passed yet. Mirrors claim_sms_inbound_jobs.';

-- CREATE keeps no grants after a DROP, so the execute grant is re-stated
-- here (post-revoke convention: tests/migration-grants.test.ts requires the
-- grant in the same file as the CREATE).
grant execute on function public.claim_ai_flow_runs(integer, uuid) to service_role;
