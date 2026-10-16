-- A carrier-permanent rejection (Telnyx 10010, D50: a US/CA number with no
-- valid LRN) is a property of the phone, not of one dial attempt. Flag the
-- contact so later outbound steps skip it instead of ringing Telnyx again.
-- Null means the number has not been flagged. This is not do_not_contact:
-- the person did not ask us to stop, the number itself cannot be reached.
--
-- contacts already grants the Data API roles. Adding columns creates no
-- new table, view, or function.

alter table public.contacts
  add column if not exists phone_unreachable_at timestamptz,
  add column if not exists phone_unreachable_reason text;

comment on column public.contacts.phone_unreachable_at is
  'When a carrier permanently rejected this phone (Telnyx 10010). Later outbound dials skip it. Null means not flagged.';

comment on column public.contacts.phone_unreachable_reason is
  'Carrier code that flagged the phone, e.g. 10010. Null when phone_unreachable_at is null.';
