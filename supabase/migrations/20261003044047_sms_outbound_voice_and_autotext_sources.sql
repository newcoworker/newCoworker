-- Voice-bridge operational texts and the missed-call auto-text were sent
-- through Telnyx and metered, but never written to sms_outbound_log, so the
-- dashboard Texts thread (which merges that table) never showed them.
-- Widen the source check so those sends can be logged as the exact body
-- that went out. In-call send_follow_up_sms stays voice_follow_up.

alter table public.sms_outbound_log
  drop constraint if exists sms_outbound_log_source_check;

alter table public.sms_outbound_log
  add constraint sms_outbound_log_source_check
  check (source in (
    'ai_flow',
    'agent_offer',
    'owner_notify',
    'owner_manual',
    'owner_scheduled',
    'api',
    'voice_follow_up',
    'mcp',
    'mcp_chatgpt',
    'dashboard_chat',
    'owner_alert',
    'voice_owner_summary',
    'voice_transfer_alert',
    'voice_missed_live',
    'missed_call_autotext'
  ));

comment on column public.sms_outbound_log.source is
  'Where the send came from: ai_flow (send_sms step), agent_offer (route_to_team offer), owner_notify (approval/notify_owner/claim notice), owner_manual (owner-typed reply/compose from the dashboard SMS thread), owner_scheduled (scheduled template send), api (public API send), voice_follow_up (send_follow_up_sms during a voice call), mcp (Claude connector send_sms), mcp_chatgpt (ChatGPT app send_sms), dashboard_chat (dashboard coworker send_sms tool), owner_alert (urgent owner alert from the notifications pipeline), voice_owner_summary (finished-call owner text from the voice bridge), voice_transfer_alert (live-transfer pickup pre-alert), voice_missed_live (the bridge could not take a live call), or missed_call_autotext (busy-line or unanswered-forward follow-up to the caller).';
