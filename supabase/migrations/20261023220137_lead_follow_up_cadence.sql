-- Per-business lead follow-up schedule.
--
-- Null means the worker uses the built-in first week for that business.
-- A saved object is the schedule the follow_up_cadence step reads.
-- No new table, so no extra grants. business_configs is already granted.

alter table public.business_configs
  add column if not exists lead_follow_up_cadence jsonb;

comment on column public.business_configs.lead_follow_up_cadence is
  'Saved lead follow-up schedule (quiet hours, delays, and copy). Null uses the built-in first week.';
