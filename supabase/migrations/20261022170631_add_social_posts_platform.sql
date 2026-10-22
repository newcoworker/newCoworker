-- Add platform support to social_posts: the table was Instagram-only, this
-- lets the dashboard schedule Facebook Page photo posts through the same
-- lifecycle (draft → scheduled → publishing → published/failed).
--
-- No Data API grants needed: altering an existing service-role-only table
-- adds no new object.

alter table public.social_posts
  add column platform text not null default 'instagram'
    check (platform in ('instagram', 'facebook'));

-- The Facebook post id Meta returns on publish (POST /{page-id}/photos),
-- the permalink handle, mirroring ig_media_id for Instagram.
alter table public.social_posts
  add column fb_post_id text;

comment on column public.social_posts.platform is
  'Target platform for this post: instagram (Graph two-step) or facebook (direct Page photo post).';
comment on column public.social_posts.fb_post_id is
  'Facebook Page post id from POST /{page-id}/photos, set on publish.';
