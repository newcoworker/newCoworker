---
name: public-lead-source-name
description: "Lead-facing speech says RealEstateAgents.com for ReferralExchange; owner surfaces keep the vendor name; rewrite at the output boundary"
metadata:
  type: project
---

## project_public_lead_source_name

`contacts.lead_source` and the flow var extracted from the contact-event
`source:` line are the internal vendor label. ReferralExchange leads inquired
on RealEstateAgents.com. A follow-up that says "your inquiry through
ReferralExchange" names a vendor the public has not heard of (Amy Laidlaw,
spoken on a live follow-up call).

The map lives in `supabase/functions/_shared/leads/public_lead_source.ts`.
`vps/voice-bridge/src/public-lead-source.ts` is a byte-identical copy because
the bridge cannot import the Deno module. `tests/public-lead-source.test.ts`
pins the bytes. Match is case-insensitive after a camelCase split:
"ReferralExchange", "Referral Exchange", "referral-exchange", and
"referralexchange" are one key. An unknown source falls back to the trimmed
raw name. There is no lead-source settings table. A per-business override is
the optional map argument; nothing loads one today.

Rewrite only at lead-facing output. Do not rewrite the stored
`context_note`, the contact-event `source:` line, or `{{vars.lead_site}}`.
Those feed owner SMS ("Lead source:" and "Call briefing:"), the dashboard,
and teammate copy. The model prompt rewrites the briefing and the opening
line to the public name and adds a never-say sentence. That sentence stays
outside the quoted opener, and it never goes into an SMS or email body.

Lead-facing surfaces that call `applyLeadFacingSourceNames`: intake opener
and system instruction (including the customer memory note and the recent
interactions timeline), customer receptionist flow-context block, the
mid-call coordinator cue (`midCallLeadBrief`), the SMS coworker customer
preamble and the fresh-thread flow-answer note, lead email subject and body
(only when `to` matches a key in `LEAD_EMAIL_KEYS`, including seller_email,
buyer_email, and invitee_email), public comment replies, document share
messages, and the voicemail script (TTS reads the stored script, so plan
time is the rewrite). SMS and WhatsApp stay raw in the planner. The worker
calls `textForLead` only after it knows the recipient is not a roster
teammate, and a group reply is always lead-facing because the lead is in
the thread. A second pass is a no-op.
Staff SMS and staff calls keep the internal name.

Teammate sends (`toAgentName`, a roster match, `toRef` to an employee) and
owner email stay on the raw internal name. Staff calls skip the flow-context
block. Group SMS is rewritten because the lead is in the thread.
