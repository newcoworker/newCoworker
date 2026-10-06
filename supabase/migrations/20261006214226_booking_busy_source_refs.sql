-- Connected accounts that block booking open times.
--
-- `busy_calendar_ids` on the booking connection stays the power-user list of
-- calendar ids that account can already see. This column is the dropdown:
-- other Integrations connections whose own token reads that account's main
-- calendar. Each entry is `workspace:<uuid>` or `caldav:<uuid>`. The booking
-- account itself is always read and is not stored here.
--
-- Existing rows start empty, so availability stays on the booking account
-- plus any pasted ids until an owner checks another account.

alter table public.booking_pages
  add column if not exists busy_source_refs jsonb not null default '[]'::jsonb;

alter table public.booking_pages
  drop constraint if exists booking_pages_busy_source_refs_array;

alter table public.booking_pages
  add constraint booking_pages_busy_source_refs_array
  check (jsonb_typeof(busy_source_refs) = 'array');
