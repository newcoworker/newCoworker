-- Marks the moment a public reply send was started.
--
-- A crash before this stamp can return the row to the owner queue.
-- A crash after it must not: Graph may already have accepted the reply,
-- so a later publish must not send a second one. No new table, so there
-- is nothing to grant.

alter table public.social_engagement_replies
  add column if not exists send_started_at timestamptz;

comment on column public.social_engagement_replies.send_started_at is
  'Set immediately before the Graph reply call. Null means the send never started, so a stale publishing row can return to the queue. Non-null with no graph_reply_id means the send outcome is unknown and must not be retried automatically.';
