-- Per-business SMS short-link off switch, plus a never-shorten domain list.
--
-- shortenSmsBodyUrls rewrites long URLs in outbound texts to
-- newcoworker.com/s/<code> redirects. Some tenants forbid those links
-- outright (KYP: no newcoworker.com/s/ links in its texts), and others
-- only want certain domains left alone (a booking domain a carrier or a
-- client already trusts). Both controls live on businesses so every
-- sender (ai-flow-worker, sms-inbound-worker, warm_call_lead_sms, the
-- voice-tools SMS route) reads the same row through
-- resolveSmsShorteningSettings.
--
-- Defaults preserve current behavior: shortening on, empty exclusion
-- list. Off sends every URL untouched; an excluded domain sends its URLs
-- untouched while everything else still shortens. No object is CREATED
-- here (alter table only), so there is nothing to grant: businesses
-- already has its Data API grants.

alter table public.businesses
  add column if not exists sms_shortening_enabled boolean not null default true;

alter table public.businesses
  add column if not exists sms_never_shorten_domains text[] not null default '{}';

comment on column public.businesses.sms_shortening_enabled is
  'Owner switch in Settings, Channels. Off: outbound SMS bodies keep their original URLs, no newcoworker.com/s/ short links are minted for this business. On: URLs shorten as before, except domains in sms_never_shorten_domains.';

comment on column public.businesses.sms_never_shorten_domains is
  'Owner list in Settings, Channels. Domains whose URLs are never shortened for this business, even when sms_shortening_enabled is on. An entry matches the domain itself, its www variant, and any subdomain, so example.com also covers www.example.com and book.example.com. Stored lowercase without a www prefix or scheme; app-side normalization enforces that shape.';
