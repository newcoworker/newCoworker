---
name: natural-language-sms-stop
description: A sentence like "Stop texting me." must store the opt-out and do-not-contact flag before any reply, then send only the plain confirmation
metadata:
  node_type: memory
  type: project
  originSessionId: audit-stack-e-susan-optout
  modified: 2026-11-14T18:50:00.000Z
---

Gina Consul (BA Fitness, contact `df78fbb2-76ab-467d-b632-7a6ea35d5ba2`,
phone `+17193387243` stored as an alias on `customer_e164`
`email:gconsul@icloud.com`) texted "Stop texting me." on 2026-11-12.
Job `0afd4fc3-6576-4490-a87a-ce7dc1e0c914` reached Rowboat. The reply was
"Please stop messaging me. I have removed you from our list and you will
not receive any further messages." `do_not_contact` stayed false and
`sms_opt_outs` has no row. Susan Nelson (Nov 4) was the same class with
different wording.

The long-term fix is not a prompt. `matchesExplicitStopRequest` runs
before the classifier and before any coworker reply, in both
`telnyx-sms-inbound` and `sms-inbound-worker`. Both the carrier opt-out
(`sms_set_opt_out`) and `applyDoNotContact` (alias lookup included) land
before the send. The only customer text is
`SMS_NATURAL_STOP_REPLY`: "Understood, you won't hear from us again."
Bare keyword STOP still uses `SMS_STOP_REPLY` (the carrier line that
mentions transactional messages). A failed write retries with no reply,
then the neutral acknowledgment, which claims no removal.

Later automated sends stop because the opt-out gate and
`isContactDoNotContact` both see the writes. Do not backfill Gina or
Susan from a session: the Susan oneshot is manual and dry-run by default.
