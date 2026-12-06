---
name: project-knowledge-wins-over-escalation
description: "A tenant knowledge document or specific instruction wins over a generic or conflicting escalation line in memory. KYP reschedules are handled directly."
metadata:
  node_type: memory
  type: project
  originSessionId: kyp-reschedule-precedence
---

KYP Ads, Nov 2026 (Ferky, and the same shape as David Wand before): the
knowledge document says a reschedule or cancellation is handled directly
(cancel the existing booking, answer in that message, send the Calendly
link). `memory_md` still said to escalate reschedules and cancellations
to James. The model followed the memory line.

Precedence lives in `supabase/functions/_shared/knowledge_precedence.ts`
(`memoryForPrompt`, `directHandlingTurnLine`, `KNOWLEDGE_WINS_LINE`).
The voice bridge keeps a byte copy. Rowboat instructions are filtered on
the next vault sync. The SMS preamble carries `directHandlingTurnLine`
on every customer turn, so the rule applies before that sync. When the
booking has a Calendly `reschedule_url`, Booking status names it and the
reply uses that URL. Otherwise the reply uses the scheduling link the
knowledge document names. Disputes, pricing questions, and an upset or
confused client still escalate.

Do not edit the live KYP memory row to apply this. The owner rewrites
that line. A knowledge document that says never shorten a booking link
keeps `calendly.com` raw on that SMS reply.
