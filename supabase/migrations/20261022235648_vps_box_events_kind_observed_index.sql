-- The vps-box-history sweep lists recent hostinger_actions rows with
-- WHERE kind = $1 ORDER BY observed_at DESC LIMIT n.
-- (business_id, observed_at) does not serve a kind-only filter, so that
-- query seq-scans vps_box_events and hits statement_timeout.
--
-- CREATE INDEX CONCURRENTLY cannot run here. Supabase CLI 2.78.1 (the
-- version CI pins) applies each migration file inside a transaction, and
-- the database rejects CONCURRENTLY in that block. A regular build on this
-- table is the form that applies on db push and on supabase start.
-- This file does not delete or retain rows.

create index if not exists vps_box_events_kind_observed
  on public.vps_box_events (kind, observed_at desc);
