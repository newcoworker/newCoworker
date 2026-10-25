-- The owner's standing instruction for what every lead alert should include.
--
-- Memory never reaches an AiFlow template. An owner who texts "always say
-- buyer or seller and include the full address" needs a row alert sending
-- can read, written before the model is allowed to confirm it.
--
-- Central on purpose. This is not one of the residency-moved tables: the
-- platform route and the ai-flow worker are the readers, and a box copy
-- would only lag the insert. The row is the owner's own instruction, the
-- same class as owner_sms_deferred_asks, and it cascades with the business.

create table public.owner_standing_preferences (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses (id) on delete cascade,
  kind text not null default 'alert_fields',
  instruction text not null,
  fields text[] not null default '{}',
  source text not null,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint owner_standing_preferences_kind_chk check (kind = 'alert_fields'),
  constraint owner_standing_preferences_source_chk check (source in ('sms', 'chat', 'deferred_ask')),
  constraint owner_standing_preferences_instruction_chk check (char_length(instruction) between 1 and 2000)
);

create unique index owner_standing_preferences_active_alert_idx
  on public.owner_standing_preferences (business_id)
  where active and kind = 'alert_fields';

alter table public.owner_standing_preferences enable row level security;

grant select, insert, update, delete on table public.owner_standing_preferences to service_role;

comment on table public.owner_standing_preferences is
  'Owner standing instructions for lead alerts (which fields every alert should include). Alert sending reads the active alert_fields row. One active row per business. The owner''s own words, not an end-customer record.';
