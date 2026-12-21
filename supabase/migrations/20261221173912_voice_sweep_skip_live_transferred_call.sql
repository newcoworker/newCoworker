-- The maintenance sweep must not settle a call that was transferred to a
-- human and is still live. After an AI-to-human transfer the bridge stops
-- streaming, so voice_active_sessions.ended_at is set while the caller and
-- teammate keep talking. The old selection treated that ended media row as
-- "call finished", freed the reservation slot early, and sent a false
-- "settled after the call ended" warning (Dec 21 2026, Nov 24 2026).
--
-- Now an ended media row only counts as finished when no handoff session is
-- still live (status <> 'done'). A live handoff session settles through the
-- hangup webhook instead. Backstop: if the handoff session is still not
-- done 4 hours after the media ended (or after the reservation was created
-- when there is no media row), settle anyway so a lost hangup webhook
-- cannot hold a slot forever. 4 hours is well above the longest observed
-- post-transfer tail (49 minutes).
--
-- Billing is unchanged: finalize still uses
-- least(telnyx_ended_at, bridge_media_ended_at), i.e. AI audio end.
--
-- The same guard is applied below to voice_sweep_stale_settlements and
-- voice_sweep_zombie_active_sessions, the other maintenance sweeps that
-- could one-side settle a live transferred call. The remaining sweeps
-- cannot: voice_sweep_stale_reservations only releases unanswered or
-- answered-without-WebSocket reservations (a transferred call is neither),
-- and voice_reap_ended_active_sessions only deletes an ended media row
-- once its settlement is finalized (24h hard retain otherwise).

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
        -- Handoff session finished: the call is over (existing behavior,
        -- including the warm-call voicemail case with no media row).
        exists (
          select 1
          from voice_handoff_sessions h
          where h.call_control_id = r.call_control_id
            and h.status = 'done'
        )
        or (
          -- No live handoff session: an ended media row means the call
          -- finished (existing behavior for calls with no handoff row).
          exists (
            select 1
            from voice_active_sessions a
            where a.call_control_id = r.call_control_id
              and a.ended_at is not null
          )
          and not exists (
            select 1
            from voice_handoff_sessions h
            where h.call_control_id = r.call_control_id
              and h.status <> 'done'
          )
        )
        or (
          -- Abandoned transfer backstop: handoff session never reached
          -- 'done' (lost hangup webhook), but the AI media ended, or the
          -- reservation was created, more than 4 hours ago. Settle so the
          -- slot cannot be held forever.
          exists (
            select 1
            from voice_handoff_sessions h
            where h.call_control_id = r.call_control_id
              and h.status <> 'done'
          )
          and coalesce(
            (
              select max(a.ended_at)
              from voice_active_sessions a
              where a.call_control_id = r.call_control_id
            ),
            r.created_at
          ) < now() - interval '4 hours'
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
  'One-side settles active or pending_answer reservations whose call has '
  'finished and that have no open media row. A handoff session that is not '
  'done means the call may still be live after an AI-to-human transfer, so '
  'an ended media row alone does not settle it until the hangup webhook '
  'marks the session done, or 4 hours pass as an abandoned-transfer '
  'backstop. Does not treat the billing grant as a TTL. '
  'Returns {settled, ids, unsettled, unsettled_ids}. unsettled_ids stayed active '
  'because finalize returned not ok or threw.';

grant execute on function voice_sweep_finished_reservations() to service_role;

-- Same live-transfer guard for the stale-settlement sweep. The bridge
-- records bridge_media_ended_at / first_signal_at when AI media ends at
-- transfer time, so without this guard voice_sweep_stale_settlements
-- one-side finalizes and settles a still-live transferred call about
-- 15 minutes after transfer, freeing the slot mid-conversation. Skip rows
-- whose handoff session is still live (status <> 'done') with no 'done'
-- handoff row, until the same 4-hour abandoned-transfer backstop: a first
-- signal more than 4 hours old settles anyway so a lost hangup webhook
-- cannot hold a slot forever.
create or replace function voice_sweep_stale_settlements(p_min_age text default '15 minutes')
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  n int := 0;
  rec record;
  j jsonb;
  v_iv interval := cast(p_min_age as interval);
begin
  for rec in
    select s.call_control_id
    from voice_settlements s
    where s.finalized_at is null
      and s.first_signal_at is not null
      and s.first_signal_at < now() - v_iv
      and not (
        -- Live transferred call: handoff session not done, no done row,
        -- and the 4-hour backstop has not elapsed yet.
        exists (
          select 1
          from voice_handoff_sessions h
          where h.call_control_id = s.call_control_id
            and h.status <> 'done'
        )
        and not exists (
          select 1
          from voice_handoff_sessions h
          where h.call_control_id = s.call_control_id
            and h.status = 'done'
        )
        and s.first_signal_at >= now() - interval '4 hours'
      )
  loop
    j := voice_try_finalize_settlement(rec.call_control_id, true);
    if coalesce((j->>'ok')::boolean, false) then
      n := n + 1;
    end if;
  end loop;
  return n;
end;
$$;

comment on function voice_sweep_stale_settlements(text) is
  'One-side finalizes settlements stuck waiting for a second signal past '
  'p_min_age. A handoff session that is not done means the call may still '
  'be live after an AI-to-human transfer (first_signal_at is stamped when '
  'AI media ends at transfer), so those rows are skipped until the hangup '
  'webhook marks the session done, or the first signal is more than '
  '4 hours old as an abandoned-transfer backstop.';

grant execute on function voice_sweep_stale_settlements(text) to service_role;

-- Same guard for the zombie sweep. Normally the bridge stamps ended_at on
-- WebSocket close at transfer, so a transferred call never reaches this
-- sweep. But if the bridge died without stamping, the unended media row
-- goes silent at transfer time and this sweep would one-side settle the
-- still-live call about 15 minutes later. Skip live handoff sessions
-- until last_seen_at is more than 4 hours old (same backstop); the 24h
-- hard TTL delete below is unchanged.
create or replace function voice_sweep_zombie_active_sessions(
  p_stale interval default interval '15 minutes',
  p_hard interval default interval '24 hours'
)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  n int := 0;
  n_failed int := 0;
  n_forced int := 0;
  rec record;
  v_res uuid;
  j jsonb;
begin
  for rec in
    select call_control_id, business_id, last_seen_at
    from voice_active_sessions s
    where s.ended_at is null
      and s.last_seen_at < now() - p_stale
      and not (
        exists (
          select 1
          from voice_handoff_sessions h
          where h.call_control_id = s.call_control_id
            and h.status <> 'done'
        )
        and not exists (
          select 1
          from voice_handoff_sessions h
          where h.call_control_id = s.call_control_id
            and h.status = 'done'
        )
        and s.last_seen_at >= now() - interval '4 hours'
      )
  loop
    begin
      v_res := null;
      select id into v_res
      from voice_reservations
      where call_control_id = rec.call_control_id
        and state in ('pending_answer', 'active')
      limit 1;

      insert into voice_settlements (
        call_control_id,
        business_id,
        reservation_id,
        bridge_media_ended_at,
        first_signal_at
      )
      values (
        rec.call_control_id,
        rec.business_id,
        v_res,
        rec.last_seen_at,
        rec.last_seen_at
      )
      on conflict (call_control_id) do update set
        bridge_media_ended_at = coalesce(
          voice_settlements.bridge_media_ended_at,
          excluded.bridge_media_ended_at
        ),
        first_signal_at = least(
          coalesce(voice_settlements.first_signal_at, excluded.first_signal_at),
          excluded.first_signal_at
        ),
        reservation_id = coalesce(voice_settlements.reservation_id, excluded.reservation_id);

      j := voice_try_finalize_settlement(rec.call_control_id, true);

      delete from voice_active_sessions where call_control_id = rec.call_control_id;
      n := n + 1;
    exception
      when others then
        n_failed := n_failed + 1;
        raise warning 'voice_sweep_zombie_active_sessions: % failed: %',
          rec.call_control_id, sqlerrm;
    end;
  end loop;

  delete from voice_active_sessions
  where ended_at is null
    and last_seen_at < now() - p_hard;
  get diagnostics n_forced = row_count;

  if n_failed > 0 or n_forced > 0 then
    raise warning 'voice_sweep_zombie_active_sessions: swept=% failed=% force_deleted=%',
      n, n_failed, n_forced;
  end if;

  return n + n_forced;
end;
$$;

comment on function voice_sweep_zombie_active_sessions(interval, interval) is
  'Settles and removes unended voice_active_sessions rows gone silent past '
  'p_stale. Per-row failures are warned and skipped; rows silent past p_hard '
  'are deleted regardless so a leak cannot wedge redeploy safety checks. '
  'Rows whose handoff session is not done are skipped until silent more '
  'than 4 hours, so a bridge that died at transfer cannot settle a '
  'still-live transferred call.';

grant execute on function voice_sweep_zombie_active_sessions(interval, interval) to service_role;
