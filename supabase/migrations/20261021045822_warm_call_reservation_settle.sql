-- Settle voice reservations that outlived their call.
--
-- Oct 20 2026, HQ Meta warm calls: Tammie's lead leg went to voicemail, the
-- handoff session flipped to done, and the reservation stayed state=active
-- because the leg was answered with no media stream. voice_try_finalize
-- waited for a bridge end that never arrives. The next claim (Jessinna) then
-- lost voice_check_availability to concurrent_limit.
--
-- The hangup webhook now one-side finalizes that shape. This sweep is the
-- backstop for a webhook that never landed: any active or pending_answer
-- reservation whose handoff session is done, or whose media session has
-- ended, and that has no still-open media row.
--
-- reserved_total_seconds is the billing grant, not a call lifetime. A live
-- conversation past that grant must keep its slot.

create or replace function voice_sweep_finished_reservations()
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  n int := 0;
  ids text[] := '{}';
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
      end if;
    exception
      when others then
        raise warning 'voice_sweep_finished_reservations: % failed: %',
          rec.call_control_id, sqlerrm;
    end;
  end loop;

  return jsonb_build_object('settled', n, 'ids', to_jsonb(ids));
end;
$$;

comment on function voice_sweep_finished_reservations() is
  'One-side settles active or pending_answer reservations whose session is done '
  'and that have no open media row. Does not treat the billing grant as a TTL. '
  'Returns {settled, ids}.';

grant execute on function voice_sweep_finished_reservations() to service_role;

-- Same signature as 20260822071559 so voice-settlement-sweep needs no new args.
-- The new count and id list ride the jsonb the sweep already spreads into telemetry.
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
    'sms_jobs_reclaimed', v_sms,
    'stream_url_nonces_pruned', v_nonces,
    'budget_rows_reconciled', v_budget
  );
end;
$$;

comment on function voice_run_maintenance_sweeps(text, text, text, text, text) is
  'Five-minute voice maintenance. Adds finished_reservations_settled for calls '
  'whose reservation outlived the session.';

grant execute on function voice_run_maintenance_sweeps(text, text, text, text, text) to service_role;
