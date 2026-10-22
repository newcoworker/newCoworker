-- Add the global Facebook publishing kill switch that the social-post-sweep
-- already reads. PR #2023 added the publishing logic and the sweep gate but
-- never created the column, so `facebook_page_publish_enabled` was always
-- undefined (falsy) and Facebook posts sat in `scheduled` forever.
--
-- Default true: Facebook publishing is on unless explicitly disabled.

alter table public.blog_settings
  add column facebook_page_publish_enabled boolean not null default true;

comment on column public.blog_settings.facebook_page_publish_enabled is
  'Global kill switch for Facebook Page publishing in the social-post-sweep. Off = Facebook rows stay scheduled; Instagram unaffected.';
