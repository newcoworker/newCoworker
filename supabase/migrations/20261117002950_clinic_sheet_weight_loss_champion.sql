-- Weight Loss Champion joins the clinic sheet reader the same way Eros
-- Vitality did: one business_locations row carrying the clinic's wall
-- clock (America/Denver), and one clinic_sheet_targets row pointing at
-- it. The tab is "New Patients"; identity is the spreadsheet id plus the
-- gid, so renaming the tab does not break the read. No 10-Day rule.
--
-- Same guards as 20261115223732_clinic_sheet_targets.sql: the location
-- insert runs only when the BA Fitness business row exists, so a fresh
-- local stack (which seeds only Mock Realty) applies this cleanly, and
-- both inserts are on-conflict-do-nothing, so re-running the migration
-- is a no-op. The first poll baselines the tab: every patient already
-- on it is marked seen and not called, and only later rows reach the
-- clinic-sheet flow.

insert into public.business_locations (business_id, name, timezone)
select 'd2d421a8-47ef-4a1d-b8af-7e86a02a95f1', seed.name, seed.timezone
from (
  values
    ('Weight Loss Champion', 'America/Denver')
) as seed (name, timezone)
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
    ('Weight Loss Champion', '1OFB7SzjHBk7mxbLjsvGg151kQWiDG5JRfJwLv5VU2AE', 38901107, false)
) as t (clinic_name, spreadsheet_id, sheet_gid, require_10_day)
  on lower(l.name) = lower(t.clinic_name)
where l.business_id = 'd2d421a8-47ef-4a1d-b8af-7e86a02a95f1'
on conflict (spreadsheet_id, sheet_gid) do nothing;
