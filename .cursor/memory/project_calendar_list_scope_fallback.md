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
10-digit national form. Name matches contiguous whole words in the title or
an attendee display name, so "Ann" does not match "Annual". A possessive
at the end of a word is removed first, so "Ann's consult" matches Ann.
An apostrophe inside a name stays glued (O'Brien, O'Sullivan). Accents fold
away (José matches Jose). Other scripts stay, so 李伟 still matches. A
customer name with a one-letter word, a Latin name under 3 letters, or
only a common word (`the`, `and`) is refused (`name_too_short`) and is
not searched. A short
name passed next to an email or phone is dropped. The owner channel still
searches short names. Results stay capped at 25. Scheduling platforms stay
email-only. The 30-day duplicate guard stays email-only. The outreach guard
uses Book up to (`readBookingSearchHorizonDays`), not the 30-day window, and
the same whole-word name match.
