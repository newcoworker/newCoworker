-- Per-business "Post to Facebook" switch.
--
-- blog_settings.facebook_page_publish_enabled stays the platform master
-- switch (default off). This column is the tenant's own switch on the
-- Marketing page. Existing businesses get true, so turning the master
-- switch on does not silently skip tenants who never saw the new control.
-- Off leaves that business's Facebook social_posts scheduled. It does not
-- delete or rewrite them. The sweep still requires the master switch, a
-- tier that includes marketing automation, and pages_manage_posts.
--
-- No object is CREATED here (alter table only), so there is nothing to
-- grant: businesses already has its Data API grants.

alter table public.businesses
  add column if not exists facebook_publish_enabled boolean not null default true;

comment on column public.businesses.facebook_publish_enabled is
  'Owner switch on the Marketing page. Off: this business''s Facebook social_posts stay scheduled and a blog cross-post does not queue one for it. On: they publish only when blog_settings.facebook_page_publish_enabled is also on and the Page token grants pages_manage_posts.';

comment on column public.blog_settings.facebook_page_publish_enabled is
  'Master switch for every business. Off: no business publishes Facebook rows and a blog publish does not queue one. On: each business still decides with businesses.facebook_publish_enabled. The sweep sends a due Facebook row only when that business setting is on and the Page token grants pages_manage_posts.';
