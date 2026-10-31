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
-- The production migration role is not a superuser, so it cannot flip a
-- built-in parameter to skip triggers, and a table-level trigger lock
-- would block every write to ai_flow_runs until this file commits. The
-- revision and updated_at functions return immediately when the custom
-- setting app.skip_row_triggers is on. A custom setting needs no extra
-- privilege. SET LOCAL ends with the transaction. The stamp trigger stays
-- on. This UPDATE writes queued_since itself, and the stamp keeps that
-- value when it differs from the previous null. Revision stays put, so an
-- in-flight worker keeps the revision it is holding. updated_at stays put,
-- so the expression below still reads the pre-backfill touch time.

set local lock_timeout = '5s';
set local statement_timeout = '120s';

create or replace function public.bump_ai_flow_runs_revision()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  -- Unset is null, so a normal update still bumps. Only the backfill
  -- turns the setting on, and only for its own transaction.
  if pg_catalog.current_setting('app.skip_row_triggers', true) = 'on' then
    return new;
  end if;
  new.revision := old.revision + 1;
  return new;
end;
$$;

create or replace function public.tg_ai_flows_touch_updated_at()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  if pg_catalog.current_setting('app.skip_row_triggers', true) = 'on' then
    return new;
  end if;
  new.updated_at := pg_catalog.now();
  return new;
end;
$$;

alter function public.bump_ai_flow_runs_revision() set search_path = pg_catalog, public;
alter function public.tg_ai_flows_touch_updated_at() set search_path = pg_catalog, public;

set local app.skip_row_triggers = 'on';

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
