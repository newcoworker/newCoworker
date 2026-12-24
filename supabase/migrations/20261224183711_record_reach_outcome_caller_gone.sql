-- record_reach_outcome learns "caller_gone": the caller hung up mid-ring
-- and the voice bridge cancelled the teammate B leg. The bridge stamps
-- caller_gone BEFORE hanging the B leg up; without it, the cancelled leg's
-- hangup webhook stamped "no_answer" and a caller hangup read as a
-- teammate who rang out for the full window (Dec 18-23 2026 partner live
-- transfers: callers hung up 7-12s into silent rings).
--
-- Precedence mirrors reachOutcomeShouldApply() in
-- supabase/functions/_shared/voice_reach.ts. Keep the two in step:
--   1. nothing recorded yet            -> record
--   2. a NEWER attempt                 -> record (the ladder moved on)
--   3. an OLDER attempt                -> ignore
--   4. the SAME attempt: an "answered" is never downgraded (not by the
--      teammate's later hangup, not by a caller_gone stamp racing the
--      bridge); a "caller_gone" is never rewritten as "no_answer" by the
--      cancelled leg's hangup webhook; a "caller_gone" MAY overwrite a
--      "no_answer" that landed first, because the caller leaving is why
--      that leg ended.

create or replace function public.record_reach_outcome(
  p_a_leg text,
  p_attempt int,
  p_status text,
  p_b_leg text
)
returns boolean
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  v_rows int;
begin
  if p_status not in ('answered', 'no_answer', 'caller_gone') then
    raise exception 'record_reach_outcome: bad status %', p_status;
  end if;

  update public.voice_handoff_sessions
  set context = jsonb_set(
        coalesce(context, '{}'::jsonb),
        '{reach}',
        jsonb_build_object(
          'attempt', to_jsonb(p_attempt),
          'status', to_jsonb(p_status),
          'b_leg', to_jsonb(p_b_leg)
        ),
        true
      )
  where call_control_id = p_a_leg
    and (
      -- 1. nothing recorded yet
      context -> 'reach' is null
      -- 2. a newer attempt always wins
      or (context -> 'reach' ->> 'attempt')::int < p_attempt
      -- 4. same attempt, with the downgrade guards above
      or (
        (context -> 'reach' ->> 'attempt')::int = p_attempt
        and not (
          context -> 'reach' ->> 'status' = 'answered'
          and p_status <> 'answered'
        )
        and not (
          context -> 'reach' ->> 'status' = 'caller_gone'
          and p_status = 'no_answer'
        )
      )
      -- 3. an older attempt matches none of the above, so it is ignored
    );

  get diagnostics v_rows = row_count;
  return v_rows > 0;
end;
$$;

-- Called by telnyx-voice-call-end and the voice bridge with the
-- service-role key. Revoke the default PUBLIC grant and grant
-- service_role explicitly, per the Data API lockdown convention.
revoke execute on function public.record_reach_outcome(text, int, text, text)
  from public, anon, authenticated;
grant execute on function public.record_reach_outcome(text, int, text, text)
  to service_role;

comment on function public.record_reach_outcome is
  'Atomically record a reach-teammate B-leg outcome on the caller session, applying the same precedence as reachOutcomeShouldApply() so two concurrent webhooks cannot drop an "answered" and a cancelled leg cannot rewrite a caller hangup (caller_gone) as a teammate no_answer. Returns true when this call was the one that wrote.';
