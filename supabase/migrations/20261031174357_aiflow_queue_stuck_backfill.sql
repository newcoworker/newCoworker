-- queue-health-backfill
--
-- Fill queued_since on rows that were already queued when the column
-- landed. This is its own transaction, after the ACCESS EXCLUSIVE column
-- add has committed, so that lock is not held while rows are rewritten.
--
-- Supabase CLI 2.78.1 wraps the whole file in one transaction, so a loop
-- of smaller updates would not release row locks until this file commits.
-- One UPDATE of status = 'queued' is the batch: terminal history is not
-- touched. lock_timeout is 5s per lock wait, so a row a worker is already
-- updating fails this deploy instead of stalling behind it. statement_timeout
-- bounds the statement.
--
-- updated_at is part of the stamp on purpose. A requeue touches the row,
-- so a run that was just sent back to queued gets a recent stamp instead
-- of created_at (the false alarm this change exists to stop). A queued run
-- that has been waiting with no later write keeps the older of created_at
-- and a past claim time. Including updated_at can make a long wait look
-- younger when some other writer touched the row. That delays an alert.
-- It does not recreate the created_at false alarm. A future
-- earliest_claim_at is not copied in: queued_since is a floor, and a
-- future floor would keep a released run looking unclaimable.
--
-- session_replication_role = replica skips user triggers for this
-- transaction without DISABLE TRIGGER. DISABLE TRIGGER takes SHARE ROW
-- EXCLUSIVE and would block every write to ai_flow_runs until commit,
-- up to the statement timeout. Replica mode does not take that lock.
-- The stamp trigger is off too, so this UPDATE writes queued_since
-- itself. Revision and updated_at triggers are off, so in-flight workers
-- keep the revision they are holding. SET LOCAL ends with the transaction.

set local lock_timeout = '5s';
set local statement_timeout = '120s';
set local session_replication_role = replica;

update public.ai_flow_runs
set queued_since = greatest(
  created_at,
  updated_at,
  case
    when earliest_claim_at is not null and earliest_claim_at <= pg_catalog.now()
      then earliest_claim_at
    else null
  end
)
where status = 'queued'
  and queued_since is null;

set local session_replication_role = origin;
