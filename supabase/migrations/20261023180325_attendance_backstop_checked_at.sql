-- When the attendance backstop last looked at a booking and left it unmarked.
--
-- No object is CREATED in this file (every statement is alter table or
-- create index), so there is nothing to grant: the Data API grants on
-- calendar_booking_dedupe already cover the new column.
--
-- A meeting the host never started stays attendance_status null on purpose.
-- Without this timestamp the same rows fill the batch on every run. The
-- sweep skips a row it checked in the last 30 minutes, then tries it again.

alter table public.calendar_booking_dedupe
  add column if not exists attendance_checked_at timestamptz;

comment on column public.calendar_booking_dedupe.attendance_checked_at is
  'When the attendance backstop last looked at this booking and left attendance_status null. Rows checked in the last 30 minutes are skipped so a meeting the host never started does not fill the batch.';

create index if not exists calendar_booking_dedupe_attendance_backstop_idx
  on public.calendar_booking_dedupe (attendance_checked_at, start_at desc)
  where attendance_status is null
    and zoom_meeting_id is not null
    and event_id is not null;
