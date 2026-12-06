-- Per-conversation brand separation (Brian's pick, Dec 5, PR 1 of 3).
--
-- A tenant with two brands in one brain (HQ + Fillrate; KYP Ads + VFM)
-- must give each conversation only its own brand's sections. The brand
-- config lives on the business row; the resolved brand is stored on the
-- conversation/thread row so later turns stay consistent.
--
-- brand_config JSON shape (set directly in the DB for now; no settings UI
-- in this PR):
--   {
--     "brands": [
--       {
--         "key": "fillrate",
--         "displayName": "Fillrate",
--         "tagMapping": { "fillrate-lead": "fillrate" },
--         "tagPrefixes": { "fillrate-": "fillrate" },
--         "pageIds": ["123456789"],
--         "numbers": ["+16025550142"],
--         "personaNames": ["Samantha"]
--       }
--     ]
--   }
-- All fields except key/displayName are optional. Parsed by
-- parseBrandConfig (src/lib/brand-config.ts); anything malformed parses
-- to null (fail-closed: no brand sections leak).
--
-- No new objects are created here (four additive columns on existing
-- tables), so no Data API grants are needed.
-- grants: none: additive columns only, no new tables/views/functions/sequences.

alter table public.businesses
  add column if not exists brand_config jsonb;

comment on column public.businesses.brand_config is
  'Per-business brand config for per-conversation brand separation (see src/lib/brand-config.ts). Null = single-brand tenant, no brand filtering beyond the fail-closed default.';

alter table public.sms_rowboat_threads
  add column if not exists brand text;

comment on column public.sms_rowboat_threads.brand is
  'Resolved brand key for this SMS thread (business_id, customer_e164). Null = primary brand only. Written by the SMS worker after resolving; read back on later turns so the attribution stays consistent.';

alter table public.messenger_conversations
  add column if not exists brand text;

comment on column public.messenger_conversations.brand is
  'Resolved brand key for this Messenger/Instagram/WhatsApp conversation. Null = primary brand only. Written by the Messenger engine after resolving; read back on later turns so the attribution stays consistent.';

alter table public.webchat_sessions
  add column if not exists brand text;

comment on column public.webchat_sessions.brand is
  'Resolved brand key for this webchat session. Null = primary brand only. Written by the webchat engine after resolving; read back on later turns so the attribution stays consistent.';
