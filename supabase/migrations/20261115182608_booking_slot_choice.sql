-- Offered appointment slots for one SMS conversation.
--
-- The booking tool was accepting any start the model named, including a
-- different slot than the one the texter confirmed (voice nightly
-- 43735803185 booked 13:00Z after the caller confirmed 10:00Z). SMS has
-- the same shape: find-slots and book are separate webhook calls, so the
-- offered set has to live somewhere the book call can read. Voice keeps
-- its own log on the call. This table is the SMS copy, keyed by the
-- texter's number. Central only: the Rowboat webhook runs on the app, and
-- the row is operational state, not a residency-moved customer record.

create table public.booking_slot_choice (
  business_id uuid not null references public.businesses(id) on delete cascade,
  channel text not null,
  contact_key text not null,
  events jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (business_id, channel, contact_key),
  constraint booking_slot_choice_channel_chk check (channel in ('sms'))
);

comment on table public.booking_slot_choice is
  'Slots calendar_find_slots returned in one SMS thread, so calendar_book_appointment can refuse a start the texter did not confirm.';

alter table public.booking_slot_choice enable row level security;

grant select, insert, update, delete on table public.booking_slot_choice to service_role;
