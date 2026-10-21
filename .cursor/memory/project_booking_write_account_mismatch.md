# Booking write account can differ from the busy-read account

The booking page can read busy time from the owner's Google account and write the event onto a shared calendar that lives on a different connected account. `calendar_write_extras` empty does not mean the owner already has the event. The copy onto the busy-read account is separate. `calendar_owner_write_suppressed` turns that copy off.

`ensureSharedCalendar` must reuse `metadata.shared_calendar_id` from any live connection before it POSTs a new calendar. A second same-named calendar in the owner's account is an orphan, not the book of record.

`calendar_booking_dedupe.written_calendars` records each calendar the event was written to. `shared_calendar_event_id` stays the non-Google mirror only. A Google booking has `event_id` set and `shared_calendar_event_id` null.

Reschedule and cancel still do not move the owner copy or the extra copies. The ids are stored so a later change can.
