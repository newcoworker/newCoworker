-- Multi-Meta-Page support, PR 6 of 6 (Post to picker).
--
-- A social post can now name the Meta connection (Facebook Page) it
-- publishes from. Null means "no pick": the sweep publishes through the
-- business's first live connection, as before. A pick that names a row
-- which is gone (deleted connection) also falls back to the first live
-- connection; a pick that names a paused row fails the post with
-- reconnect guidance instead of silently posting to another Page.
--
-- No new table, view, function, or sequence is created here, so no new
-- Data API grants are needed.
-- grants: none (social_posts_meta_connection_id): column add only, no new object.

alter table public.social_posts
  add column if not exists meta_connection_id uuid;

comment on column public.social_posts.meta_connection_id is
  'Meta connection (Facebook Page) this post publishes from, chosen by the owner in the Post to picker. Null means no pick: the sweep uses the business''s first live connection.';
