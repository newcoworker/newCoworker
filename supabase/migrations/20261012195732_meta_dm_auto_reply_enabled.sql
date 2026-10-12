-- Per-business switch for AI replies to Messenger and Instagram DMs.
--
-- Default ON so every existing tenant keeps today's behavior. The owner
-- turns it off from Dashboard -> Integrations -> Meta without disconnecting
-- the Page. Inbound DMs are still stored for the Messenger inbox. The reply
-- job is not enqueued, and a job already queued is failed before the engine
-- runs, so the over-cap "temporarily unavailable" line is not sent either.
--
-- This column does not gate lead ads, first-DM webhook flows, or comment
-- webhook flows. WhatsApp is a separate connection and ignores it.
--
-- No object is CREATED here (one new column on an existing table, plus one
-- data update), so there is nothing to grant: the Data API grants on
-- meta_connections already cover the new column.

alter table public.meta_connections
  add column if not exists dm_auto_reply_enabled boolean not null default true;

comment on column public.meta_connections.dm_auto_reply_enabled is
  'Owner switch for AI replies to Messenger and Instagram DMs. True (default) enqueues a reply job. False stores the inbound message and does not reply. Does not pause the Page connection, lead ads, or comment flows.';

-- BA Fitness LLC asked Quinn to stop auto-replying on Facebook and
-- Instagram while the Page stays connected. One row, this business only.
update public.meta_connections
  set dm_auto_reply_enabled = false
  where business_id = 'd2d421a8-47ef-4a1d-b8af-7e86a02a95f1';
