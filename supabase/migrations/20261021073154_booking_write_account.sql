-- Which account a booking is written to, and which calendars received the event.
--
-- Busy times can be read from the owner's account while the shared
-- shared calendar lives on a different connected account. An empty
-- calendar_write_extras list used to mean "do not copy the event", so the
-- owner never saw the booking. calendar_owner_write_suppressed turns that
-- default copy off. calendar_write_account_ref is an explicit choice of
-- which connected account receives the booking. Null keeps the stored
-- shared calendar, or the booking account when there is no shared calendar.
--
-- written_calendars on the dedupe row lists every calendar the event was
-- written to (the booking itself, the owner copy, extra copies, and a
-- mirror). shared_calendar_event_id stays the non-Google mirror handle.
--
-- No new table, so no new Data API grant. booking_pages and
-- calendar_booking_dedupe are already granted to service_role.

alter table public.booking_pages
  add column if not exists calendar_write_account_ref text;

alter table public.booking_pages
  drop constraint if exists booking_pages_calendar_write_account_ref_len;

alter table public.booking_pages
  add constraint booking_pages_calendar_write_account_ref_len
  check (
    calendar_write_account_ref is null
    or char_length(calendar_write_account_ref) <= 80
  );

alter table public.booking_pages
  add column if not exists calendar_owner_write_suppressed boolean not null default false;

alter table public.calendar_booking_dedupe
  add column if not exists written_calendars jsonb not null default '[]'::jsonb;

alter table public.calendar_booking_dedupe
  drop constraint if exists calendar_booking_dedupe_written_calendars_array;

alter table public.calendar_booking_dedupe
  add constraint calendar_booking_dedupe_written_calendars_array
  check (jsonb_typeof(written_calendars) = 'array');
