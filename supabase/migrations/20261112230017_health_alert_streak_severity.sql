-- Streak fields for queue and calendar health incidents, and the voice
-- reservations a finished-call sweep could not settle.
--
-- The incident read already returns the latest log per business and kind.
-- The sweep also needs the latest alert row's level, when that incident
-- opened, and the streak stored on it. A warning that clears stays a
-- warning. The third open within 24 hours, or a warning that is still
-- open after 2 hours, is written at error.
--
-- voice_sweep_finished_reservations used to return only the call ids it
-- settled. A candidate whose finalize returned not ok, or threw, stayed
-- active and was absent from that list. unsettled_ids are those call ids.

set local lock_timeout = '5s';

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
  alert_at timestamptz,
  streak integer,
  opened_at text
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
      l.payload,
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
    end as alert_run_id,
    alert.level as alert_level,
    alert.created_at as alert_at,
    case
      when coalesce(alert.payload->>'streak', '') ~ '^[0-9]+$'
      then (alert.payload->>'streak')::integer
      else null
    end as streak,
    nullif(alert.payload->>'opened_at', '') as opened_at
  from events e
  left join lateral (
    select a.level, a.created_at, a.payload
    from events a
    where a.business_id = e.business_id
      and a.kind = e.kind
      and a.event in ('aiflow_queue_stuck', 'aiflow_calendar_precheck_burst')
    order by a.created_at desc, a.id desc
    limit 1
  ) alert on true
  order by e.business_id, e.kind, e.created_at desc, e.id desc;
$$;

comment on function public.ai_flow_health_incident_state(timestamptz) is
  'Latest queue or calendar health log per business since p_since. event_at and run_id are that log. clear_at, alert_minutes, and alert_run_id come from the latest queue clear and the latest numeric queue alert, so a cooldown applies only to the same run. alert_level, alert_at, streak, and opened_at come from the latest alert row, including one written to escalate a warning.';

revoke execute on function public.ai_flow_health_incident_state(timestamptz) from public, anon, authenticated;
grant execute on function public.ai_flow_health_incident_state(timestamptz) to service_role;

create or replace function voice_sweep_finished_reservations()
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  n int := 0;
  ids text[] := '{}';
  unsettled int := 0;
  unsettled_ids text[] := '{}';
  rec record;
  j jsonb;
begin
  for rec in
    select r.call_control_id, r.business_id, r.id
    from voice_reservations r
    where r.state in ('pending_answer', 'active')
      and not exists (
        select 1
        from voice_active_sessions live
        where live.call_control_id = r.call_control_id
          and live.ended_at is null
      )
      and (
        exists (
          select 1
          from voice_handoff_sessions h
          where h.call_control_id = r.call_control_id
            and h.status = 'done'
        )
        or exists (
          select 1
          from voice_active_sessions a
          where a.call_control_id = r.call_control_id
            and a.ended_at is not null
        )
      )
  loop
    begin
      insert into voice_settlements (
        call_control_id,
        business_id,
        reservation_id,
        telnyx_ended_at,
        first_signal_at
      )
      values (
        rec.call_control_id,
        rec.business_id,
        rec.id,
        now(),
        now()
      )
      on conflict (call_control_id) do update set
        telnyx_ended_at = coalesce(voice_settlements.telnyx_ended_at, excluded.telnyx_ended_at),
        first_signal_at = least(
          coalesce(voice_settlements.first_signal_at, excluded.first_signal_at),
          excluded.first_signal_at
        ),
        reservation_id = coalesce(voice_settlements.reservation_id, excluded.reservation_id);

      j := voice_try_finalize_settlement(rec.call_control_id, true);

      -- already_finalized returns ok without moving a reservation that is
      -- still active. Force the slot closed once finalize has accepted the row.
      if coalesce((j->>'ok')::boolean, false) then
        update voice_reservations
        set state = 'settled', updated_at = now()
        where call_control_id = rec.call_control_id
          and state in ('pending_answer', 'active');
        n := n + 1;
        ids := ids || rec.call_control_id;
      else
        unsettled := unsettled + 1;
        unsettled_ids := unsettled_ids || rec.call_control_id;
      end if;
    exception
      when others then
        unsettled := unsettled + 1;
        unsettled_ids := unsettled_ids || rec.call_control_id;
        raise warning 'voice_sweep_finished_reservations: % failed: %',
          rec.call_control_id, sqlerrm;
    end;
  end loop;

  return jsonb_build_object(
    'settled', n,
    'ids', to_jsonb(ids),
    'unsettled', unsettled,
    'unsettled_ids', to_jsonb(unsettled_ids)
  );
end;
$$;

comment on function voice_sweep_finished_reservations() is
  'One-side settles active or pending_answer reservations whose session is done '
  'and that have no open media row. Does not treat the billing grant as a TTL. '
  'Returns {settled, ids, unsettled, unsettled_ids}. unsettled_ids stayed active '
  'because finalize returned not ok or threw.';

grant execute on function voice_sweep_finished_reservations() to service_role;

-- Same signature as 20260822071559 so voice-settlement-sweep needs no new args.
create or replace function voice_run_maintenance_sweeps(
  p_settlement_min_age text default '15 minutes',
  p_session_stale text default '15 minutes',
  p_res_unanswered text default '3 minutes',
  p_res_no_ws text default '10 minutes',
  p_sms_stale text default '15 minutes'
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_settlements int;
  v_sessions int;
  v_reaped int;
  v_res int;
  v_finished jsonb;
  v_sms int;
  v_nonces int;
  v_budget int;
  v_sess interval := cast(p_session_stale as interval);
  v_ua interval := cast(p_res_unanswered as interval);
  v_nows interval := cast(p_res_no_ws as interval);
  v_sms_iv interval := cast(p_sms_stale as interval);
begin
  v_settlements := voice_sweep_stale_settlements(p_settlement_min_age);
  v_sessions := voice_sweep_zombie_active_sessions(v_sess);
  v_reaped := voice_reap_ended_active_sessions();
  v_res := voice_sweep_stale_reservations(v_ua, v_nows);
  v_finished := voice_sweep_finished_reservations();
  v_sms := sms_reclaim_stale_processing_jobs(v_sms_iv);
  v_nonces := stream_url_nonces_prune_expired();
  v_budget := voice_reconcile_recent_period_usage();
  return jsonb_build_object(
    'stale_settlements_finalized', v_settlements,
    'zombie_sessions_swept', v_sessions,
    'ended_sessions_reaped', v_reaped,
    'stale_reservations_released', v_res,
    'finished_reservations_settled', coalesce((v_finished->>'settled')::int, 0),
    'finished_reservation_ids', coalesce(v_finished->'ids', '[]'::jsonb),
    'unsettled_reservations', coalesce((v_finished->>'unsettled')::int, 0),
    'unsettled_reservation_ids', coalesce(v_finished->'unsettled_ids', '[]'::jsonb),
    'sms_jobs_reclaimed', v_sms,
    'stream_url_nonces_pruned', v_nonces,
    'budget_rows_reconciled', v_budget
  );
end;
$$;

comment on function voice_run_maintenance_sweeps(text, text, text, text, text) is
  'Five-minute voice maintenance. finished_reservation_ids were settled after the '
  'session ended. unsettled_reservation_ids matched that predicate and stayed active.';

grant execute on function voice_run_maintenance_sweeps(text, text, text, text, text) to service_role;
