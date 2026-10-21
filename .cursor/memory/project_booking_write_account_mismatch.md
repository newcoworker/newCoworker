# Booking write account can differ from the busy-read account

The booking page can read busy time from the owner's Google account and write the event onto a shared calendar that lives on a different connected account. `calendar_write_extras` empty does not mean the owner already has the event. The copy onto the busy-read account is separate. `calendar_owner_write_suppressed` turns that copy off.

`ensureSharedCalendar` reuses `metadata.shared_calendar_id` from another live connection of the same provider that is active and does not need reauth. An inactive row, a needs-reauth row, or the other provider does not block creating a calendar on the live host. A booking whose shared host is the other provider writes the booking account's primary calendar instead of sending the wrong API through that token.

`calendar_booking_dedupe.written_calendars` records each calendar the event was written to. `shared_calendar_event_id` stays the non-Google mirror only. A Google booking has `event_id` set and `shared_calendar_event_id` null.

Reschedule and cancel still do not move the owner copy or the extra copies. The ids are stored so a later change can.

Busy reads use the shared calendar's own token, including when that calendar is on the other provider. A stored id on an inactive row, a needs-reauth row, or the other provider still blocks open times. It is not a token the live host can write, so no second calendar is created beside it. The owner-copy checkbox is not stored in `calendar_write_extras`. A copy is skipped when that connection already received the booking. A write choice whose provider does not match the booking connection is ignored, so the stored shared calendar is still used.
