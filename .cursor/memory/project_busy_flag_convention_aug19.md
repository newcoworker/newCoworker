---
name: busy-flag-convention-aug19
description: "Availability convention since PR #1541 - the Busy/Free flag decides, OOO always blocks, time-off mirror writes Busy"
metadata: 
  node_type: memory
  type: project
  originSessionId: 77b7c1bb-f9b7-4762-90c8-4bd932a115a2
  modified: 2026-08-20T04:31:44.539Z
---

Availability convention (founder decision, Aug 19 2026, PR #1541): **an event's Busy/Free flag decides whether it blocks booking availability, and a real out-of-office event always blocks.** Chosen OVER "every all-day event blocks": Google silently defaults all-day events to Free, so a plain all-day "OOO" banner does NOT block until marked Busy or recreated as a real Out-of-office event. Decorative Free reminders must never close a day.

Mechanics in `getWorkspaceBusyBlocks` (src/lib/calendar-tools/handlers.ts):
- Google freeBusy only reports opaque spans; `readGoogleOutOfOfficeBusy` supplements it with `events.list eventTypes=outOfOffice` (SERVER-side filter, or timed meetings starve the page budget: Bugbot round 1). Failure degrades to `complete: false`, never null.
- Microsoft: `showAs`/getSchedule `status` free+workingElsewhere are dropped; oof blocks.
- `zonedMidnightUtc` converts date-form events at business-local midnights.

The platform's own time-off mirror (`mirrorTimeOffEvent`, shared-calendar.ts) writes **Busy** (`transparency: "opaque"` / Graph `showAs: "oof"`) since #1541; it was transparent "display-only" before, which is why roster time off never blocked the booking page (the original bug report's banner was the product's own mirror). Mirrors predating the fix were re-marked by `scripts/oneshot/opaque-time-off-mirrors.ts` (applied Aug 19, 3 events, 2 tenants).

**Why:** availability disputes about all-day/OOO events should be answered from this convention, not re-litigated per surface.
**How to apply:** any new availability consumer or provider path must honor the flag + always-block-OOO pair; never special-case all-day events as busy. Note one member's time off now blocks the WHOLE page via shared-calendar freeBusy (consistent with bookings there); per-member refinement stays in [[route-to-team-rotation-vs-broadcast]]-style roster machinery.

## Second Google account for busy times (Oct 2026)

The happy path for a personal calendar on a different Google account is a second OAuth grant, not a share plus a pasted id. Dashboard, Bookings, "Calendars that block open times" starts `/api/integrations/google/busy-connect` with the same frozen `GOOGLE_WORKSPACE_SCOPES`. The callback stores a `workspace_oauth_connections` row with provider key `google-busy` (`src/lib/google/busy-source.ts`). `getWorkspaceBusyBlocks` reads that account's `primary` (freeBusy plus out-of-office) and unions it with the booking connection.

That row is not the booking writer and not a mailbox: it is absent from `GOOGLE_KEYS`, the calendar resolver, and the email keys. It does not consume a workspace-connection seat, so Starter (cap 1, already holding the booking account) can add one. Bookings still write to `metadata.shared_calendar_id` on the original booking connection.

Pasting ids into `metadata.busy_calendar_ids` remains, collapsed, for a calendar the booking account can already see. A notFound on a pasted id is still "not shared". A freeBusy failure on a busy-source primary is "could not read this account", and it marks the availability answer incomplete. Do not hardcode a personal email.

Additional Google calendars (2026-10-05, updated Oct 2026): `getWorkspaceBusyBlocks` queries `primary`, the shared write calendar, each busy-source account's `primary`, and `metadata.busy_calendar_ids` on the booking connection. Free/transparent events stay non-blocking because only the freeBusy `busy` array is consumed. An out-of-office read that fails on a pasted extra calendar does not mark the answer incomplete (free/busy-only shares cannot list events). A failure on primary, the shared write calendar, or a busy-source primary still does. Bookings still write to the shared calendar. There is no live calendar picker: `calendarList` is outside the frozen Google scopes. The happy path is the second OAuth grant above. Pasting an id stays for a calendar the booking account can already see, after that calendar is shared with the booking account. HQ follow-up is in `docs/tenants/new-coworker-hq.md`. Do not hardcode a personal address.
