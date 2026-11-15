-- Offered appointment slots for one customer conversation.
--
-- The booking tool was accepting any start the model named, including a
-- different slot than the one the texter confirmed (voice nightly
-- 43735803185 booked 13:00Z after the caller confirmed 10:00Z). SMS has
-- the same shape: find-slots and book are separate webhook calls, so the
-- offered set has to live somewhere the book call can read. Voice keeps
-- its own log on the call. This table is the copy for SMS (the texter's
-- number), website chat (the widget session id), and Messenger (the
-- conversation id). Central only: those writers run on the app, and the
-- row is operational state, not a residency-moved customer record.

create table public.booking_slot_choice (
  business_id uuid not null references public.businesses(id) on delete cascade,
  channel text not null,
  contact_key text not null,
  events jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (business_id, channel, contact_key),
  constraint booking_slot_choice_channel_chk check (channel in ('sms', 'webchat', 'messenger'))
);

comment on table public.booking_slot_choice is
  'Slots offered in one SMS, website chat, or Messenger thread, so a later booking can be checked against the time the customer confirmed.';

alter table public.booking_slot_choice enable row level security;

grant select, insert, update, delete on table public.booking_slot_choice to service_role;
