-- A stuck-queue alert was using created_at whenever earliest_claim_at was
-- null. A run that had been sleeping since Oct 28, then re-queued by a
-- goal jump with a null claim time, was reported as ready for days. The
-- sweep then paged the owner.
--
-- queued_since is when this row last became queued, or when a claim-time
-- change would otherwise have made it look older than it is. The claimable
-- instant is the later of that stamp and earliest_claim_at, so a future
-- hold is not "ready" and clearing the hold does not fall back to created_at.
--
-- One before-row trigger is the writer. Inserts, status transitions back
-- to queued, and claim-time rewrites all land here: goal jump, reply and
-- call wakeups, retries, stale reclaim, drip re-pace, quiet-hour release,
-- and the SQL resume/escalate functions. A writer that forgets the column
-- still gets a stamp.

alter table public.ai_flow_runs
  add column if not exists queued_since timestamptz;

comment on column public.ai_flow_runs.queued_since is
  'When this run last entered status=queued, or when a claim-time change would otherwise have made the stuck-queue age look older. Null on rows that are not queued. The stuck sweep ages from the later of this and earliest_claim_at, never from created_at.';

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
  if new.status is distinct from 'queued' then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if new.queued_since is null then
      new.queued_since := pg_catalog.now();
    end if;
    return new;
  end if;

  -- Running, parked, or terminal -> queued. The previous stamp belongs
  -- to an earlier wait.
  if old.status is distinct from 'queued' then
    if new.queued_since is not distinct from old.queued_since then
      new.queued_since := pg_catalog.now();
    end if;
    return new;
  end if;

  -- The writer set the stamp itself.
  if new.queued_since is distinct from old.queued_since then
    return new;
  end if;

  if new.earliest_claim_at is not distinct from old.earliest_claim_at then
    return new;
  end if;

  -- Still queued, claim time changed, stamp not set by the writer.
  -- If the new claimable instant would be earlier than the old one
  -- (a future hold cleared back to an old queued_since), start the
  -- clock now. Moving the hold later keeps the existing stamp: the
  -- age expression already uses the later claim time.
  v_old := greatest(coalesce(old.earliest_claim_at, old.queued_since), old.queued_since);
  v_new := greatest(coalesce(new.earliest_claim_at, old.queued_since), old.queued_since);
  if v_old is not null and (v_new is null or v_new < v_old) then
    new.queued_since := pg_catalog.now();
  end if;
  return new;
end;
$$;

drop trigger if exists ai_flow_runs_stamp_queued_since on public.ai_flow_runs;
create trigger ai_flow_runs_stamp_queued_since
  before insert or update on public.ai_flow_runs
  for each row
  execute function public.stamp_ai_flow_run_queued_since();

-- Existing queued rows. A future earliest_claim_at is not copied into
-- the stamp: the age expression treats queued_since as a floor, and a
-- future floor would keep a released run looking unclaimable. A past
-- claim time is included so a row that has been ready since that time
-- keeps its age. greatest() ignores nulls.
--
-- The revision and updated_at triggers are off for this write. Leaving
-- them on would bump revision on every queued run and fail the optimistic
-- concurrency checks in-flight workers are holding.
alter table public.ai_flow_runs disable trigger ai_flow_runs_bump_revision;
alter table public.ai_flow_runs disable trigger ai_flow_runs_touch_updated_at;

update public.ai_flow_runs
set queued_since = greatest(
  created_at,
  updated_at,
  case
    when earliest_claim_at is not null and earliest_claim_at <= pg_catalog.now()
      then earliest_claim_at
    else null
  end
)
where status = 'queued'
  and queued_since is null;

alter table public.ai_flow_runs enable trigger ai_flow_runs_bump_revision;
alter table public.ai_flow_runs enable trigger ai_flow_runs_touch_updated_at;

alter table public.ai_flow_runs
  drop constraint if exists ai_flow_runs_queued_since_when_queued;
alter table public.ai_flow_runs
  add constraint ai_flow_runs_queued_since_when_queued
  check (status <> 'queued' or queued_since is not null);

-- One definition for the sweep and for the index. Immutable: it reads
-- only its arguments. Do not change the signature; the index below
-- depends on it.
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

grant execute on function public.ai_flow_run_claimable_at(timestamptz, timestamptz) to service_role;

create or replace function public.ai_flow_stuck_queues(
  p_now timestamptz,
  p_older_than interval
)
returns table (business_id uuid, run_id uuid, claim_at timestamptz)
language sql
stable
security invoker
set search_path = public
as $$
  select distinct on (r.business_id)
    r.business_id,
    r.id as run_id,
    public.ai_flow_run_claimable_at(r.earliest_claim_at, r.queued_since) as claim_at
  from public.ai_flow_runs r
  where r.status = 'queued'
    and r.claimed_at is null
    and r.queued_since is not null
    and (r.earliest_claim_at is null or r.earliest_claim_at <= p_now)
    and public.ai_flow_run_claimable_at(r.earliest_claim_at, r.queued_since)
      <= p_now - p_older_than
  order by
    r.business_id,
    public.ai_flow_run_claimable_at(r.earliest_claim_at, r.queued_since) asc,
    r.id asc;
$$;

comment on function public.ai_flow_stuck_queues(timestamptz, interval) is
  'Oldest claimable queued run per business whose claimable instant is older than p_older_than. Claimable instant is the later of queued_since and earliest_claim_at. A future earliest_claim_at is not claimable. One row per business so a large backlog cannot hide another tenant.';

grant execute on function public.ai_flow_stuck_queues(timestamptz, interval) to service_role;

-- Re-read the flagged runs in one primary-key lookup before the sweep
-- sends. A run the worker finished between the scan and the send is absent.
create or replace function public.ai_flow_runs_still_stuck(
  p_run_ids uuid[],
  p_now timestamptz,
  p_older_than interval
)
returns table (business_id uuid, run_id uuid, claim_at timestamptz)
language sql
stable
security invoker
set search_path = public
as $$
  select
    r.business_id,
    r.id as run_id,
    public.ai_flow_run_claimable_at(r.earliest_claim_at, r.queued_since) as claim_at
  from public.ai_flow_runs r
  where r.id = any(p_run_ids)
    and r.status = 'queued'
    and r.claimed_at is null
    and r.queued_since is not null
    and (r.earliest_claim_at is null or r.earliest_claim_at <= p_now)
    and public.ai_flow_run_claimable_at(r.earliest_claim_at, r.queued_since)
      <= p_now - p_older_than;
$$;

comment on function public.ai_flow_runs_still_stuck(uuid[], timestamptz, interval) is
  'The subset of p_run_ids that are still queued, unclaimed, and claimable for longer than p_older_than. The queue-health sweep calls this immediately before it alerts.';

grant execute on function public.ai_flow_runs_still_stuck(uuid[], timestamptz, interval) to service_role;

-- Return type gains clear_at and alert_minutes so the sweep can apply
-- the post-clear cooldown without a second log scan. create or replace
-- cannot change OUT columns.
drop function if exists public.ai_flow_health_incident_state(timestamptz);

create function public.ai_flow_health_incident_state(p_since timestamptz)
returns table (
  business_id uuid,
  kind text,
  event text,
  clear_at timestamptz,
  alert_minutes integer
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
    end as alert_minutes
  from events e
  order by e.business_id, e.kind, e.created_at desc, e.id desc;
$$;

comment on function public.ai_flow_health_incident_state(timestamptz) is
  'Latest queue or calendar health log per business since p_since, plus the queue clear time and the minutes from the latest queue alert. Pending is the first of the two checks required before a queue alert.';

grant execute on function public.ai_flow_health_incident_state(timestamptz) to service_role;

-- Matches the stuck scan: one oldest claimable row per business, queued
-- rows only. Thousands of businesses stay an index scan of the queued
-- subset, not a seq scan of every historical run.
create index if not exists ai_flow_runs_queued_claimable_idx
  on public.ai_flow_runs (
    business_id,
    (public.ai_flow_run_claimable_at(earliest_claim_at, queued_since)),
    id
  )
  where status = 'queued' and queued_since is not null;
