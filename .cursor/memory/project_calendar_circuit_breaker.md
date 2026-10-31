---
name: project_calendar_circuit_breaker
description: "Repeated calendar failures open one breaker per business. Bulk and drip runs wait together. Live runs do not."
metadata:
  node_type: memory
  type: project
  originSessionId: calendar-circuit-breaker
---

Three live failures of the same event calendar inside 30 minutes open `calendar_circuit_breakers`. A different calendar's failure does not add to that streak and does not wipe it while the window is open
for that business (`noteCalendarCircuitOutcome`, called from the snapshot
refresh that actually hit the provider, and only for an event or CalDAV
calendar, not the calendar list). A success on a different calendar does
not clear that streak. Opening writes one
`calendar_circuit_opened` system error. Further failures while it is open
do not write another.

Bulk and drip runs (`contact_created`, `tag_changed`, `birthday`,
`schedule`, or a `drip_slot_at` on the run) reschedule `earliest_claim_at`
to `open_until` plus a stable jitter. They do not each call the provider.
That rewrite keeps `drip_slot_at` and `follow_up_hold_until`
(`contextKeepingDripFields`). `buildContext` only stores vars and the
trigger, so dropping the marker made the next claim treat an SMS drip as
live. The hold key stays so the later claim time is not a drip anchor.
After `open_until`, `claim_calendar_circuit_probe` lets one run try. That
probe skips a fresh snapshot and reads the provider, so a cached failure
cannot leave the breaker half-open. A success closes an open breaker only for the calendar key that failed.
A different calendar does not end that window early. A half-open probe
closes on that same key. Another calendar in the same check does not
close it first, so a later failure still reopens the breaker. If the
probe finishes with a readable check and the row is still half-open, the
failing calendar was not read and the finish closes it. An unreadable
refresh does not close it, because that read never reached the provider. The run that already owns the probe
is told to probe again, so a retry still refreshes. A probe does not join
an in-flight cache read, and it still reads calendars after a
scheduling-platform booking so the half-open claim gets an outcome. The unread hold
keeps `drip_slot_at` the same way the backoff does. While the breaker is
still closed, a success only clears the key that was failing. A failure
during the probe opens it again.

Lead, referral, and inbound runs are not given that backoff. They keep the
existing precheck and its handoff. Slot confirmation stays a live provider
read. See [[project_calendar_event_snapshot]].

A worker-side precheck timeout (the 8s abort) never reached this recorder,
because the Node route was still running and often finished as a success.
`recordWorkerPrecheckTimeout` counts that abort. The key is
`precheck:worker-timeout` when nothing else is already failing, and the
key already on the row when one is. Three timeouts inside the window open
the breaker. A later success on a different calendar does not clear them.
The half-open probe still closes when the live read is readable, because
that probe does not read the timeout key.
