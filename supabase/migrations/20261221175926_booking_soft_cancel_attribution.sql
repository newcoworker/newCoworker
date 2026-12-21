-- Soft-cancelled bookings + booking attribution on the dedupe ledger.
--
-- Until now a real cancellation DELETED the calendar_booking_dedupe row, so
-- booking analytics could never report cancellations, attendance against
-- everything that was booked, or which campaign a cancelled booking came
-- from. The row is the booking record: a real cancel now stamps
-- cancelled_at / cancelled_source and the row stays. Every live-booking
-- reader filters `cancelled_at is null`; analytics reads the whole ledger.
--
-- booking_ref carries the sanitized public-page attribution parameter
-- (`?ref=` or `?utm_campaign=`, lowercase [a-z0-9._-], max 64) and
-- booking_link_id the tracked SMS short link (`?l=<short_code>`) the
-- visitor arrived through, when it belongs to the same business. Both are
-- null for dashboard and assistant bookings, which have no public link.
--
-- grants: none (calendar_booking_dedupe): columns and indexes on an existing
-- table that already grants service_role; no new object is created here.

alter table public.calendar_booking_dedupe
  add column if not exists cancelled_at timestamptz,
  add column if not exists cancelled_source text,
  -- Who cancelled, when the surface knows a person (dashboard user email,
  -- team member). Null for self-serve and provider-observed cancels.
  add column if not exists cancelled_by text,
  add column if not exists booking_ref text,
  -- Soft reference on purpose, matching booking_page_id: a pruned sms_links
  -- row must never block a ledger write, and analytics groups by the id it
  -- stamped, joining back only while the link row still exists.
  add column if not exists booking_link_id uuid;

alter table public.calendar_booking_dedupe
  drop constraint if exists calendar_booking_dedupe_cancelled_source_chk,
  add constraint calendar_booking_dedupe_cancelled_source_chk
    check (
      cancelled_source is null
      or cancelled_source in (
        'manage_link',
        'assistant',
        'dashboard',
        'mcp',
        'acuity',
        'vagaro',
        'provider_missing',
        'other'
      )
    ) not valid,
  drop constraint if exists calendar_booking_dedupe_cancelled_pair_chk,
  add constraint calendar_booking_dedupe_cancelled_pair_chk
    check ((cancelled_at is null) = (cancelled_source is null)) not valid,
  drop constraint if exists calendar_booking_dedupe_booking_ref_chk,
  add constraint calendar_booking_dedupe_booking_ref_chk
    check (booking_ref is null or char_length(booking_ref) between 1 and 64)
    not valid;

comment on column public.calendar_booking_dedupe.cancelled_at is
  'When this booking was cancelled. Null means live. Cancelled rows stay for analytics; every live-booking reader filters cancelled_at is null.';

comment on column public.calendar_booking_dedupe.cancelled_source is
  'Which surface cancelled the booking: manage_link, assistant, dashboard, mcp, acuity, vagaro, provider_missing (the provider no longer had it), or other.';

comment on column public.calendar_booking_dedupe.booking_ref is
  'Sanitized public booking-page attribution (?ref= or ?utm_campaign=): lowercase [a-z0-9._-], max 64 chars. Null for dashboard and assistant bookings.';

comment on column public.calendar_booking_dedupe.booking_link_id is
  'Tracked SMS short link (sms_links.id) the visitor arrived through via ?l=<short_code>, validated to the same business at submit. Null otherwise.';

-- One LIVE claim per (business, attendee, start). The old unconditional
-- unique index made a cancelled row block rebooking the same slot forever;
-- the partial index keeps the race guard for live rows and lets a cancelled
-- booking and its replacement coexist.
drop index if exists public.uq_calendar_booking_dedupe_slot;
create unique index if not exists uq_calendar_booking_dedupe_slot
  on public.calendar_booking_dedupe (business_id, attendee_key, start_at)
  where cancelled_at is null;

-- Analytics slices: cancellations in a window, per-page bookings, and
-- per-ref bookings. Partial so the common null rows cost nothing.
create index if not exists idx_calendar_booking_dedupe_cancelled
  on public.calendar_booking_dedupe (business_id, cancelled_at)
  where cancelled_at is not null;

create index if not exists idx_calendar_booking_dedupe_page_start
  on public.calendar_booking_dedupe (business_id, booking_page_id, start_at)
  where booking_page_id is not null;

create index if not exists idx_calendar_booking_dedupe_ref_start
  on public.calendar_booking_dedupe (business_id, booking_ref, start_at)
  where booking_ref is not null;

create index if not exists idx_calendar_booking_dedupe_booking_link
  on public.calendar_booking_dedupe (business_id, booking_link_id)
  where booking_link_id is not null;

-- The reminder claim must never stamp (and therefore send for) a cancelled
-- booking. Same merge-safe claim as 20260821013000, plus the live filter.
create or replace function public.claim_booking_reminder(
  p_booking_id uuid,
  p_channel text
) returns boolean
language sql
as $$
  with claimed as (
    update public.calendar_booking_dedupe
       set reminders_sent =
             coalesce(reminders_sent, '{}'::jsonb)
             || jsonb_build_object(p_channel, to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))
     where id = p_booking_id
       and cancelled_at is null
       and (reminders_sent ->> p_channel) is null
    returning 1
  )
  select exists (select 1 from claimed);
$$;

grant execute on function public.claim_booking_reminder(uuid, text) to service_role;
