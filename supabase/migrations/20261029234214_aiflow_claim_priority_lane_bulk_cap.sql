-- ---------------------------------------------------------------------------
-- AiFlow claim: priority lane plus per-business bulk cap (central scheduling,
-- part 1).
--
--   Builds on PR #2130 (fair claim: per-business queues, round-robin) and
--   PR #2137 (optional p_business_id filter). It changes neither of those
--   behaviors; it layers two scheduling rules on top of them, in the same
--   claim function the central Edge Function calls, so no VPS worker code
--   changes and no new secret handling is involved.
--
--   1. Priority lane. ai_flow_runs gains is_urgent (boolean, default
--      false), so existing enqueues keep working unchanged and no caller
--      has to be updated for this PR to be safe: a run is urgent only
--      when something explicitly marks it so (a later PR in the series
--      will decide which runs earn the mark; this PR only honors it).
--      Claim order becomes urgent first, then non-urgent, with the
--      PR #2130 round-robin preserved WITHIN each priority: runs are
--      ranked oldest-first within each (business, priority) pair, and
--      claimed round-robin across businesses at the urgent level before
--      any non-urgent run is taken. An urgent run from one business
--      therefore never waits behind another business's non-urgent
--      backlog, and a bulk urgent backlog still cannot starve other
--      businesses' urgent runs.
--
--   2. Per-business bulk cap. p_max_in_flight_per_business (int,
--      default 10) caps how many runs one business may have claimed or
--      in flight at once. A run is claimable only when the business's
--      already-running count plus that run's position in this business's
--      claim order (urgent first, then oldest) stays within the cap.
--      A business at its cap claims nothing in this batch, while a
--      business below its cap still claims, even inside the priority
--      lane. The cap is a per-call parameter, not a per-business value:
--      the central worker passes an env-overridable value (see
--      AIFLOW_MAX_IN_FLIGHT_PER_BUSINESS in supabase/functions/
--      ai-flow-worker/index.ts); callers that omit it get the default.
--      NULL means no cap (escape hatch for callers that manage their
--      own concurrency); a value below 1 is clamped to 1, so a
--      misconfigured zero can never wedge the queue shut.
--
--   Why 10: the central worker claims 3 runs per tick and executes them
--   synchronously in that tick, so a healthy queue holds far fewer than
--   10 running runs at claim time and the cap never throttles it. The
--   cap only bites when runs pile up running (concurrent ticks, or a
--   bulk backlog whose runs stall), which is exactly the crowding-out
--   case it exists for. It is deliberately above CLAIM_LIMIT (3) so
--   one tick can never be capped by itself.
--
--   Signature change note: CREATE OR REPLACE only replaces a function
--   with the identical argument list, so the old
--   claim_ai_flow_runs(integer, uuid) is dropped first (precedent:
--   PR #2137, and claim_chat_job in
--   20261008230526_dashboard_chat_turn_lease.sql). Existing two-argument
--   calls keep working through the defaults on the third argument.
--
--   Preserved behavior: status='queued' filter, quiet-hour deferral
--   (earliest_claim_at in the future is not claimable), the business
--   filter, FOR UPDATE SKIP LOCKED leasing, claimed_at stamping,
--   attempt_count bump, and earliest_claim_at clearing on claim.
--   search_path stays pinned (pg_catalog, public). The locking SELECT
--   and the UPDATE repeat status, earliest_claim_at, the business
--   predicate, and the cap predicate, so the EvalPlanQual recheck after
--   another worker commits cannot lease an already-running row, a newly
--   deferred row, a row of a different business, or (on the snapshot the
--   claim ranked from) a row past the cap. The cap is enforced on that
--   snapshot: two fully concurrent claims can each see the same
--   running count and overshoot by at most one batch each, the same
--   class of race as p_limit under concurrency, and the next claim
--   re-applies the cap against the new count. It is a scheduling cap,
--   not a uniqueness constraint, and it must not be read as one.
-- ---------------------------------------------------------------------------

alter table public.ai_flow_runs
  add column if not exists is_urgent boolean not null default false;

comment on column public.ai_flow_runs.is_urgent is
  'Priority lane for claim_ai_flow_runs: urgent runs claim before non-urgent runs, with per-business round-robin fairness inside each priority. Default false, so existing enqueues are unchanged.';

drop function if exists public.claim_ai_flow_runs(integer, uuid);

create function public.claim_ai_flow_runs(
  p_limit int default 5,
  p_business_id uuid default null,
  p_max_in_flight_per_business int default 10
)
returns setof public.ai_flow_runs
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  return query
  with running as (
    select r.business_id,
           count(*)::int as running_count
    from public.ai_flow_runs r
    where r.status = 'running'
    group by r.business_id
  ),
  ranked as materialized (
    select r.id,
           r.business_id,
           r.created_at,
           r.is_urgent,
           row_number() over (
             partition by r.business_id, r.is_urgent
             order by r.created_at, r.id
           ) as rn,
           row_number() over (
             partition by r.business_id
             order by r.is_urgent desc, r.created_at, r.id
           ) as claim_seq,
           coalesce(g.running_count, 0) as running_count
    from public.ai_flow_runs r
    left join running g on g.business_id = r.business_id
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
      and (p_max_in_flight_per_business is null
        or k.running_count + k.claim_seq <= greatest(1, p_max_in_flight_per_business))
    order by k.is_urgent desc, k.rn, k.created_at, k.id
    for update of r skip locked
    limit greatest(1, p_limit)
  )
  update public.ai_flow_runs r
  set status = 'running',
      claimed_at = now(),
      attempt_count = r.attempt_count + 1,
      earliest_claim_at = null
  from claimed
  join ranked k on k.id = claimed.id
  where r.id = claimed.id
    and r.status = 'queued'
    and (r.earliest_claim_at is null or r.earliest_claim_at <= now())
    and (p_business_id is null or r.business_id = p_business_id)
    and (p_max_in_flight_per_business is null
      or k.running_count + k.claim_seq <= greatest(1, p_max_in_flight_per_business))
  returning r.*;
end;
$$;

comment on function public.claim_ai_flow_runs is
  'Atomically lease up to p_limit queued ai_flow_runs to a worker (FOR UPDATE SKIP LOCKED), flipping queued->running and stamping claimed_at. Priority lane: urgent runs (is_urgent) claim before non-urgent runs. Fair across businesses within each priority: runs are ranked oldest-first within each (business, priority) pair and claimed round-robin (oldest per business first), so one business''s bulk backlog cannot starve other businesses'' runs. Bulk cap: a business claims nothing once its running count plus its claim-order position reaches p_max_in_flight_per_business (default 10, NULL for no cap), so one tenant''s in-flight backlog cannot crowd out others even inside the priority lane. When p_business_id is given, only that business''s runs are claimable (per-tenant VPS worker). Skips runs whose earliest_claim_at (quiet-hour deferral) has not passed yet. The locking select rechecks status, earliest_claim_at, business, and the cap so a row another worker already committed is not leased again.';

-- The worker calls this via .rpc() with the service-role key. The
-- function was dropped and recreated above (new signature), so the
-- grant must be re-stated here.
grant execute on function public.claim_ai_flow_runs(integer, uuid, integer) to service_role;
