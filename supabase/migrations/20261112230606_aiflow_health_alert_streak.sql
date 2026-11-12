-- Streak fields for AiFlow queue and calendar health incidents.
--
-- The sweep still treats the latest log per business and kind as the open
-- or cleared incident. These columns describe the latest stuck or burst
-- log so the sweep can warn on the first two incidents in a streak, raise
-- a system error on the third, and escalate one warning that does not
-- clear. clear_at is now the latest real clear for both kinds. A pending
-- clear does not count: the queue was never alerted.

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
  alert_run_id text,
  alert_level text,
  alert_streak integer,
  alert_opened_at timestamptz,
  alert_escalated boolean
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
      l.level,
      l.created_at,
      l.id,
      nullif(l.payload->>'run_id', '') as payload_run_id,
      case
        when l.event = 'aiflow_queue_stuck'
          and coalesce(l.payload->>'minutes', '') ~ '^[0-9]+$'
        then (l.payload->>'minutes')::integer
        else null
      end as alert_minutes,
      case
        when l.event in ('aiflow_queue_stuck', 'aiflow_calendar_precheck_burst')
          and coalesce(l.payload->>'streak', '') ~ '^[0-9]+$'
        then (l.payload->>'streak')::integer
        else null
      end as payload_streak,
      case
        when l.event in ('aiflow_queue_stuck', 'aiflow_calendar_precheck_burst')
          and coalesce(l.payload->>'opened_at', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
        then (l.payload->>'opened_at')::timestamptz
        else null
      end as payload_opened_at,
      case
        when l.event in ('aiflow_queue_stuck', 'aiflow_calendar_precheck_burst')
          and coalesce(l.payload->>'escalated', '') in ('true', 't', '1')
        then true
        else false
      end as payload_escalated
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
    (
      select max(c.created_at)
      from events c
      where c.business_id = e.business_id
        and c.kind = e.kind
        and c.event = case
          when e.kind = 'queue' then 'aiflow_queue_stuck_clear'
          else 'aiflow_calendar_precheck_burst_clear'
        end
    ) as clear_at,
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
    end as alert_run_id,
    (
      select a.level
      from events a
      where a.business_id = e.business_id
        and a.kind = e.kind
        and a.event in ('aiflow_queue_stuck', 'aiflow_calendar_precheck_burst')
      order by a.created_at desc, a.id desc
      limit 1
    ) as alert_level,
    (
      select a.payload_streak
      from events a
      where a.business_id = e.business_id
        and a.kind = e.kind
        and a.event in ('aiflow_queue_stuck', 'aiflow_calendar_precheck_burst')
      order by a.created_at desc, a.id desc
      limit 1
    ) as alert_streak,
    (
      select coalesce(a.payload_opened_at, a.created_at)
      from events a
      where a.business_id = e.business_id
        and a.kind = e.kind
        and a.event in ('aiflow_queue_stuck', 'aiflow_calendar_precheck_burst')
      order by a.created_at desc, a.id desc
      limit 1
    ) as alert_opened_at,
    (
      select a.payload_escalated
      from events a
      where a.business_id = e.business_id
        and a.kind = e.kind
        and a.event in ('aiflow_queue_stuck', 'aiflow_calendar_precheck_burst')
      order by a.created_at desc, a.id desc
      limit 1
    ) as alert_escalated
  from events e
  order by e.business_id, e.kind, e.created_at desc, e.id desc;
$$;

comment on function public.ai_flow_health_incident_state(timestamptz) is
  'Latest queue or calendar health log per business since p_since. event_at and run_id are that log. clear_at is the latest real clear for that kind. alert_minutes and alert_run_id come from the latest queue alert that recorded them. alert_level, alert_streak, alert_opened_at, and alert_escalated come from the latest stuck or burst log. alert_opened_at falls back to that log created_at when opened_at is missing or not a timestamp.';

revoke execute on function public.ai_flow_health_incident_state(timestamptz) from public, anon, authenticated;
grant execute on function public.ai_flow_health_incident_state(timestamptz) to service_role;
