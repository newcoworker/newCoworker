-- Booking attendance, filled from the Zoom meeting.ended webhook.
--
-- No object is CREATED in this file (every statement is alter table or
-- create index), so there is nothing to grant: the Data API grants on
-- calendar_booking_dedupe already cover the new columns.
--
-- attendance_status is null until a meeting ends or an owner sets it.
-- attendance_source records who wrote the value. A manual value is never
-- overwritten by a later webhook delivery. attendance_zoom_uuid is the
-- past-meeting instance already applied, so a Zoom retry of the same
-- meeting.ended does not add the contact tag a second time.

alter table public.calendar_booking_dedupe
  add column if not exists attendance_status text,
  add column if not exists attendance_source text,
  add column if not exists attendance_zoom_uuid text,
  add column if not exists attendance_updated_at timestamptz;

alter table public.calendar_booking_dedupe
  drop constraint if exists calendar_booking_dedupe_attendance_status_chk;

alter table public.calendar_booking_dedupe
  add constraint calendar_booking_dedupe_attendance_status_chk
  check (attendance_status is null or attendance_status in ('attended', 'no_show', 'unknown'));

alter table public.calendar_booking_dedupe
  drop constraint if exists calendar_booking_dedupe_attendance_source_chk;

alter table public.calendar_booking_dedupe
  add constraint calendar_booking_dedupe_attendance_source_chk
  check (attendance_source is null or attendance_source in ('zoom', 'manual'));

comment on column public.calendar_booking_dedupe.attendance_status is
  'Whether the booked guest attended the Zoom meeting: attended, no_show, or unknown. Null until a meeting.ended delivery or an owner sets it.';

comment on column public.calendar_booking_dedupe.attendance_source is
  'Who wrote attendance_status. manual is an owner override and is never replaced by a later Zoom delivery. zoom is the meeting.ended webhook.';

comment on column public.calendar_booking_dedupe.attendance_zoom_uuid is
  'Past-meeting instance UUID already applied for attendance. A redelivery of the same meeting.ended is a no-op for the status write.';

comment on column public.calendar_booking_dedupe.attendance_updated_at is
  'When attendance_status was last written.';

create index if not exists calendar_booking_dedupe_business_zoom_meeting_idx
  on public.calendar_booking_dedupe (business_id, zoom_meeting_id)
  where zoom_meeting_id is not null;
