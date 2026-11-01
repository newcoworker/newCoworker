-- queue-health-validate
--
-- The check was added NOT VALID so the column migration did not scan
-- ai_flow_runs under ACCESS EXCLUSIVE. New writes are already checked.
-- VALIDATE takes SHARE UPDATE EXCLUSIVE and reads the table. It runs
-- after the backfill, in its own transaction, so a queued row without
-- a stamp is a failed deploy rather than a stuck exclusive lock.

set local lock_timeout = '5s';
set local statement_timeout = '180s';

alter table public.ai_flow_runs
  validate constraint ai_flow_runs_queued_since_when_queued;
