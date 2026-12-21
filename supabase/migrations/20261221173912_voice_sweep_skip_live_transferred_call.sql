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
