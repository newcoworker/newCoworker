---
name: sms-no-reply-empty-draw
description: A trailer-only SMS completion is success only when the inbound burst is an explicit short "do not reply" request
metadata:
  node_type: memory
  type: project
  originSessionId: sms-no-reply-empty-draw
  modified: 2026-12-04T12:00:00.000Z
---

Amy Laidlaw, 2026-12-04 00:20 UTC, job `77bef840-6f78-4dc9-aedc-14469e4b88f9`.
The lead's last text was "Please don't respond". The model returned only
the `[[reasoning]]` trailer. That empty strip used to throw
`rowboat_empty_assistant_after_reasoning_strip`, retry eight paid calls,
dead-letter at error (`sms_rowboat_dead_letter`), and call
`escalateToHuman` with "Reply to them yourself."

`customerAskedNoReply` (`supabase/functions/_shared/sms_no_reply.ts`) is a
short, exact, case- and punctuation-insensitive phrase set (English and
the Spanish equivalents). On a match, the worker completes the job
`done` with `last_error` `customer_asked_no_reply`, sends nothing, does
not retry, does not dead-letter, and does not call `escalateToHuman`.
It logs `sms_inbound_no_reply` at info. The model call still runs: a
non-empty reply to the same words still sends. The continuation that
call produced is written to `sms_rowboat_threads` before the job
closes. Do not short-circuit before the call, and do not weaken the
throw for any other inbound (PR #845).

An internal comma or period is not folded away. "no, response needed"
must not become the phrase "no response needed". Trailing punctuation
still matches.

This is not STOP. `matchesExplicitStopRequest` is unchanged, and the
phrase must not set `do_not_contact` or `sms_opt_outs`. "don't text me"
stays on the stop path.

On that thread the owner was already paged by earlier turns
(`sms_team_notify` at 00:12 and 00:13, Needs Human already set). The
dead-letter `escalateToHuman` was `already_open` and sent no new page.
Skip only that dead-letter page. Leave earlier team notifications alone.
