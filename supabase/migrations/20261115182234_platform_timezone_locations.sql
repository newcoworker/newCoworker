-- Platform timezone model, schema only.
--
-- businesses.timezone stays the business default. Three more places can
-- name an IANA zone. Every new column is nullable, and this file writes
-- no rows, so applying it does not change who gets a text or a call.
--
--   contacts.timezone + contacts.timezone_source
--     The clock a customer or patient is on, and why that zone was stored.
--     timezone_source is provenance (owner, contact_said, address,
--     area_code, location, import). It is not the runtime resolution order.
--   business_locations
--     A clinic, office, or shop. timezone is that place's wall clock.
--     hours is optional jsonb in the same shape as a roster weekly_schedule
--     ({"mon":[["09:00","17:00"]]}), or null when the hours are unknown.
--   ai_flow_team_members.timezone
--     That person's clock for their own schedule, offer windows, and staff
--     alerts. It never decides when a customer or patient is contacted.
--
-- Readers land in later changes. Recipient clocks resolve contact, then
-- location, then business. Staff clocks resolve team member, then location,
-- then business. Area-code inference is not this migration.

alter table public.contacts
  add column if not exists timezone text,
  add column if not exists timezone_source text;

alter table public.contacts
  drop constraint if exists contacts_timezone_len_chk;

alter table public.contacts
  add constraint contacts_timezone_len_chk
    check (timezone is null or char_length(timezone) between 1 and 60);

alter table public.contacts
  drop constraint if exists contacts_timezone_source_check;

alter table public.contacts
  add constraint contacts_timezone_source_check
    check (
      timezone_source is null
      or timezone_source in (
        'owner',
        'contact_said',
        'address',
        'area_code',
        'location',
        'import'
      )
    );

comment on column public.contacts.timezone is
  'IANA zone for this person, when known. Null means a later resolver falls through to a location, then the business.';

comment on column public.contacts.timezone_source is
  'Why contacts.timezone was stored: owner, contact_said, address, area_code, location, or import. Null when the zone is unset or the provenance is unknown.';

create table if not exists public.business_locations (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses (id) on delete cascade,
  name text not null,
  timezone text,
  address text,
  hours jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint business_locations_name_len_chk
    check (char_length(name) between 1 and 120),
  constraint business_locations_timezone_len_chk
    check (timezone is null or char_length(timezone) between 1 and 60),
  constraint business_locations_hours_obj_chk
    check (hours is null or jsonb_typeof(hours) = 'object')
);

create unique index if not exists business_locations_business_name_idx
  on public.business_locations (business_id, lower(name));

create index if not exists business_locations_business_idx
  on public.business_locations (business_id);

alter table public.business_locations enable row level security;

-- RLS on, no policies. Service role only, same posture as booking_pages
-- and owner_standing_preferences. A route checks the owner, then uses the
-- service role. A user JWT sees no rows.
grant select, insert, update, delete on table public.business_locations to service_role;

comment on table public.business_locations is
  'A place a business operates (clinic, office, shop). timezone is that place''s IANA zone. hours is optional local open hours.';

comment on column public.business_locations.timezone is
  'IANA zone for this place. Null falls through to the business zone.';

comment on column public.business_locations.hours is
  'Optional local hours. Object shape matches a roster weekly_schedule, for example {"mon":[["09:00","17:00"]]}. Null means unknown.';

alter table public.ai_flow_team_members
  add column if not exists timezone text;

alter table public.ai_flow_team_members
  drop constraint if exists ai_flow_team_members_timezone_len_chk;

alter table public.ai_flow_team_members
  add constraint ai_flow_team_members_timezone_len_chk
    check (timezone is null or char_length(timezone) between 1 and 60);

comment on column public.ai_flow_team_members.timezone is
  'IANA zone for this teammate''s own schedule, offer window, and staff alerts. Null falls through to a location, then the business. Never used to decide when a customer or patient is contacted.';
