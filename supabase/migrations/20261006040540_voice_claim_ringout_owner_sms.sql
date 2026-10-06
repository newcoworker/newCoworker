-- Exactly-once claim for the ring-out owner SMS.
--
-- An outbound AI call that rings out never opens the media stream, so the
-- voice bridge's owner summary (sent when that stream closes) never runs.
-- telnyx-voice-call-end texts the summary recipient from the unanswered
-- hangup instead. Telnyx delivers call.hangup and call.ended for the same
-- leg, and redelivers either, so two handlers can both pass a check-then-send
-- and text the owner twice.
--
-- Compare-and-set, same shape as voice_claim_voicemail_speak: the WHERE
-- clause is what makes the claim exclusive. Returns true only for the caller
-- that flipped it. A failed Telnyx send releases the claim so the other
-- event (or a redelivery) can try once. A successful send keeps it.

create or replace function public.voice_claim_ringout_owner_sms(
  p_call_control_id text
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_claimed boolean;
begin
  update voice_handoff_sessions
     set context = coalesce(context, '{}'::jsonb) || '{"ringout_owner_sms_claimed": true}'::jsonb
   where call_control_id = p_call_control_id
     and coalesce(context->>'ringout_owner_sms_claimed', '') <> 'true'
  returning true into v_claimed;
  return coalesce(v_claimed, false);
end;
$$;

create or replace function public.voice_release_ringout_owner_sms(
  p_call_control_id text
)
returns void
language sql
security definer
set search_path = public
as $$
  update voice_handoff_sessions
     set context = coalesce(context, '{}'::jsonb) - 'ringout_owner_sms_claimed'
   where call_control_id = p_call_control_id;
$$;

revoke all on function public.voice_claim_ringout_owner_sms(text) from public, anon, authenticated;
revoke all on function public.voice_release_ringout_owner_sms(text) from public, anon, authenticated;
grant execute on function public.voice_claim_ringout_owner_sms(text) to service_role;
grant execute on function public.voice_release_ringout_owner_sms(text) to service_role;
