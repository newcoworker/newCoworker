-- Per-booking-page branding, part 2: colors, sender identity, custom copy,
-- and light/dark logo variants.
--
-- booking_pages gains:
--   brand_primary_color / brand_text_color / brand_background_color:
--     #RRGGBB hex colors the public page renders with (null = today's
--     palette). The background's luminance picks the light or dark logo.
--   sender_display_name / reply_to_email: the name shown on confirmation
--     and reminder mail, and where replies go. The sending mailbox stays
--     the tenant's connected mailbox; only the display name and Reply-To
--     change.
--   confirmation_text / reminder_text: optional owner-written copy with
--     {date} {time} {timezone} {relativeTime} {meetingLink}
--     {rescheduleLink} placeholders. Blank reads as the hardcoded copy.
--   logo_url_light / logo_url_wide / logo_url_wide_light: the square logo
--     for a light background and the wide logo for dark and light
--     backgrounds. logo_url stays the square logo for a dark background.
--     Readers cascade to logo_url, so pages that only ever set one logo
--     keep working.
-- grants: none (columns only): no new object is created here.

alter table public.booking_pages
  add column if not exists brand_primary_color text,
  add column if not exists brand_text_color text,
  add column if not exists brand_background_color text,
  add column if not exists sender_display_name text,
  add column if not exists reply_to_email text,
  add column if not exists confirmation_text text,
  add column if not exists reminder_text text,
  add column if not exists logo_url_light text,
  add column if not exists logo_url_wide text,
  add column if not exists logo_url_wide_light text;

alter table public.booking_pages
  drop constraint if exists booking_pages_brand_primary_color_hex_chk,
  add constraint booking_pages_brand_primary_color_hex_chk
    check (brand_primary_color is null or brand_primary_color ~ '^#[0-9A-Fa-f]{6}$')
    not valid,
  drop constraint if exists booking_pages_brand_text_color_hex_chk,
  add constraint booking_pages_brand_text_color_hex_chk
    check (brand_text_color is null or brand_text_color ~ '^#[0-9A-Fa-f]{6}$')
    not valid,
  drop constraint if exists booking_pages_brand_background_color_hex_chk,
  add constraint booking_pages_brand_background_color_hex_chk
    check (brand_background_color is null or brand_background_color ~ '^#[0-9A-Fa-f]{6}$')
    not valid;

alter table public.booking_pages
  drop constraint if exists booking_pages_sender_display_name_len_chk,
  add constraint booking_pages_sender_display_name_len_chk
    check (sender_display_name is null or char_length(sender_display_name) between 1 and 120)
    not valid,
  drop constraint if exists booking_pages_reply_to_email_len_chk,
  add constraint booking_pages_reply_to_email_len_chk
    check (reply_to_email is null or char_length(reply_to_email) between 1 and 254)
    not valid,
  drop constraint if exists booking_pages_confirmation_text_len_chk,
  add constraint booking_pages_confirmation_text_len_chk
    check (confirmation_text is null or char_length(confirmation_text) between 1 and 2000)
    not valid,
  drop constraint if exists booking_pages_reminder_text_len_chk,
  add constraint booking_pages_reminder_text_len_chk
    check (reminder_text is null or char_length(reminder_text) between 1 and 2000)
    not valid;

alter table public.booking_pages
  drop constraint if exists booking_pages_logo_url_light_len_chk,
  add constraint booking_pages_logo_url_light_len_chk
    check (logo_url_light is null or char_length(logo_url_light) between 1 and 500)
    not valid,
  drop constraint if exists booking_pages_logo_url_wide_len_chk,
  add constraint booking_pages_logo_url_wide_len_chk
    check (logo_url_wide is null or char_length(logo_url_wide) between 1 and 500)
    not valid,
  drop constraint if exists booking_pages_logo_url_wide_light_len_chk,
  add constraint booking_pages_logo_url_wide_light_len_chk
    check (logo_url_wide_light is null or char_length(logo_url_wide_light) between 1 and 500)
    not valid;
