-- Per-business sales mode.
--
-- Off for every business, including rows created after this migration
-- (the column default is false). HQ is the only existing
-- row turned on. The playbook column stays null: the app renders the
-- default (HQ's sales script, or a generic framework for everyone else)
-- until an owner saves an edit. No new table, so no extra grants.

alter table public.business_configs
  add column if not exists sales_mode_enabled boolean not null default false,
  add column if not exists sales_playbook text;

comment on column public.business_configs.sales_mode_enabled is
  'When true, inbound calls, outbound AI calls, and SMS prompts include this business sales playbook. Default false. HQ is set true below.';

comment on column public.business_configs.sales_playbook is
  'Owner-edited sales playbook. Null means use the generated default for this business.';

-- Existing rows already read as false from the column default. State the
-- backfill explicitly, then turn HQ on. The id is the live businesses row
-- whose id starts with 8f3a5c21 (the HQ row).
update public.business_configs
set sales_mode_enabled = false
where business_id <> '8f3a5c21-7e94-4b6a-9d02-c4e8b1f6a37d';

update public.business_configs
set sales_mode_enabled = true
where business_id = '8f3a5c21-7e94-4b6a-9d02-c4e8b1f6a37d';
