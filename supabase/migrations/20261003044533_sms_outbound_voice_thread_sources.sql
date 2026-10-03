-- Let voice-originated texts use their own sms_outbound_log sources so the
-- dashboard thread can show them (the reader merges this table) and the
-- digest can tell an owner/team page from a text the caller received.
--
-- 'voice_bridge': operational sends from the voice bridge and the inbound
-- voice webhook (call-finished summary, live-transfer pickup, "couldn't
-- take the call"). These page a person on the account, same class as
-- owner_alert, so the digest's customer-facing count excludes them.
-- 'missed_call_autotext': the busy-line / missed-call text to the caller.
-- That one is customer-facing and stays in the customer count.
--
-- grants: none (sms_outbound_log): pre-existing table, unchanged access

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
    'voice_bridge',
    'missed_call_autotext'
  ));

comment on column public.sms_outbound_log.source is
  'Where the send came from: ai_flow (send_sms step), agent_offer (route_to_team offer), owner_notify (approval/notify_owner/claim notice), owner_manual (owner-typed reply/compose from the dashboard SMS thread), owner_scheduled (scheduled template send), api (public API send), voice_follow_up (send_follow_up_sms during a voice call), mcp (Claude connector send_sms), mcp_chatgpt (ChatGPT app send_sms), dashboard_chat (dashboard coworker send_sms tool), owner_alert (urgent owner alert from the notifications pipeline), voice_bridge (call-finished summary, live-transfer pickup, or could-not-take-the-call text), or missed_call_autotext (busy-line / missed-call text to the caller).';
