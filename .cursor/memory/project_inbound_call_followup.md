---
name: inbound-call-followup
description: "Call-end follow-up is a second door next to Voice Capture contact_created. HQ's business id is 8f3a5c21, not the uuid from the task text."
metadata:
  node_type: memory
  type: project
  originSessionId: bc-72588837-8ca0-5531-86ab-764a8a6174d3
---

Demo-caller follow-up used to fire only on `contact_created` when the capture tool tagged a brand-new contact "Voice Capture". Callers the AI never captured, and callers whose contact row already existed, never enrolled.

The other door is trigger channel `inbound_call_completed`. The voice bridge POSTs `/api/internal/inbound-call-completed` with the gateway token when a transcript is saved as completed. The handler re-reads the transcript and its turns from central, including for a `vps` tenant. The bridge wrote those rows centrally a moment earlier, and the journal has not replayed, so a box read comes back empty and the caller never enrolls. The row is seconds old, inside the purge keep floor. Eligibility, exclusions, and the 60 day window live in `src/lib/ai-flows/inbound-call-eligibility.ts` and `inbound-call-completed.ts`.

Dedupe is two layers. The run key is `inbound-call:{e164}:{transcriptId}` so the unique index fires once per call. The window is `reenrollAfterDays` (default 60). `options.allowReentry: false` is forever and ignores the window. Do not keep a newest-N slice of `ai_flow_runs`: a later run can push the blocking row off the page and the same caller gets a second text. Ask, per flow, whether a real run for that phone exists inside the window (no date floor when the window is forever). A recent run of a `contact_created` flow whose condition contains "Voice Capture" blocks the call-end door for the same phone inside that window, including when that flow is now disabled or deleted. The flow page has to select `enabled` and `deleted_at` and must not filter those rows out, or the blocker disappears while a turned-off call-end flow still looks eligible. Skip `trigger.test_mode` in process. A SQL `neq` on that key drops nulls, and every live run has a null. Page past test runs, and fail closed if they never end. Ensure the contact (which may fire contact_created) BEFORE the prior-run check.

`channel: "voice"` still compiles inline and writes no run. Do not use it for follow-up.

HQ in this database is `HQ_BUSINESS_ID` in `src/lib/vps/shared-hardware.ts` (`8f3a5c21-7e94-4b6a-9d02-c4e8b1f6a37d`). A task that names `484bb3de-4944-4667-9ee2-374000fa8207` does not match that row. The demo flow id `32ce9ef4-a6c5-46e5-9ad7-1d22d55a8a9f` does match. Do not re-run `setup-hq-dogfood-flows.ts`; it reverts booking copy. `switch-hq-demo-caller-followup.ts` is the surgical swap and takes `--phone` so the excluded number is not hardcoded.
