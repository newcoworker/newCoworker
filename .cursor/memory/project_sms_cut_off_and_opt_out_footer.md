---
name: sms-cut-off-and-opt-out-footer
description: HQ warm-call follow-ups were cut off because Gemini thinking ate a 400 token cap, then the STOP line was glued on; the footer is once per thread
metadata:
  type: project
---

## project-sms-cut-off-and-opt-out-footer

On 2026-11-08 and 2026-11-11 the HQ Meta lead flow texted two people a
broken second SMS:

- Camalott Clark: "Hi Camalott, I tried reaching you earlier, but my call went Reply STOP to opt out."
- Tom Granata: "Hi Tom, I am Brian from the team. I am Reply STOP to opt out."

Both were warm-call voicemail rewrites (`surface=warm_call_lead_followup`,
model `gemini-3.5-flash-lite`), not cadence templates and not an empty
variable. Each call billed 396 output tokens against `maxOutputTokens: 400`
with `thinkingLevel: "low"`. On Gemini 3, thinking tokens count against that
cap, so the visible sentence was cut off (`finishReason` was not even read).
`acceptWarmCallLeadFollowUp` accepted the fragment, and `prepareSmsBody`
with `requireStop` glued "Reply STOP to opt out." onto it. The opening text
in the same thread already had the footer.

The call summaries were complete. Camalott's was a no-conversation voicemail
("went to a voicemail system... no business was discussed") that still
passed `warmCallSummaryHasSubstance`, so a rewrite ran. Tom's was a real
voicemail message. The cut-off is the token budget either way.

The fix lives in `sms_outbound_guard.ts`:

- The STOP / ALTO line is added on the first lead-facing outbound in a
  thread and stripped from later ones. AiFlow sends (including the cadence),
  assistant replies, warm-call follow-ups, and model-written scheduled texts
  share that rule. STOP / HELP / START catalog replies are not rewritten.
  A control token such as "Y" is left alone. If the history read fails, the
  authored body is left unchanged.
- A clearly unfinished body is not sent. The warm-call rewrite uses
  `thinkingLevel: "minimal"` and a 1024 token cap, retries once, then falls
  back to the generic "just tried you" note. Assistant replies clear the
  cache and regenerate, then ask the owner after the retry budget.

Cadence templates no longer embed the footer. Saved schedules that still
have it are stripped at send time when the thread already received one.
No production rows were rewritten.
