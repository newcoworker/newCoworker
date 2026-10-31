-- Per-business health of the AiFlow queue and of calendar prechecks.
--
-- A mocked query cannot prove these filters. The sweep reads them through
-- service_role RPCs:
--   stuck: the oldest claimable queued run whose claim time is older than
--     the threshold (a future earliest_claim_at is not claimable yet)
--   bursts: warn-level calendar precheck holds in the window, per business
--   incidents: the latest stuck/clear or burst/clear log, so one incident
--     pages once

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
    coalesce(r.earliest_claim_at, r.created_at) as claim_at
  from public.ai_flow_runs r
  where r.status = 'queued'
    and (r.earliest_claim_at is null or r.earliest_claim_at <= p_now)
    and coalesce(r.earliest_claim_at, r.created_at) <= p_now - p_older_than
  order by r.business_id, coalesce(r.earliest_claim_at, r.created_at) asc, r.id asc;
$$;

create or replace function public.ai_flow_calendar_precheck_bursts(
  p_since timestamptz,
  p_now timestamptz,
  p_threshold integer
)
returns table (business_id uuid, failure_count integer)
language sql
stable
security invoker
set search_path = public
as $$
  select s.business_id, count(*)::integer as failure_count
  from public.system_logs s
  where s.event = 'ai_flow_booking_precheck_calendar_hold'
    and s.level = 'warn'
    and s.business_id is not null
    and s.created_at >= p_since
    and s.created_at <= p_now
  group by s.business_id
  having count(*) >= p_threshold;
$$;

create or replace function public.ai_flow_health_incident_state(
  p_since timestamptz
)
returns table (business_id uuid, kind text, event text)
language sql
stable
security invoker
set search_path = public
as $$
  select distinct on (s.business_id, s.kind)
    s.business_id,
    s.kind,
    s.event
  from (
    select
      l.business_id,
      case
        when l.event in ('aiflow_queue_stuck', 'aiflow_queue_stuck_clear') then 'queue'
        else 'calendar'
      end as kind,
      l.event,
      l.created_at,
      l.id
    from public.system_logs l
    where l.business_id is not null
      and l.created_at >= p_since
      and l.event in (
        'aiflow_queue_stuck',
        'aiflow_queue_stuck_clear',
        'aiflow_calendar_precheck_burst',
        'aiflow_calendar_precheck_burst_clear'
      )
  ) s
  order by s.business_id, s.kind, s.created_at desc, s.id desc;
$$;

grant execute on function public.ai_flow_stuck_queues(timestamptz, interval) to service_role;
grant execute on function public.ai_flow_calendar_precheck_bursts(timestamptz, timestamptz, integer) to service_role;
grant execute on function public.ai_flow_health_incident_state(timestamptz) to service_role;

create extension if not exists pg_cron;
create extension if not exists pg_net;

do $unschedule$
begin
  perform cron.unschedule('edge-aiflow-queue-health')
  where exists (
    select 1 from cron.job where jobname = 'edge-aiflow-queue-health'
  );
end
$unschedule$;

-- Every five minutes. The stuck threshold is 15 minutes, so one missed
-- tick still pages inside the next. 60s matches the Edge bridge and the route.
select cron.schedule(
  'edge-aiflow-queue-health',
  '*/5 * * * *',
  $$
  select net.http_post(
    url := public._cron_vault_read('edge_base_url') || '/functions/v1/aiflow-queue-health',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || public._cron_vault_read('internal_cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
  $$
);
