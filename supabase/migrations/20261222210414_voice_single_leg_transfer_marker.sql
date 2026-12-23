-- Two false "settled after the call ended" warnings remain after the
-- live-handoff guard in 20261221173912.
--
-- Cause 1, hangup race: on a normal call the bridge stamps
-- voice_active_sessions.ended_at when its media stream closes, a fraction
-- of a second before the Telnyx hangup webhook reaches
-- telnyx-voice-call-end. voice_sweep_finished_reservations had no minimum
-- age on the ended-media case, so a sweep landing in that gap one-side
-- settled a call whose webhook was already in flight and reported the id
-- as stuck. The ended-media case now requires the latest ended_at for the
-- call to be at least 2 minutes old, which gives the webhook time to
-- settle the call itself. A genuinely stuck reservation still settles on
-- a later sweep, 2 minutes later than before. The handoff-done case and
-- the 4-hour abandoned-transfer backstop are unchanged.
--
-- Cause 2, single-leg transfer: the receptionist transfer_to_owner path
-- and the place_ai_call live-transfer path use a Telnyx transfer on the
-- A leg (wt: client_state) and create no voice_handoff_sessions row, so
-- the live-handoff guard cannot see them. The bridge media ends at
-- transfer while the caller and owner keep talking, and the sweeps
-- settled and warned mid-conversation. The wt: hangup webhook also
-- returned handled without ever writing the settlement, so the sweep was
-- the only settler.
--
-- Fix: a live marker on the reservation itself. The bridge records
-- single_leg_transfer_at on voice_reservations for one transfer
-- attempt (voice_record_single_leg_transfer) BEFORE issuing the Telnyx
-- transfer command, carrying the attempt id in the wt: client_state,
-- and confirms after success. Pre-stamping per attempt makes the
-- lifecycle race-safe: a B leg that hangs up before the command
-- returns ends that attempt and the late confirm cannot revive it, a
-- failed retry clears only its own attempt and never an earlier live
-- transfer's marker, and only a terminal bridged hangup (human or
-- machine answered) stamps single_leg_transfer_ended_at
-- (voice_end_single_leg_transfer) and settles the A leg like a normal
-- hangup; a rejected/busy/unanswered B leg holds its attempt's
-- marker, because the caller's A leg is still alive and the AI media
-- fork already detached, so the marker is its only sweep protection
-- until the caller's own hangup settles it (4-hour backstop if that
-- webhook is lost). Columns on voice_reservations instead of a new table: the
-- reservation is already keyed by the unique A-leg call_control_id,
-- already carries the state and business the sweeps need, and already
-- has RLS and service_role grants, so the marker needs no new table,
-- policy, or index, and its lifetime is the reservation lifetime. It is
-- deliberately not a voice_handoff_sessions row: that table drives the
-- handoff chain lifecycle, and a fake row would be read as a chain step.
--
-- While the marker is live (recorded, not ended, and younger than the
-- same 4-hour abandoned-transfer backstop, measured from the later of
-- the marker and the AI media end), the finished, stale-settlement, and
-- zombie sweeps skip the call, exactly like a live handoff session. Past
-- 4 hours the backstop settles anyway, so a lost hangup webhook cannot
-- hold the slot forever. A transfer command that fails while the
-- caller stays with the AI clears the marker as a tombstone
-- (voice_clear_single_leg_transfer keeps the attempt id and stamps
-- ended, so a late confirm for that attempt cannot revive it), and a
-- voicemail pickup on the transferred leg keeps the marker live until
-- the final hangup, because that leg is still the live call.
--
-- Billing is unchanged: finalize still uses
-- least(telnyx_ended_at, bridge_media_ended_at), i.e. AI audio end.
-- voice_sweep_stale_reservations and voice_reap_ended_active_sessions
-- are unchanged for the same reasons as in 20261221173912.

alter table voice_reservations
  add column if not exists single_leg_transfer_at timestamptz,
  add column if not exists single_leg_transfer_ended_at timestamptz,
  add column if not exists single_leg_transfer_attempt_id text;

comment on column voice_reservations.single_leg_transfer_at is
  'Set by the voice bridge after a successful single-leg transfer '
  '(transfer_to_owner or place_ai_call live transfer, wt: client_state, '
  'no voice_handoff_sessions row). While set and '
  'single_leg_transfer_ended_at is null, the caller may still be talking '
  'to the transfer target after the AI media ended, so the maintenance '
  'sweeps skip the call until the wt: hangup webhook ends the marker or '
  'the 4-hour abandoned-transfer backstop passes.';

comment on column voice_reservations.single_leg_transfer_ended_at is
  'Set by telnyx-voice-call-end on the terminal wt: call.hangup. The '
  'same webhook settles the A leg, so the maintenance sweep never has '
  'to report the call as stuck.';

comment on column voice_reservations.single_leg_transfer_attempt_id is
  'Per-attempt id generated by the voice bridge before the Telnyx '
  'transfer command and carried in the wt: client_state. Record, '
  'clear, and end only touch the marker belonging to their attempt, '
  'so a failed retry cannot wipe an earlier live transfer and a late '
  'stamp cannot revive an attempt whose leg already hung up.';

-- Record one attempt's marker. Server time, so the 4-hour backstop
-- compares against the same clock the sweeps use. Only a reservation
-- that still holds its slot can gain a marker; returns whether a row
-- was stamped. Race rules: confirming the same live attempt is a
-- no-op that keeps the original stamp; the same attempt after its leg
-- hung up (ended set) is never revived; a different attempt never
-- overwrites a live marker (the earlier transfer still protects the
-- slot). A null attempt id is the legacy bridge: it stamps only when
-- no ended marker exists, so it cannot revive a finished transfer.
drop function if exists voice_record_single_leg_transfer(text);
create or replace function voice_record_single_leg_transfer(
  p_call_control_id text,
  p_attempt_id text default null
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  update voice_reservations
  set single_leg_transfer_at = case
        when p_attempt_id is not null
          and single_leg_transfer_attempt_id = p_attempt_id
          then single_leg_transfer_at
        else now()
      end,
      single_leg_transfer_ended_at = null,
      single_leg_transfer_attempt_id =
        coalesce(p_attempt_id, single_leg_transfer_attempt_id),
      updated_at = now()
  where call_control_id = p_call_control_id
    and state in ('pending_answer', 'active')
    and (
      (
        single_leg_transfer_at is null
        and single_leg_transfer_ended_at is null
      )
      or (
        p_attempt_id is not null
        and single_leg_transfer_attempt_id = p_attempt_id
        and single_leg_transfer_ended_at is null
      )
      or (
        single_leg_transfer_ended_at is not null
        and single_leg_transfer_attempt_id is distinct from p_attempt_id
        and p_attempt_id is not null
      )
      or (
        p_attempt_id is null
        and single_leg_transfer_ended_at is null
      )
    );
  return found;
end;
$$;

comment on function voice_record_single_leg_transfer(text, text) is
  'Stamps one attempt''s single-leg transfer marker on the A-leg '
  'reservation. Best-effort from the voice bridge: a missing marker '
  'only re-opens the old sweep behavior for that call.';

grant execute on function voice_record_single_leg_transfer(text, text) to service_role;

-- Clear one attempt's marker when its transfer command failed and
-- the caller stayed with the AI (media still attached, so no live
-- protection is needed). Attempt-scoped: a failed retry never wipes
-- an earlier succeeded transfer's live marker. The clear is a
-- tombstone, not an erase: the attempt id stays and ended is
-- stamped, so a late post-success confirm for the same attempt
-- cannot revive it (voice_record_single_leg_transfer refuses an
-- ended attempt). A genuinely new attempt stamps over the
-- tombstone. An already-ended marker is history and is left alone.
-- A null attempt id (legacy bridge / leg) clears only a marker
-- with no attempt id.
drop function if exists voice_clear_single_leg_transfer(text);
create or replace function voice_clear_single_leg_transfer(
  p_call_control_id text,
  p_attempt_id text default null
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  update voice_reservations
  set single_leg_transfer_at = null,
      single_leg_transfer_ended_at = now(),
      updated_at = now()
  where call_control_id = p_call_control_id
    and state in ('pending_answer', 'active')
    and single_leg_transfer_at is not null
    and single_leg_transfer_ended_at is null
    and single_leg_transfer_attempt_id is not distinct from p_attempt_id;
  return found;
end;
$$;

comment on function voice_clear_single_leg_transfer(text, text) is
  'Tombstones one attempt''s live single-leg transfer marker after '
  'its transfer command failed, so the call settles through the '
  'normal AI hangup path and a late confirm cannot revive the '
  'attempt. Never clears another attempt''s marker.';

grant execute on function voice_clear_single_leg_transfer(text, text) to service_role;

-- End one attempt's marker on its terminal wt: hangup. Returns true
-- only for the first terminal event on that attempt's live marker
-- whose reservation still holds
-- its slot, which is the caller signal to settle the A leg. No marker
-- (old bridge, caller-rule leg, cue leg) returns false and the webhook
-- stays a no-op, exactly as before this migration.
drop function if exists voice_end_single_leg_transfer(text);
create or replace function voice_end_single_leg_transfer(
  p_call_control_id text,
  p_attempt_id text default null
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  update voice_reservations
  set single_leg_transfer_ended_at = now(),
      updated_at = now()
  where call_control_id = p_call_control_id
    and state in ('pending_answer', 'active')
    and single_leg_transfer_at is not null
    and single_leg_transfer_ended_at is null
    and single_leg_transfer_attempt_id is not distinct from p_attempt_id;
  return found;
end;
$$;

comment on function voice_end_single_leg_transfer(text, text) is
  'Stamps single_leg_transfer_ended_at on the terminal wt: hangup. '
  'True means a live marker just ended and the A leg should settle in '
  'the webhook; false means no live marker and nothing to settle.';

grant execute on function voice_end_single_leg_transfer(text, text) to service_role;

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
        -- including the warm-call voicemail case with no media row),
        -- unless a later single-leg transfer marker is still live
        -- inside the 4-hour backstop: an earlier done handoff must not
        -- settle a caller now talking to a transfer target. Past the
        -- backstop this arm settles, consistent with the marker arm.
        (
          exists (
            select 1
            from voice_handoff_sessions h
            where h.call_control_id = r.call_control_id
              and h.status = 'done'
          )
          and not (
            r.single_leg_transfer_at is not null
            and r.single_leg_transfer_ended_at is null
            and greatest(
              r.single_leg_transfer_at,
              coalesce(
                (
                  select max(a.ended_at)
                  from voice_active_sessions a
                  where a.call_control_id = r.call_control_id
                ),
                r.single_leg_transfer_at
              )
            ) >= now() - interval '4 hours'
          )
        )
        or (
          -- No live handoff session and no live single-leg transfer
          -- marker: an ended media row means the call finished, once
          -- the end signal is at least 2 minutes old. The grace keeps
          -- the sweep from beating the hangup webhook that is already
          -- in flight on a normal call. A marker older than the
          -- 4-hour backstop is abandoned, not live, and settles here.
          exists (
            select 1
            from voice_active_sessions a
            where a.call_control_id = r.call_control_id
              and a.ended_at is not null
          )
          and (
            select max(a.ended_at)
            from voice_active_sessions a
            where a.call_control_id = r.call_control_id
          ) <= now() - interval '2 minutes'
          and not exists (
            select 1
            from voice_handoff_sessions h
            where h.call_control_id = r.call_control_id
              and h.status <> 'done'
          )
          and not (
            r.single_leg_transfer_at is not null
            and r.single_leg_transfer_ended_at is null
            and greatest(
              r.single_leg_transfer_at,
              coalesce(
                (
                  select max(a.ended_at)
                  from voice_active_sessions a
                  where a.call_control_id = r.call_control_id
                ),
                r.single_leg_transfer_at
              )
            ) >= now() - interval '4 hours'
          )
        )
        or (
          -- Abandoned transfer backstop: the handoff session never
          -- reached 'done', or the single-leg marker never ended (lost
          -- hangup webhook), but the AI media ended, or the reservation
          -- was created, more than 4 hours ago. Settle so the slot
          -- cannot be held forever. The marker arm measures from the
          -- later of the marker and the media end, so a young marker
          -- is never settled by an old media row.
          (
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
          or (
            r.single_leg_transfer_at is not null
            and r.single_leg_transfer_ended_at is null
            and greatest(
              r.single_leg_transfer_at,
              coalesce(
                (
                  select max(a.ended_at)
                  from voice_active_sessions a
                  where a.call_control_id = r.call_control_id
                ),
                r.single_leg_transfer_at
              )
            ) < now() - interval '4 hours'
          )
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
  'done, or a live single-leg transfer marker, means the call may still '
  'be live after an AI-to-human transfer, so an ended media row alone '
  'does not settle it until the hangup webhook ends it, or 4 hours pass '
  'as an abandoned-transfer backstop. The ended-media case also requires '
  'the end signal to be at least 2 minutes old, so the sweep does not '
  'beat a hangup webhook already in flight. Does not treat the billing '
  'grant as a TTL. '
  'Returns {settled, ids, unsettled, unsettled_ids}. unsettled_ids stayed active '
  'because finalize returned not ok or threw.';

grant execute on function voice_sweep_finished_reservations() to service_role;

-- Same live-transfer guard for the stale-settlement sweep, now covering
-- the single-leg marker as well as the handoff session. The bridge
-- records bridge_media_ended_at / first_signal_at when AI media ends at
-- transfer time, so without this guard voice_sweep_stale_settlements
-- one-side finalizes and settles a still-live transferred call about
-- 15 minutes after transfer, freeing the slot mid-conversation. Skip
-- rows with a live handoff session or a live marker until the same
-- 4-hour abandoned-transfer backstop.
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
      and not exists (
        -- Live single-leg transfer: marker recorded, not ended, and
        -- the later of the marker and the first signal is inside the
        -- 4-hour backstop.
        select 1
        from voice_reservations r
        where r.call_control_id = s.call_control_id
          and r.single_leg_transfer_at is not null
          and r.single_leg_transfer_ended_at is null
          and greatest(r.single_leg_transfer_at, s.first_signal_at)
            >= now() - interval '4 hours'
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
  'p_min_age. A handoff session that is not done, or a live single-leg '
  'transfer marker, means the call may still be live after an '
  'AI-to-human transfer (first_signal_at is stamped when AI media ends '
  'at transfer), so those rows are skipped until the hangup webhook '
  'ends the transfer, or the transfer is more than 4 hours old as an '
  'abandoned-transfer backstop.';

grant execute on function voice_sweep_stale_settlements(text) to service_role;

-- Same guard for the zombie sweep, marker included. Normally the bridge
-- stamps ended_at on WebSocket close at transfer, so a transferred call
-- never reaches this sweep. But if the bridge died without stamping,
-- the unended media row goes silent at transfer time and this sweep
-- would one-side settle the still-live call about 15 minutes later.
-- Skip live handoff sessions and live markers until the call has been
-- silent more than 4 hours (same backstop); the 24h hard TTL delete
-- below is unchanged.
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
      and not exists (
        select 1
        from voice_reservations r
        where r.call_control_id = s.call_control_id
          and r.single_leg_transfer_at is not null
          and r.single_leg_transfer_ended_at is null
          and greatest(r.single_leg_transfer_at, s.last_seen_at)
            >= now() - interval '4 hours'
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
  'Rows whose handoff session is not done, or whose single-leg transfer '
  'marker is live, are skipped until silent more than 4 hours, so a '
  'bridge that died at transfer cannot settle a still-live transferred '
  'call.';

grant execute on function voice_sweep_zombie_active_sessions(interval, interval) to service_role;
