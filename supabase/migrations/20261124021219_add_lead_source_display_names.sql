-- Per-business lead-source display names (tenant A: ReferralExchange shows
-- as "Realestateagents.com"). Stored as a JSON map of internal vendor name
-- to public display name on business_configs; a business with no value keeps
-- the built-in spelling. Read at run start and seeded into the run vars, so
-- owner summaries, emails, briefings, scripts, speech, and texts to the lead
-- all show the tenant's spelling. Schema only: no rows are written.
--
-- Column only, on an existing table: no new object, so no Data API grant
-- is needed (see .cursor/rules/migration-grants.mdc).
alter table public.business_configs
  add column if not exists lead_source_display_names jsonb;

comment on column public.business_configs.lead_source_display_names is
  'Map of internal lead-source vendor name to the public display name shown or spoken for this business (e.g. {"ReferralExchange": "Realestateagents.com"}). Null or empty keeps the built-in spelling.';
