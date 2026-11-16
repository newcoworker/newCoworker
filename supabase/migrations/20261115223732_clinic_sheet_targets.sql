-- Clinic sheet targets move out of code into a table that points at
-- business_locations, so each sheet carries the wall clock of the place
-- it belongs to. The poller and the push webhook read this table. The
-- live BA Fitness flow still keys its s_clinic branch off clinic_name
-- until a follow-up wires it to the location row.
--
-- Seed rows keep the three sheets the code used to hardcode, on new
-- business_locations rows for BA Fitness. Dane is America/Los_Angeles;
-- New Jersey Weight Loss Company and Eros Vitality are America/New_York.
-- The business zone stays America/New_York (docs/tenants/ba-fitness.md).
-- Only the three sheets the code used to hardcode are seeded.

create table if not exists public.clinic_sheet_targets (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses (id) on delete cascade,
  location_id uuid not null references public.business_locations (id) on delete cascade,
  spreadsheet_id text not null,
  sheet_gid integer not null,
  clinic_name text not null,
  require_10_day boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint clinic_sheet_targets_spreadsheet_id_len_chk
    check (char_length(spreadsheet_id) between 1 and 200),
  constraint clinic_sheet_targets_clinic_name_len_chk
    check (char_length(clinic_name) between 1 and 120)
);

create unique index if not exists clinic_sheet_targets_spreadsheet_gid_idx
  on public.clinic_sheet_targets (spreadsheet_id, sheet_gid);

create index if not exists clinic_sheet_targets_business_idx
  on public.clinic_sheet_targets (business_id);

create index if not exists clinic_sheet_targets_location_idx
  on public.clinic_sheet_targets (location_id);

alter table public.clinic_sheet_targets enable row level security;

-- RLS on, no policies. Service role only, same posture as
-- business_locations and booking_pages.
grant select, insert, update, delete on table public.clinic_sheet_targets to service_role;

comment on table public.clinic_sheet_targets is
  'Google Sheets the clinic reader polls, one row per tab. location_id points at the business_locations row whose timezone is that clinic''s wall clock.';

comment on column public.clinic_sheet_targets.location_id is
  'business_locations row for this clinic. Its timezone is the clinic''s IANA zone; null there falls through to the business zone.';

comment on column public.clinic_sheet_targets.require_10_day is
  'When true, only send a row whose program column is exactly "10-Day".';

insert into public.business_locations (business_id, name, timezone)
select 'd2d421a8-47ef-4a1d-b8af-7e86a02a95f1', seed.name, seed.timezone
from (
  values
    ('New Jersey Weight Loss Company', 'America/New_York'),
    ('Eros Vitality', 'America/New_York'),
    ('Dane Functional Health', 'America/Los_Angeles')
) as seed (name, timezone)
-- The business row exists in production, but a fresh local stack seeds
-- only Mock Realty, so without this guard the insert would fail the
-- foreign key and break `supabase start`. The targets insert below is
-- safe the same way: it joins the locations seeded here, so it writes
-- nothing when they are absent.
where exists (
  select 1 from public.businesses
  where id = 'd2d421a8-47ef-4a1d-b8af-7e86a02a95f1'
)
on conflict (business_id, lower(name)) do nothing;

insert into public.clinic_sheet_targets
  (business_id, location_id, spreadsheet_id, sheet_gid, clinic_name, require_10_day)
select
  l.business_id,
  l.id,
  t.spreadsheet_id,
  t.sheet_gid,
  t.clinic_name,
  t.require_10_day
from public.business_locations l
join (
  values
    ('New Jersey Weight Loss Company', '1Tkrjlaw9ja-q8d9POQjft1gqVDMsjj-b6IQqnqLJnSI', 660314714, false),
    ('Eros Vitality', '1_9n-2eJeK6wLQ_KNa4k427SxJUaZhsbkY5cjTPPime8', 38901107, false),
    ('Dane Functional Health', '1vq2cHQnbVWmS1vyuTi6SJRBctBbyFEO1BzXLZm1QyAA', 38901107, true)
) as t (clinic_name, spreadsheet_id, sheet_gid, require_10_day)
  on lower(l.name) = lower(t.clinic_name)
where l.business_id = 'd2d421a8-47ef-4a1d-b8af-7e86a02a95f1'
on conflict (spreadsheet_id, sheet_gid) do nothing;
