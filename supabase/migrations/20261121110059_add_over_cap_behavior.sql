-- Per-tenant choice for what the AI does once the shared AI budget for the
-- period is used up (PR #2291 rework, Brian-approved via NCPO Nov 20 2026).
--
--   'local' (default): over-cap turns keep answering on the free local
--     model, limited to simple replies (complexity gate, no tool syntax or
--     code/JSON in output, no memory writes).
--   'pause': over cap the AI sends no AI-generated reply on any channel
--     (SMS, voice, webchat, Messenger, email); inbound is still logged and
--     the owner is still notified, STOP/HELP/START compliance still works.
--
-- Buying a Gemini credit pack raises the effective cap, which restores the
-- main model automatically in either mode. The owner can switch any time,
-- even before the cap is hit, from the dashboard card below Your Phone.
--
-- Column only, on an existing table: no new object, so no Data API grant
-- is needed (see .cursor/rules/migration-grants.mdc).
alter table public.businesses
  add column if not exists over_cap_behavior text not null default 'local';

alter table public.businesses
  add constraint businesses_over_cap_behavior_check
  check (over_cap_behavior in ('local', 'pause'));

comment on column public.businesses.over_cap_behavior is
  'What the AI does once the shared AI budget for the period is used up: local (free local model, simple replies only) or pause (no AI-generated reply on any channel). Default local.';
