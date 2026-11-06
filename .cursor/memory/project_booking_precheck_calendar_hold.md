---
name: project_booking_precheck_calendar_hold
description: "An unreadable calendar holds the outreach message for 30 minutes, then sends. A calendarList 403 is not unread."
metadata:
  node_type: memory
  type: project
  originSessionId: c4b4
  modified: 2026-10-19T17:10:00.000Z
---

The pre-send booking gate used to fail open. `bookingPrecheckForRun` ignored
`incomplete` from `searchWorkspaceCalendars`, and `readBookingPrecheck` in
`ai-flow-worker` treated a timeout, a throw, and any non-2xx as "not booked",
so the greeting went out when Google Calendar could not be read.

That is now a hold. Timeout, throw, HTTP 429, HTTP 5xx, an unreadable body,
or `calendarUnread` (search threw, or `incomplete` with no matching event)
parks the run on `earliest_claim_at` and retries. Backoff is 1, 2, 4, then 8
minutes, clamped to 30 minutes from the first unread answer. A later
successful read proceeds: skip when booked, send when not. At 30 minutes
still unread, send. The attempt the claim charged is given back, and the
freshness stamp is not written until the read actually finishes, or the
budget ends. Logs are `ai_flow_booking_precheck_calendar_hold` on
`system_logs` (warn while holding or sending unread, info when a retry
reads). No owner alert, banner, or reconnect prompt.

Missing platform config and any 4xx other than 429 still send immediately.
A booking found on a partial read is booked, not a hold. A scheduling
provider refusal still fails open when the workspace calendar search
completed.

Do not treat a Google `calendarList` 403 as unread. That scope miss searches
primary and must leave `incomplete` false, or every current Google tenant
holds outreach for 30 minutes. See [[project_calendar_list_scope_fallback]].

`incomplete` is broader than a failed read. `needsReauth`, a full page
(100 events), and a capped match list set it too. Only `unreadable` (the
read threw, returned null, or failed) sets `calendarUnread`. Holding the
other cases would pause every first message for 30 minutes on a busy
calendar or a disconnected account, and another try cannot succeed.

The provider read itself is cached per calendar in `calendar_event_snapshots`
(see [[project_calendar_event_snapshot]]). A fresh snapshot, including a
failed one, is shared by every run for that business. The hold still
parks the run. It does not start another provider read while the snapshot
is inside its TTL.

Account lists and event reads in one search share a cap of 4
(`CALENDAR_SEARCH_CONCURRENCY`). Each attempt has a 2.5s deadline
(`CALENDAR_PROVIDER_CALL_TIMEOUT_MS`) around the connection lookup and the
wait for a token. That deadline's AbortSignal is what cancels the provider
fetch. No second timer starts when the fetch begins. A token refresh is
not aborted: it finishes on its own cap, and a fetch is not started once
the deadline has fired. The slot is released when the deadline elapses. The platform logs
`booking precheck finished` with `latencyMs` and `providerCalls` (list
pages, event pages, and CalDAV reads, including timeouts). Info lines are
sampled. Unread and thrown checks always warn. The worker logs
`ai_flow_booking_precheck` with `latency_ms` on success and failure, and
a timeout is recorded by `record_calendar_circuit` (see
[[project_calendar_circuit_breaker]]). CalDAV still uses its own 20s
socket budget inside that deadline.

The worker-integration suite points `AIFLOW_PLATFORM_URL` at port 8978.
A refused connection is an unread calendar, so `fake-app-setup.ts` starts
the fake platform for every file and unscripted prechecks answer
`booked: false`. `startFakeApp` reuses that listener in-process. Closing
it twice is safe. Do not drop the setup file, or every send in a file that
does not start its own fake app stays `queued`.
