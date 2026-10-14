-- Which calendars the coworker reads, and which extra calendars also
-- receive new bookings.
--
-- Read: every connected calendar is included until the owner excludes it.
-- `calendar_read_exclusions` stores those exclusions (`workspace:<uuid>`,
-- `caldav:<uuid>`, or a scheduling-platform ref). Empty means read all.
--
-- Write: new bookings still land on the precedence winner (Vagaro, then
-- Acuity, Cal.com, Google/Outlook, CalDAV, Calendly). `calendar_write_extras`
-- lists additional calendars that also receive a copy. Empty means write
-- only to that one calendar.
--
-- `calendar_access_migrated` is false until the app folds a non-empty
-- legacy `busy_source_refs` include-list into exclusions. An empty legacy
-- list migrates to "read all" (no exclusions): that is the new default,
-- including for tenants who never opened this setting.
--
-- No new table, so no new Data API grant. booking_pages is already granted.

alter table public.booking_pages
  add column if not exists calendar_read_exclusions jsonb not null default '[]'::jsonb;

alter table public.booking_pages
  add column if not exists calendar_write_extras jsonb not null default '[]'::jsonb;

alter table public.booking_pages
  add column if not exists calendar_access_migrated boolean not null default false;

alter table public.booking_pages
  drop constraint if exists booking_pages_calendar_read_exclusions_array;

alter table public.booking_pages
  add constraint booking_pages_calendar_read_exclusions_array
  check (jsonb_typeof(calendar_read_exclusions) = 'array');

alter table public.booking_pages
  drop constraint if exists booking_pages_calendar_write_extras_array;

alter table public.booking_pages
  add constraint booking_pages_calendar_write_extras_array
  check (jsonb_typeof(calendar_write_extras) = 'array');
