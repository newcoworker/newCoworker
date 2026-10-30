-- ---------------------------------------------------------------------------
-- AiFlow claim: exempt urgent runs from the per-business bulk cap
-- (central scheduling, part 1, Product Owner change on draft PR #2159).
--
--   Builds on 20261029234214_aiflow_claim_priority_lane_bulk_cap.sql
--   (PR #2159: priority lane plus per-business bulk cap on the PR #2130
--   fair claim). That migration capped every run: a business at its cap
--   claimed nothing, urgent runs included. This migration changes only
--   the cap predicate, nothing else:
--
--   - Urgent runs are never capped. An urgent run still claims under the
--     priority lane (urgent first, per-business round-robin inside each
--     priority) with no cap check, so a business at its bulk cap still
--     answers a live customer reply, lead, or booking event at once.
--   - Non-urgent runs keep the cap, counted against non-urgent work
--     only: a non-urgent run is claimable only when the business's
--     already-running NON-URGENT count plus that run's position among
--     the business's non-urgent queued runs (its per-(business,
--     priority) rank, which for non-urgent rows is exactly that
--     position) stays within p_max_in_flight_per_business. Running
--     urgent runs do not consume the non-urgent cap, and queued urgent
--     runs do not push non-urgent runs past it.
--
--   Signature, defaults, and everything else are unchanged from PR
--   #2159: (p_limit int default 5, p_business_id uuid default null,
--   p_max_in_flight_per_business int default 10), status='queued'
--   filter, quiet-hour deferral (earliest_claim_at), business filter,
--   FOR UPDATE SKIP LOCKED leasing, claimed_at stamping, attempt_count
--   bump, earliest_claim_at clearing, pinned search_path (pg_catalog,
--   public), and the service_role execute grant for the recreated
--   signature. CREATE OR REPLACE cannot change the body of a function
--   this way in every case, so the 3-arg signature is dropped first,
--   the same precedent as PR #2137 and PR #2159. The cap honesty note
--   from PR #2159 still holds: the cap is enforced on the snapshot the
--   claim ranked from, so two fully concurrent claims can overshoot by
--   at most one batch each, and the next claim re-applies the cap
--   against the new count. It is a scheduling cap, not a uniqueness
--   constraint, and it must not be read as one.
-- ---------------------------------------------------------------------------

drop function if exists public.claim_ai_flow_runs(integer, uuid, integer);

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
           count(*) filter (where not r.is_urgent)::int as running_non_urgent_count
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
           coalesce(g.running_non_urgent_count, 0) as running_non_urgent_count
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
      and (k.is_urgent
        or p_max_in_flight_per_business is null
        or k.running_non_urgent_count + k.rn <= greatest(1, p_max_in_flight_per_business))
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
    and (k.is_urgent
      or p_max_in_flight_per_business is null
      or k.running_non_urgent_count + k.rn <= greatest(1, p_max_in_flight_per_business))
  returning r.*;
end;
$$;

comment on function public.claim_ai_flow_runs is
  'Atomically lease up to p_limit queued ai_flow_runs to a worker (FOR UPDATE SKIP LOCKED), flipping queued->running and stamping claimed_at. Priority lane: urgent runs (is_urgent) claim before non-urgent runs. Fair across businesses within each priority: runs are ranked oldest-first within each (business, priority) pair and claimed round-robin (oldest per business first), so one business''s bulk backlog cannot starve other businesses'' runs. Bulk cap (non-urgent runs only): a non-urgent run claims only while its business''s running non-urgent count plus its position among that business''s non-urgent queued runs stays within p_max_in_flight_per_business (default 10, NULL for no cap). Urgent runs are exempt from the cap, so a business at its bulk cap still claims urgent runs at once. When p_business_id is given, only that business''s runs are claimable (per-tenant VPS worker). Skips runs whose earliest_claim_at (quiet-hour deferral) has not passed yet. The locking select rechecks status, earliest_claim_at, business, and the cap so a row another worker already committed is not leased again.';

-- The function was dropped and recreated above (same signature, new
-- body), so the grant must be re-stated here.
grant execute on function public.claim_ai_flow_runs(integer, uuid, integer) to service_role;
