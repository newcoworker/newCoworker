---
name: project_calendar_event_snapshot
description: "AiFlow pre-send calendar reads share one snapshot per business and calendar. Slot confirmation stays live."
metadata:
  node_type: memory
  type: project
  originSessionId: calendar-snapshot-cache
---

On 2026-10-28 about 670 BA Fitness runs became due together. Each pre-send
check listed every calendar and read 14 days of events, uncached. The
lookups were identical. They timed out, and every run retried on its own.

`calendar_event_snapshots` stores one row per business and calendar key
(`list:`, `events:`, or `events:caldav:`). `claim_calendar_event_snapshot`
is the single-flight: one caller refreshes, the others read the row. The
TTL is `CALENDAR_SNAPSHOT_TTL_MS`, clamped to 2 through 5 minutes, default
3. A failed read is cached too, so the retry does not stampede. A success
is stale when its window does not cover the request.

A CalDAV snapshot keeps every hit for the attendee match. It does not
keep a 100-event prefix. Above 2000 hits, or when the read itself says
it overflowed, the row is a failed read so the pre-send check holds.

The snapshot is opt-in (`useSnapshot: true`). Only the AiFlow pre-send
check turns it on. The booking duplicate guard and `search_calendar_events`
leave it off and read the provider live. The snapshot is that calendar
only. A miss is not filled from another calendar. A save matches the
refresh token from the claim, so an expired owner cannot overwrite a
newer refresh.

Find-slots and book do not read this table. They ask the provider live,
on the booked person's calendar. A failed read there is
`calendar_lookup_failed`, not another account's slots.

The loader is `src/lib/calendar-tools/event-snapshot.ts`. The pre-send
callers pass `useSnapshot`. The worker still POSTs the Next precheck
routes. Edge and Node share the table. Do not replace it with an
in-process map.

A cold refresh still lists every calendar. Those live attempts run together
under a cap of 4. Each attempt has a 2.5s deadline around lookup, token
refresh, the HTTP call, and the body. The snapshot row is unchanged. See
[[project_booking_precheck_calendar_hold]].
