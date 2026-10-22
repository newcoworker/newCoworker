-- Per-business "Post to Instagram" switch, plus the platform master switch.
--
-- blog_settings.instagram_page_publish_enabled is the master switch for every
-- business. It defaults to true, so Instagram publishing stays as it is until
-- an admin turns the master switch off. businesses.instagram_publish_enabled
-- is the tenant's own switch on the Marketing page. Existing businesses get
-- true. Off leaves that business's Instagram social_posts scheduled. It does
-- not delete or rewrite them. The sweep still requires the master switch, a
-- tier that includes marketing automation, and instagram_content_publish.
-- Draft versus publish-immediately on a blog cross-post is unchanged.
--
-- No object is CREATED here (alter table only), so there is nothing to
-- grant: businesses and blog_settings already have their Data API grants.

alter table public.businesses
  add column if not exists instagram_publish_enabled boolean not null default true;

alter table public.blog_settings
  add column if not exists instagram_page_publish_enabled boolean not null default true;

comment on column public.businesses.instagram_publish_enabled is
  'Owner switch on the Marketing page. Off: this business''s Instagram social_posts stay scheduled and a blog cross-post does not queue one for it. On: they publish only when blog_settings.instagram_page_publish_enabled is also on and the Page token grants instagram_content_publish.';

comment on column public.blog_settings.instagram_page_publish_enabled is
  'Master switch for every business. Default on. Off: no business publishes Instagram rows and a blog publish does not queue one. On: each business still decides with businesses.instagram_publish_enabled. The sweep sends a due Instagram row only when that business setting is on and the Page token grants instagram_content_publish.';
