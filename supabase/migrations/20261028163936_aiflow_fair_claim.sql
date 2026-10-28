-- ---------------------------------------------------------------------------
-- AiFlow fair claim: per-business queues (logical separation, single table).
--
--   Problem (production incident Oct 28, 2026): Brett's BA Fitness
--   "Weightloss Champion Active/Inactive Reach Out (October)" campaign
--   enqueued 671 runs that keep retrying on a timing-out calendar check.
--   claim_ai_flow_runs leased purely oldest-first globally, so those 671
--   runs occupied the front of the queue and other businesses' new runs
--   (Amy's HomeLight referral, a KYP lead follow-up, HQ prospect
--   follow-ups) sat behind them unclaimed.
--
--   Fix: the claim now treats each business's queued runs as its own
--   independent queue. Runs are ranked oldest-first WITHIN each business
--   (ROW_NUMBER partitioned by business_id), then claimed round-robin:
--   round 1 takes the oldest run of every business, round 2 the second
--   oldest, and so on, until p_limit is reached. One business's backlog
--   can no longer delay another business's runs at all: with the worker's
--   CLAIM_LIMIT of 3, a claim batch already includes one run from each of
--   up to 3 waiting businesses, and every subsequent batch keeps rotating.
--   A business with no other businesses waiting still gets the full batch,
--   so this costs nothing when the queue is single-tenant.
--
--   This is logical separation, not physical tables per tenant: the single
--   ai_flow_runs table stays as-is, so there is no per-tenant DDL, no
--   migration fan-out, and no worker routing change. The worker still calls
--   claim_ai_flow_runs(p_limit) and gets the same row shape back. Physical
--   per-tenant tables were considered and rejected: they would multiply
--   every future ai_flow_runs migration by the tenant count and force the
--   worker to poll N tables, for no fairness gain over this partitioned
--   claim.
--
--   Preserved behavior: status='queued' filter, quiet-hour deferral
--   (earliest_claim_at in the future is not claimable), FOR UPDATE SKIP
--   LOCKED leasing, claimed_at stamping, attempt_count bump, and
--   earliest_claim_at clearing on claim. search_path stays pinned
--   (pg_catalog, public) per 20260618194956_pin_function_search_path.sql;
--   the SET clause is repeated here because CREATE OR REPLACE does not
--   carry over attributes set by ALTER FUNCTION.
--
--   Note: the ranked CTE is MATERIALIZED so the window function cannot be
--   inlined into the locking SELECT (the database forbids FOR UPDATE in a
--   query level that also evaluates a window function). The top-level
--   SELECT locks rows in round-robin order with SKIP LOCKED, so a batch
--   still fills up to p_limit with unlocked rows under contention.
--
--   The locking SELECT and the UPDATE repeat status = 'queued' and the
--   earliest_claim_at predicate. The ranked CTE is a snapshot: once another
--   worker commits its claim, SKIP LOCKED no longer skips that row (the
--   lock is gone). The engine then rechecks only the locking query's own
--   WHERE against the new row version (EvalPlanQual). A join on id still
--   matches a row that is already running, or a row whose quiet-hour
--   deferral was just pushed into the future, and this function would
--   lease it again (a second send, and a cleared deferral). The repeated
--   predicates make that recheck fail. Keep them on the locking query.
-- ---------------------------------------------------------------------------

create or replace function public.claim_ai_flow_runs(p_limit int default 5)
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
  ),
  claimed as (
    select r.id
    from public.ai_flow_runs r
    join ranked k on k.id = r.id
    where r.status = 'queued'
      and (r.earliest_claim_at is null or r.earliest_claim_at <= now())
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
  returning r.*;
end;
$$;

comment on function public.claim_ai_flow_runs is
  'Atomically lease up to p_limit queued ai_flow_runs to a worker (FOR UPDATE SKIP LOCKED), flipping queued->running and stamping claimed_at. Fair across businesses: runs are ranked oldest-first within each business and claimed round-robin (oldest per business first), so one business''s bulk backlog cannot starve other businesses'' runs. Skips runs whose earliest_claim_at (quiet-hour deferral) has not passed yet. The locking select rechecks status and earliest_claim_at so a row another worker already committed is not leased again. Mirrors claim_sms_inbound_jobs.';

-- CREATE OR REPLACE keeps the function's existing grants, but the
-- post-revoke convention (tests/migration-grants.test.ts) requires the
-- execute grant in the same file as the CREATE, and re-stating it is
-- idempotent. The worker calls this via .rpc() with the service-role key.
grant execute on function public.claim_ai_flow_runs(integer) to service_role;
