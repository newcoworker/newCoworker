---
name: project-zoom-attendance-backstop
description: "Zoom attendance tags only when a past meeting exists. A meeting the host never started stays unmarked."
metadata:
  node_type: memory
  type: project
  originSessionId: bc-748af429-7b8a-50d4-8d0d-b43311166d5c
---

`meeting.ended` does not fire when the host never starts the meeting. The
webhook in PR #2085 therefore cannot mark those bookings, and in production
the event had not been arriving at all.

The cron `booking-attendance-backstop` (every 10 minutes, 20 minute grace
after the scheduled end) is the backstop. It also does nothing when Zoom has
no past meeting, or the participant list is empty: no No-show tag, no Call
Done tag, no flow. That was an explicit scope change. Do not "fix" a missing
past record into a No-show.

Tag only when a past meeting exists and the participant list shows the guest
(Call Done, at least 3 minutes) or the meeting happened without the guest
(No-show). A note-taker does not count as the guest: "Fred's Notetaker" with
Fred absent is a No-show. Match the booking's email first, then the display
name. A bot never matches. Role words such as "ai" and "assistant" apply to display names only. A real address such as jane@acme.ai or assistant@firm.com is the person. An address counts as a bot only when it contains a product name such as Fireflies. A Zoom device label such as "Fred's iPhone" matches Fred. A phone-only booking with no email and no name
still treats any non-bot guest as the contact, because Zoom's participant
list has no phone number.

The first writer wins: the status update matches `attendance_status is null`,
and `addAttendanceTag` does not fire when the tag is already there. The due
scan is newest-first among rows that have not been checked in the last 30
minutes, and it skips meetings that cannot be due yet. A meeting the host
never started is left unmarked and remembered, so it does not fill the batch.

The scope warning is dashboard kind `zoom_attendance_scope`. It fires from the
webhook, from the cron's participant read, and from a token refresh or Zoom
connect when the token's scope string omits
`meeting:read:list_past_participants`. A scope error on Get past meeting
details is a different permission and must not raise that warning.

The past-meeting details call uses `meeting:read:past_meeting` (already on the
app). Do not add `meeting:read:list_past_instances`. Do not add
`meeting:read:past_participant` (not a real scope).
