---
name: ringout-owner-sms
description: "An unanswered outbound AI call never opens the media stream, so the owner summary is sent from telnyx-voice-call-end, not the voice bridge. A claim RPC stops call.hangup and call.ended from texting twice."
metadata:
  node_type: memory
  type: project
  modified: 2026-10-06T04:10:00.000Z
---

The voice bridge texts the owner a call summary when the Gemini audio stream
closes (`sendIntakeLeadSms` in `vps/voice-bridge/src/index.ts`, source
`voice_owner_summary`). A follow-up call that rings the full 30s
(`timeoutSecs: 30` in `telnyx-voice-originate`) and is never answered never
opens that stream. The flow still resumes as `no_answer` and can text the
lead. The owner used to get nothing. Amy's Needs Follow Up flow did this
five times in the week of 2026-10-05 (Thuy Le, r3_call, 8:31 AM PT).

The text is sent from the unanswered branch of
`supabase/functions/telnyx-voice-call-end/index.ts` via
`sendRingoutOwnerSms`. It fires only when the leg was not answered, not a
machine or voicemail, and not transferred, and the session has
`ai_takeover.notify_e164`. That number is already resolved: place_ai_call's
notifyOwner, notifyE164, and notifyRef all become it before originate writes
the session. The body is one line, "AI follow-up call to Name (+1...): rang
out, no answer", plus `no_answer_summary_note` when the step set one ("and
sent text"). Same operational SMS path as the bridge summary: Telnyx,
`meter_sms_operational_send`, and `sms_outbound_log` source
`voice_owner_summary`.

call.hangup and call.ended both hit that branch. `voice_claim_ringout_owner_sms`
is the exactly-once guard (compare-and-set on the session context). A failed
send releases the claim so the other event can retry. A Telnyx
Idempotency-Key (`ringout-owner:<callControlId>`) covers a send Telnyx
accepted while our HTTP client still reported failure.

No voice-bridge redeploy. The edge function ships with the main deploy.
Do not widen this to inbound calls or to outbound legs with no recipient.
