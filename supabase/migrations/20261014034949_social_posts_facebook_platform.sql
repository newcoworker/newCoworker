-- Facebook Page photo posts share social_posts with Instagram.
--
-- platform distinguishes the two publishers. Existing rows are Instagram.
-- fb_post_id is the feed story id returned by POST /{page_id}/photos
-- (falls back to the photo id when Meta omits post_id).
-- blog_slug ties a row back to a platform blog post so the stagger script
-- can skip a slug+platform pair it already inserted. Owner-composed rows
-- leave it null.
--
-- facebook_page_publish_enabled is the operator gate. Off (the default):
-- the social sweep does not send Facebook rows, and a new blog publish
-- does not queue one. On: due Facebook rows publish when the stored Page
-- token grants pages_manage_posts. A missing permission fails that
-- Facebook row only.
--
-- Column-only change: social_posts and blog_settings already carry their
-- Data API grants.

alter table public.social_posts
  add column if not exists platform text not null default 'instagram',
  add column if not exists fb_post_id text,
  add column if not exists blog_slug text;

alter table public.social_posts
  drop constraint if exists social_posts_platform_check;

alter table public.social_posts
  add constraint social_posts_platform_check
  check (platform in ('instagram', 'facebook'));

comment on column public.social_posts.platform is
  'Which network this row publishes to. instagram uses the container then media_publish two-step. facebook uses POST /{page_id}/photos with the stored Page token.';

comment on column public.social_posts.fb_post_id is
  'Facebook feed post id (pageId_postId) from the Page photos edge. Null until a Facebook row is published. Instagram rows leave it null.';

comment on column public.social_posts.blog_slug is
  'Platform blog slug this row cross-posts, when it came from the blog. Null for owner-composed Marketing posts. Unique per business and platform so a stagger can be re-run.';

create unique index if not exists uq_social_posts_business_platform_blog_slug
  on public.social_posts (business_id, platform, blog_slug)
  where blog_slug is not null;

alter table public.blog_settings
  add column if not exists facebook_page_publish_enabled boolean not null default false;

comment on column public.blog_settings.facebook_page_publish_enabled is
  'Off: Facebook social_posts rows stay scheduled and a blog publish does not queue one. On: the social sweep publishes due Facebook Page photos when the Page token grants pages_manage_posts.';
