---
name: project_calendar_list_scope_fallback
description: "Google calendar.events cannot list calendars. A 403 on calendarList falls back to primary and must not mark the connection for reauth."
metadata:
  node_type: memory
  type: project
  originSessionId: 824b
  modified: 2026-10-14T19:40:00.000Z
---

`calendar_search_events` and the pre-outreach guard read every calendar in
each included Google or Outlook account, not only primary. Listing uses
`workspaceProxyStatusForBusiness` because a non-2xx must not throw.

Google's existing grant is `https://www.googleapis.com/auth/calendar.events`.
That scope can `events.list` on a known calendar id. It cannot call
`calendarList.list`, which needs `calendar`, `calendar.readonly`,
`calendar.calendarlist`, or `calendar.calendarlist.readonly`. A 403 on
`/calendar/v3/users/me/calendarList` is the normal case for connections made
before a broader scope exists.

On that 403: log it, search `/calendar/v3/calendars/primary/events`, and do
not set `needs_reauth`. Do not set `incomplete` for the scope miss alone, or
every current Google tenant looks unread and the coworker says it cannot see
the calendar. Other list failures (null, non-2xx, throw) still search primary
and set `incomplete`.

Outlook `GET /me/calendars` is covered by the usual `Calendars.ReadWrite`
grant, so listing normally works. Per-calendar events use
`/v1.0/me/calendars/{id}/calendarView`. The primary fallback stays
`/v1.0/me/calendarView`.

Read exclusions are account-level (`listEventReadConnections`). There is no
per-calendar exclusion. Hidden calendars are included. `freeBusyReader` and
deleted rows are skipped.

Customer channels accept email, phone, or name. Phone is `coerceDialableE164`,
then digits-only against title, description, and location, with the NANP
10-digit national form. Name is whitespace-folded against title and attendee
display names. Scheduling platforms stay email-only. The 30-day duplicate
guard stays email-only. The outreach guard uses Book up to
(`readBookingSearchHorizonDays`), not the 30-day window.
