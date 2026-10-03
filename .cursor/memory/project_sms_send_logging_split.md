---
name: sms-send-logging-split
description: Worker-generated SMS replies are NOT in sms_outbound_log; they live in sms_inbound_jobs.assistant_reply_text
metadata: 
  node_type: memory
  type: project
  originSessionId: b59ec4b9-01b8-4bc1-8f5c-2729fd0f5600
  modified: 2026-10-03T04:40:00.000Z
---

The two outbound-SMS records are split by producer, and querying only one
makes half the traffic invisible:

- `sms_outbound_log`: flow sends, composer sends, owner alerts
  (`source='owner_alert'`), MCP sends, voice-bridge operational texts
  (`voice_owner_summary`, `voice_transfer_alert`, `voice_missed_live`), and
  the busy-line missed-call autotext (`missed_call_autotext`). NOT the
  coworker's generated replies.
- `sms_inbound_jobs.assistant_reply_text` (+ `telnyx_outbound_message_id`):
  the generated reply to each inbound job. `loadLatestAssistantMessage` in
  sms-inbound-worker reads BOTH for exactly this reason.

The bridge texts and the autotext used to leave Telnyx with a meter row and
no `sms_outbound_log` body, so the dashboard Texts thread (which merges that
table) never showed them. `deliverBridgeOperationalSms` writes the exact
body after a successful send. The autotext inserts the same way after Telnyx
accepts. In-call `send_follow_up_sms` stays `voice_follow_up`. A new source
must land in the central CHECK, both `vps/data-api/schema.sql` CHECK sites,
`OutboundLogSource`, and `SMS_SOURCE_LABEL`, or the residency journal wedges
on the box CHECK.

**Why:** During the 2026-08-07 HomeLight bot-vs-bot loop on Amy's account,
`sms_outbound_log` showed only the 17 owner alerts; the 16 robot replies
that DROVE the loop were only visible in the jobs table, which briefly made
it look like we were not texting the bot at all.

**How to apply:** Auditing "what did we send this number" needs both
queries. The reply-flood circuit breaker (PR #1239) counts
`assistant_reply_text` rows for this reason. Related: [[feedback-research-before-asking]].
