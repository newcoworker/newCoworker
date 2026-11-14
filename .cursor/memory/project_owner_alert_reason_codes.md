---
name: owner-alert-reason-codes
description: "customer_called is a flow branch token. Owner alerts on every channel must quote the call summary or the caller's words, never the raw code."
metadata:
  node_type: memory
  type: project
  originSessionId: cursor-owner-alert-call-summary
---

Amy Laidlaw's team (Nov 8 and Nov 10 2026) got follow-up alerts for Carol Courtney and Sylvia Garcia that ended `They said: "customer_called"`.

`pauseLeadAutomationOnCall` writes `CUSTOMER_CALLED_SENTINEL` (`customer_called`) into the parked `wait_for_reply` saveAs var, which on the Needs Follow Up cadence is `lead_reply`. The same call then defers that now-queued run by 2 hours. When it wakes, `notify_lead_owner` renders `They said: "{{vars.lead_reply}}"`. The classify step treats the sentinel as already decided, so it does not become `ready_to_talk`, and the else arm quotes the token. By then the voice pipeline has already stored the transcript and, a few minutes later, `voice_call_transcripts.summary`.

The fix is not a tenant template edit. `prepareOwnerAlertMessage` runs before `notify_owner` and `notify_lead_owner` send. It replaces `customer_called` with the newest inbound call's summary, or with the caller's own turns when the summary is not written yet. A silent redial inside 45 minutes does not hide an earlier call where they actually spoke. If the call is still open, or it ended within 15 minutes and the summary sweep has not finished and there are no caller turns, the step defers (`ai_flow_owner_alert_awaiting_call_summary`) and retries in 60 seconds. Otherwise the sentence is `They called. A summary of what they said is not available yet.`

`guardOwnerFacingAlertText` is the last mile for every other reason code too (`no_reply`, `not_placed`, `no_answer`, `not_a_number`). It runs inside `decorateOwnerAlertText`, both urgent-alert dispatchers (Next `dispatch.ts` and the notifications edge function, which is what SMS, email, push, and dashboard share), `getNotifications` plus the dashboard detail fields, and `composeIntakeLeadSms`. The voice bridge copy is lockstep. The transcript read stays central: the bridge writes it there, the lookback is 6 hours, and the purge keep floor is 72 hours.

No voice-bridge redeploy is required for the Amy alerts. Those are flow `notify_lead_owner` texts, and the edge function ships with the main deploy. The intake SMS guard in the bridge is live only after `tsx debug/redeploy-voice-bridge.ts --all`.
