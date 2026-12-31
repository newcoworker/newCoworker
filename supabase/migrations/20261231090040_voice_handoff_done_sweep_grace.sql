-- False stuck-reservation warning on an outbound voicemail leg,
-- Dec 30, 2026. Media ended at 21:59:53Z, the hangup webhook marked
-- the handoff session done at 22:00:05.005Z, the maintenance sweep
-- settled the reservation in the same second, and Telnyx settlement
-- landed at 22:00:06Z. Billing was correct at one 60-second charge,
-- but the sweep reported the call as stuck and could finalize before
-- carrier duration or zone data arrives.
--
-- The ended-media arm already had a 2-minute grace from #2564, but
-- the first done-handoff arm settled immediately. This forward
-- migration replaces only voice_sweep_finished_reservations, keeping
-- its signature, jsonb return, security definer posture, search
-- path, and service_role grant. A done handoff now gets the same
-- 2-minute grace before every arm, measured from updated_at with
-- handoff created_at and then reservation created_at as fallbacks.
-- Live media, live handoffs, live single-leg transfers, the 4-hour
-- abandoned-transfer backstop, billing, webhooks, and alerts are
-- unchanged. After the grace, a genuinely stuck reservation settles
-- and is reported by exact call id exactly as before.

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
      and not exists (
        -- Done-handoff webhook grace: the hangup webhook marks the
        -- handoff done just before it writes Telnyx settlement. Give
        -- that webhook 2 minutes on every arm below, including
        -- ended-media and abandoned-transfer cases, so the sweep does
        -- not report a false stuck reservation or finalize before
        -- carrier duration and zone data arrive. Skipped rows are
        -- absent from ids and unsettled_ids and stay unsettled.
        select 1
        from voice_handoff_sessions done_recent
        where done_recent.call_control_id = r.call_control_id
          and done_recent.status = 'done'
          and coalesce(
            done_recent.updated_at,
            done_recent.created_at,
            r.created_at
          ) > now() - interval '2 minutes'
      )
      and (
        -- Handoff session finished at least 2 minutes ago: the call is
        -- over, including the warm-call voicemail case with no media row,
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
  'as an abandoned-transfer backstop. A done handoff also gets a '
  '2-minute grace from updated_at, falling back to handoff created_at '
  'and then reservation created_at, on every arm, so the sweep does not '
  'beat the hangup webhook settlement already in flight. The ended-media '
  'case also requires '
  'the end signal to be at least 2 minutes old, so the sweep does not '
  'beat a hangup webhook already in flight. Does not treat the billing '
  'grant as a TTL. '
  'Returns {settled, ids, unsettled, unsettled_ids}. unsettled_ids stayed active '
  'because finalize returned not ok or threw.';

grant execute on function voice_sweep_finished_reservations() to service_role;
