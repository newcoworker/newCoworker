-- Exactly-once claim for the warm-call personal follow-up text.
--
-- A ring-out sends the short note from call.hangup, and Telnyx also
-- delivers call.ended for the same leg. A voicemail waits for the summary,
-- which can race the hangup. Two handlers must not text the lead twice.
--
-- Compare-and-set, same shape as voice_claim_ringout_owner_sms. The WHERE
-- clause is what makes the claim exclusive. A failed Telnyx send releases
-- the claim so the other event can try once. A successful send, a quiet-hours
-- queue, an opt-out, and a cap skip keep it.
--
-- created_by on scheduled_sms gains warm_call_followup so a note deferred
-- for quiet hours is not mistaken for a text the coworker queued.

alter table public.scheduled_sms drop constraint if exists scheduled_sms_created_by_chk;
alter table public.scheduled_sms
  add constraint scheduled_sms_created_by_chk
  check (created_by in ('owner', 'sms_coworker', 'warm_call_followup')) not valid;

comment on column public.scheduled_sms.created_by is
  'owner = queued from the dashboard composer; sms_coworker = queued by the texting coworker via schedule_text; warm_call_followup = a missed warm call deferred until quiet hours end. The agent only ever reads and cancels its own rows.';

create or replace function public.voice_claim_warm_lead_followup(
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
     set context = coalesce(context, '{}'::jsonb) || '{"warm_lead_followup_claimed": true}'::jsonb
   where call_control_id = p_call_control_id
     and coalesce(context->>'warm_lead_followup_claimed', '') <> 'true'
  returning true into v_claimed;
  return coalesce(v_claimed, false);
end;
$$;

create or replace function public.voice_release_warm_lead_followup(
  p_call_control_id text
)
returns void
language sql
security definer
set search_path = public
as $$
  update voice_handoff_sessions
     set context = coalesce(context, '{}'::jsonb) - 'warm_lead_followup_claimed'
   where call_control_id = p_call_control_id;
$$;

revoke all on function public.voice_claim_warm_lead_followup(text) from public, anon, authenticated;
revoke all on function public.voice_release_warm_lead_followup(text) from public, anon, authenticated;
grant execute on function public.voice_claim_warm_lead_followup(text) to service_role;
grant execute on function public.voice_release_warm_lead_followup(text) to service_role;
