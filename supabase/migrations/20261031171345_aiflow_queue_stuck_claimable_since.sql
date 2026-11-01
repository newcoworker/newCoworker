-- Stuck-queue age, without holding an exclusive lock through a backfill.
--
-- A null earliest_claim_at used to fall back to created_at, so a run that
-- had just been re-queued looked days old. queued_since is when the run
-- last became queued. The claimable instant is the later of that stamp
-- and earliest_claim_at.
--
-- This file only does catalog work. Supabase CLI 2.78.1 (the version CI
-- pins) runs each migration in one transaction, and every lock is held
-- until that transaction commits. ADD COLUMN takes ACCESS EXCLUSIVE, so
-- a backfill or an index build in this file would keep that lock for the
-- whole scan. The backfill, the constraint validation, and the index are
-- later files. lock_timeout fails the deploy instead of waiting behind a
-- long lock. statement_timeout bounds this file, which does not scan
-- ai_flow_runs.

set local lock_timeout = '5s';
set local statement_timeout = '30s';

alter table public.ai_flow_runs
  add column if not exists queued_since timestamptz,
  add column if not exists queue_reclaims integer not null default 0,
  add column if not exists last_reclaim_at timestamptz;

comment on column public.ai_flow_runs.queued_since is
  'Null once the run leaves queued. While queued, when the run last became queued, or when a future hold was released. The stuck sweep ages from the later of this and earliest_claim_at, never from created_at.';

comment on column public.ai_flow_runs.queue_reclaims is
  'How many times this run returned from running to queued while it was immediately claimable (stale reclaim, error retry, or a pause requeue) without the step index moving forward. A future hold does not count. Reset when current_step advances, and when the run enters queued from a parked or terminal status. The stuck sweep pages at the reclaim threshold so a crash loop that keeps resetting queued_since still alerts. A healthy multi-step run does not accumulate this across steps.';

comment on column public.ai_flow_runs.last_reclaim_at is
  'When queue_reclaims last increased. Reclaim alerts age from this instant, never from created_at, including while the run is running and queued_since is null. Cleared when the counter resets.';

-- grants: none (stamp_ai_flow_run_queued_since): trigger, runs as owner

create or replace function public.stamp_ai_flow_run_queued_since()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  v_old timestamptz;
  v_new timestamptz;
begin
  -- A step that moved forward completed work, including when this same
  -- update also leaves queued. Do this before the early return below.
  if tg_op = 'UPDATE' and new.current_step > old.current_step then
    new.queue_reclaims := 0;
    new.last_reclaim_at := null;
  elsif tg_op = 'UPDATE' and old.status = 'running'
     and new.status = 'queued'
     and (new.earliest_claim_at is null or new.earliest_claim_at <= pg_catalog.now()) then
    -- Claimable return from running (reclaim, crash retry, pause requeue).
    -- A future earliest_claim_at is a deferral and does not count.
    new.queue_reclaims := coalesce(old.queue_reclaims, 0) + 1;
    new.last_reclaim_at := pg_catalog.now();
  elsif tg_op = 'UPDATE'
    and old.status is distinct from 'queued'
    and old.status is distinct from 'running' then
    new.queue_reclaims := 0;
    new.last_reclaim_at := null;
  end if;

  if new.status is distinct from 'queued' then
    new.queued_since := null;
    return new;
  end if;

  -- An explicit null must not reach the check constraint. A transition
  -- into queued also lands here, because leaving queued clears the stamp.
  if new.queued_since is null then
    new.queued_since := pg_catalog.now();
    return new;
  end if;

  if tg_op = 'INSERT' then
    return new;
  end if;

  if old.status is distinct from 'queued' then
    if new.queued_since is not distinct from old.queued_since then
      new.queued_since := pg_catalog.now();
    end if;
    return new;
  end if;

  if new.queued_since is distinct from old.queued_since then
    return new;
  end if;

  if new.earliest_claim_at is not distinct from old.earliest_claim_at then
    return new;
  end if;

  -- Still queued. Reset only when the previous hold was still in the
  -- future and the new claimable instant is earlier. Moving a due time
  -- earlier while it stays in the past keeps the clock.
  v_old := greatest(coalesce(old.earliest_claim_at, old.queued_since), old.queued_since);
  v_new := greatest(coalesce(new.earliest_claim_at, old.queued_since), old.queued_since);
  if v_old > pg_catalog.now() and v_new < v_old then
    new.queued_since := pg_catalog.now();
  end if;
  return new;
end;
$$;

revoke execute on function public.stamp_ai_flow_run_queued_since() from public, anon, authenticated;

drop trigger if exists ai_flow_runs_stamp_queued_since on public.ai_flow_runs;
create trigger ai_flow_runs_stamp_queued_since
  before insert or update of status, earliest_claim_at, queued_since, current_step
  on public.ai_flow_runs
  for each row
  execute function public.stamp_ai_flow_run_queued_since();

-- Enforced for new writes now. Existing queued rows are filled by the
-- backfill migration, then a later migration validates the whole table.
-- NOT VALID takes SHARE UPDATE EXCLUSIVE, not ACCESS EXCLUSIVE.
alter table public.ai_flow_runs
  drop constraint if exists ai_flow_runs_queued_since_when_queued;
alter table public.ai_flow_runs
  add constraint ai_flow_runs_queued_since_when_queued
  check (status <> 'queued' or queued_since is not null) not valid;

create or replace function public.ai_flow_run_claimable_at(
  p_earliest_claim_at timestamptz,
  p_queued_since timestamptz
) returns timestamptz
language sql
immutable
parallel safe
set search_path = pg_catalog
as $$
  select greatest(coalesce(p_earliest_claim_at, p_queued_since), p_queued_since);
$$;

comment on function public.ai_flow_run_claimable_at(timestamptz, timestamptz) is
  'When a queued run became claimable: the later of queued_since and earliest_claim_at. A future claim time wins. A null claim time uses queued_since, never created_at.';

revoke execute on function public.ai_flow_run_claimable_at(timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.ai_flow_run_claimable_at(timestamptz, timestamptz) to service_role;

-- Drop the previous 2-arg signature so the API does not keep an overload.
drop function if exists public.ai_flow_stuck_queues(timestamptz, interval);

create function public.ai_flow_stuck_queues(
  p_now timestamptz,
  p_older_than interval,
  p_reclaim_after integer default 3
)
returns table (
  business_id uuid,
  run_id uuid,
  claim_at timestamptz,
  reason text,
  reclaims integer
)
language sql
stable
security invoker
set search_path = public
as $$
  select distinct on (s.business_id)
    s.business_id,
    s.run_id,
    s.claim_at,
    s.reason,
    s.reclaims
  from (
    select
      r.business_id,
      r.id as run_id,
      public.ai_flow_run_claimable_at(r.earliest_claim_at, r.queued_since) as claim_at,
      'age'::text as reason,
      r.queue_reclaims as reclaims,
      0 as sort_reason
    from public.ai_flow_runs r
    where r.status = 'queued'
      and r.claimed_at is null
      and r.queued_since is not null
      and (r.earliest_claim_at is null or r.earliest_claim_at <= p_now)
      and public.ai_flow_run_claimable_at(r.earliest_claim_at, r.queued_since)
        <= p_now - p_older_than
    union all
    select
      r.business_id,
      r.id as run_id,
      r.last_reclaim_at as claim_at,
      'reclaims'::text as reason,
      r.queue_reclaims as reclaims,
      1 as sort_reason
    from public.ai_flow_runs r
    where r.status in ('queued', 'running')
      and r.queue_reclaims >= greatest(p_reclaim_after, 1)
      and r.last_reclaim_at is not null
  ) s
  order by s.business_id, s.sort_reason, s.claim_at, s.run_id;
$$;

comment on function public.ai_flow_stuck_queues(timestamptz, interval, integer) is
  'One row per business: the oldest claimable queued run past p_older_than (reason age), or else a queued or running run restarted at least p_reclaim_after times (reason reclaims). Age uses the claimable instant. Reclaims use last_reclaim_at, never created_at. A future earliest_claim_at is not claimable.';

revoke execute on function public.ai_flow_stuck_queues(timestamptz, interval, integer) from public, anon, authenticated;
grant execute on function public.ai_flow_stuck_queues(timestamptz, interval, integer) to service_role;

create or replace function public.ai_flow_runs_still_stuck(
  p_run_ids uuid[],
  p_now timestamptz,
  p_older_than interval,
  p_reclaim_after integer default 3
)
returns table (
  business_id uuid,
  run_id uuid,
  claim_at timestamptz,
  reason text,
  reclaims integer
)
language sql
stable
security invoker
set search_path = public
as $$
  select distinct on (s.run_id)
    s.business_id,
    s.run_id,
    s.claim_at,
    s.reason,
    s.reclaims
  from (
    select
      r.business_id,
      r.id as run_id,
      public.ai_flow_run_claimable_at(r.earliest_claim_at, r.queued_since) as claim_at,
      'age'::text as reason,
      r.queue_reclaims as reclaims,
      0 as sort_reason
    from public.ai_flow_runs r
    where r.id = any(p_run_ids)
      and r.status = 'queued'
      and r.claimed_at is null
      and r.queued_since is not null
      and (r.earliest_claim_at is null or r.earliest_claim_at <= p_now)
      and public.ai_flow_run_claimable_at(r.earliest_claim_at, r.queued_since)
        <= p_now - p_older_than
    union all
    select
      r.business_id,
      r.id as run_id,
      r.last_reclaim_at as claim_at,
      'reclaims'::text as reason,
      r.queue_reclaims as reclaims,
      1 as sort_reason
    from public.ai_flow_runs r
    where r.id = any(p_run_ids)
      and r.status in ('queued', 'running')
      and r.queue_reclaims >= greatest(p_reclaim_after, 1)
      and r.last_reclaim_at is not null
  ) s
  order by s.run_id, s.sort_reason;
$$;

comment on function public.ai_flow_runs_still_stuck(uuid[], timestamptz, interval, integer) is
  'The subset of p_run_ids that are still queued and over the age threshold, or still restarting past p_reclaim_after. The sweep calls this immediately before it alerts.';

revoke execute on function public.ai_flow_runs_still_stuck(uuid[], timestamptz, interval, integer) from public, anon, authenticated;
grant execute on function public.ai_flow_runs_still_stuck(uuid[], timestamptz, interval, integer) to service_role;

drop function if exists public.ai_flow_health_incident_state(timestamptz);

create function public.ai_flow_health_incident_state(p_since timestamptz)
returns table (
  business_id uuid,
  kind text,
  event text,
  clear_at timestamptz,
  alert_minutes integer,
  event_at timestamptz,
  run_id text,
  alert_run_id text
)
language sql
stable
security invoker
set search_path = public
as $$
  with events as (
    select
      l.business_id,
      case
        when l.event in (
          'aiflow_queue_stuck',
          'aiflow_queue_stuck_clear',
          'aiflow_queue_stuck_pending',
          'aiflow_queue_stuck_pending_clear'
        ) then 'queue'
        else 'calendar'
      end as kind,
      l.event,
      l.created_at,
      l.id,
      nullif(l.payload->>'run_id', '') as payload_run_id,
      case
        when l.event = 'aiflow_queue_stuck'
          and coalesce(l.payload->>'minutes', '') ~ '^[0-9]+$'
        then (l.payload->>'minutes')::integer
        else null
      end as alert_minutes
    from public.system_logs l
    where l.business_id is not null
      and l.created_at >= p_since
      and l.event in (
        'aiflow_queue_stuck',
        'aiflow_queue_stuck_clear',
        'aiflow_queue_stuck_pending',
        'aiflow_queue_stuck_pending_clear',
        'aiflow_calendar_precheck_burst',
        'aiflow_calendar_precheck_burst_clear'
      )
  )
  select distinct on (e.business_id, e.kind)
    e.business_id,
    e.kind,
    e.event,
    case
      when e.kind = 'queue' then (
        select max(c.created_at)
        from events c
        where c.business_id = e.business_id
          and c.kind = 'queue'
          and c.event = 'aiflow_queue_stuck_clear'
      )
      else null
    end as clear_at,
    case
      when e.kind = 'queue' then (
        select a.alert_minutes
        from events a
        where a.business_id = e.business_id
          and a.event = 'aiflow_queue_stuck'
          and a.alert_minutes is not null
        order by a.created_at desc, a.id desc
        limit 1
      )
      else null
    end as alert_minutes,
    e.created_at as event_at,
    e.payload_run_id as run_id,
    case
      when e.kind = 'queue' then (
        select a.payload_run_id
        from events a
        where a.business_id = e.business_id
          and a.event = 'aiflow_queue_stuck'
          and a.payload_run_id is not null
        order by a.created_at desc, a.id desc
        limit 1
      )
      else null
    end as alert_run_id
  from events e
  order by e.business_id, e.kind, e.created_at desc, e.id desc;
$$;

comment on function public.ai_flow_health_incident_state(timestamptz) is
  'Latest queue or calendar health log per business since p_since. event_at and run_id are that log. clear_at, alert_minutes, and alert_run_id come from the latest queue clear and the latest queue alert, so a cooldown applies only to the same run.';

revoke execute on function public.ai_flow_health_incident_state(timestamptz) from public, anon, authenticated;
grant execute on function public.ai_flow_health_incident_state(timestamptz) to service_role;

-- Created in 20261031014635 without a revoke. Drop and recreate reset the
-- incident function ACL above. This one was only granted, so revoke here.
revoke execute on function public.ai_flow_calendar_precheck_bursts(timestamptz, timestamptz, integer) from public, anon, authenticated;
grant execute on function public.ai_flow_calendar_precheck_bursts(timestamptz, timestamptz, integer) to service_role;

-- One row. The data API does not pin a session across the sweep's calls, so
-- pg_try_advisory_lock would stick on whichever pool connection ran it
-- and would not cover the later reads. A TTL on this row does.
create table if not exists public.ai_flow_queue_health_sweep (
  id integer primary key check (id = 1),
  holder text,
  locked_until timestamptz
);

alter table public.ai_flow_queue_health_sweep enable row level security;

insert into public.ai_flow_queue_health_sweep (id)
select 1
where not exists (
  select 1 from public.ai_flow_queue_health_sweep where id = 1
);

grant select, insert, update, delete on table public.ai_flow_queue_health_sweep to service_role;

create or replace function public.ai_flow_queue_health_try_lock(
  p_holder text,
  p_ttl_seconds integer default 180
)
returns boolean
language plpgsql
volatile
set search_path = public
as $$
declare
  v_ok boolean;
begin
  update public.ai_flow_queue_health_sweep
  set holder = p_holder,
      locked_until = pg_catalog.now() + make_interval(secs => greatest(p_ttl_seconds, 1))
  where id = 1
    and (
      locked_until is null
      or locked_until < pg_catalog.now()
      or holder = p_holder
    )
  returning true into v_ok;
  return coalesce(v_ok, false);
end;
$$;

comment on function public.ai_flow_queue_health_try_lock(text, integer) is
  'Take or renew the queue-health sweep lease. Default 180s is above the route maxDuration of 60s. The same holder extends it. False when another holder is inside the window. A session advisory lock would not span separate API calls.';

revoke execute on function public.ai_flow_queue_health_try_lock(text, integer) from public, anon, authenticated;
grant execute on function public.ai_flow_queue_health_try_lock(text, integer) to service_role;

create or replace function public.ai_flow_queue_health_unlock(p_holder text)
returns boolean
language plpgsql
volatile
set search_path = public
as $$
declare
  v_ok boolean;
begin
  update public.ai_flow_queue_health_sweep
  set holder = null,
      locked_until = null
  where id = 1
    and holder = p_holder
  returning true into v_ok;
  return coalesce(v_ok, false);
end;
$$;

comment on function public.ai_flow_queue_health_unlock(text) is
  'Release the queue-health sweep lease when the holder matches.';

revoke execute on function public.ai_flow_queue_health_unlock(text) from public, anon, authenticated;
grant execute on function public.ai_flow_queue_health_unlock(text) to service_role;
