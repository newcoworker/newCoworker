---
name: warm-call lead follow-up
description: the personal text after a missed warm call is not a booking link; voicemail waits for the summary rewrite, ring-out is a short generic, and lead_no_answer still continues the flow
metadata:
  type: project
---

## project_warm_call_lead_followup

The booking link already goes out when the lead comes in. The text after a
warm call the lead did not answer must not carry another one.

- Ring-out (lead did not answer, not a machine): `sendWarmCallLeadFollowUp`
  sends a short first-person note immediately from `telnyx-voice-call-end`.
  No summary, no URL. "Hi Doug, Brian from North here, just tried you. Call
  or text me back anytime."
- Voicemail (machine, owner spoke): do not send at hangup. Stamp
  `warm_lead_followup=pending_summary` on the owner session (AMD stamp as
  soon as the lead leg is a machine, and again at hangup). `deliverWarmCallSummary`
  rewrites that same owner summary into a first-person SMS (me/I, never
  "him", no invented facts, no URL). Empty or "reached voicemail, nothing
  discussed" falls back to the generic note.
- Owner first name is the roster member whose phone matches the dialed
  E.164, else `owner_name` through the org-suffix rules. "Harbor Realty Team"
  is not a person. A stored first name that is only the business's first
  word ("Harbor") is dropped. "Amy Laidlaw" equal to the business name stays
  a person.
- `warm_call_outcome_continue` is "yes" for `lead_no_answer`, so the flow's
  own booking text still goes out. `connected` stays "no". This personal
  note does not flip that flag. One booking link, from the flow.
- Send path is the normal outbound SMS path: opt-out, do-not-contact, quiet
  hours deferred as `scheduled_sms.created_by=warm_call_followup` (never
  dropped), STOP line, SMS cap, `sms_outbound_log.source=ai_flow`. URLs are
  stripped so shortening cannot leave a link in the body.
- Exactly once: `voice_claim_warm_lead_followup` on the owner leg.
  `call.hangup` and `call.ended` both reach the ring-out branch. A rejected
  send releases the claim. Opt-out, do-not-contact, and a cap skip keep it.

**How to apply:** do not put a booking URL back into `warmCallFollowUpBody`.
Do not make `lead_no_answer` set continue to "no". The stored
`follow_up_body` on in-flight sessions is ignored at send time.
