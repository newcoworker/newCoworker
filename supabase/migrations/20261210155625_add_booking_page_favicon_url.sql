-- Per-booking-page favicon. Null keeps the platform icons (the root
-- layout's /logo-32.png set). A set value becomes the page's own
-- <link rel="icon"> on /book/<slug> and /book/<slug>/<event>.
--
-- logo_url and the light/wide logo columns use a length check only.
-- https, and for a favicon the .png / .svg / .ico / .webp extension,
-- are enforced in the booking-page writer (validatePatch), the same
-- place the logo https rule lives. No URL-shape check is added here
-- so this column stays as additive as those logo columns.
-- grants: none (columns only): no new object is created here.

alter table public.booking_pages
  add column if not exists favicon_url text;

alter table public.booking_pages
  drop constraint if exists booking_pages_favicon_url_len_chk,
  add constraint booking_pages_favicon_url_len_chk
    check (favicon_url is null or char_length(favicon_url) between 1 and 500)
    not valid;
