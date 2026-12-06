-- Per-booking-page branding: a second page (another brand at the same
-- business) shows its own brand name and logo instead of the tenant name
-- and New Coworker branding.
--
-- booking_pages gains a logo URL (public https URL the owner pastes in
-- settings; null = no logo) and a footer flag (hide the "Powered by New
-- Coworker" footer when the page has its own brand; false = today's
-- behavior for every existing page).
--
-- calendar_booking_dedupe gains the page the booking was made on, so
-- reminders (which read the ledger, not the page link) can use that
-- page's brand. Soft reference on purpose: no FK, so a deleted page never
-- blocks a ledger write; readers fall back to the primary page when the
-- row is null or the page is gone.
-- grants: none (columns only): no new object is created here.

alter table public.booking_pages
  add column if not exists logo_url text,
  add column if not exists hide_powered_by boolean not null default false;

alter table public.booking_pages
  drop constraint if exists booking_pages_logo_url_len_chk,
  add constraint booking_pages_logo_url_len_chk
    check (logo_url is null or char_length(logo_url) between 1 and 500)
    not valid;

alter table public.calendar_booking_dedupe
  add column if not exists booking_page_id uuid;
