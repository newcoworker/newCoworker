-- Durable scheduled-park boundary for ai_flow_runs.
--
-- earliest_claim_at holds a queued run's scheduled resume (sleep, quiet
-- hours, scheduled retry), but the claim that wakes the run clears it.
-- The suppressed-SMS backstop needs that resume time after the wake to
-- give the run its handling window without anchoring on claimed_at or
-- updated_at, which ordinary row writes and repeated re-claims keep
-- refreshing (a stuck run could postpone its timeout alert forever).
-- park_resume_at copies earliest_claim_at whenever a park sets it and
-- is never cleared by the claim or by later writes; only a new park
-- (a new earliest_claim_at) moves it. One exception: an early wake
-- (goal jump, teammate reopen) clears earliest_claim_at while the
-- scheduled resume is still in the future, so the trigger clamps
-- park_resume_at to the wake time on that park-to-clear transition;
-- otherwise the future boundary would delay the backstop timeout
-- long after the run actually resumed. The normal claim cannot trip
-- the clamp: claim_ai_flow_runs only leases runs whose
-- earliest_claim_at is null or already due, so at claim time the
-- boundary is never in the future.

alter table public.ai_flow_runs
  add column if not exists park_resume_at timestamptz;

comment on column public.ai_flow_runs.park_resume_at is
  'Last scheduled resume set by a park (copied from earliest_claim_at by trigger); survives the claim that clears earliest_claim_at.';

-- Runs already parked when this lands keep their boundary.
update public.ai_flow_runs
set park_resume_at = earliest_claim_at
where park_resume_at is null
  and earliest_claim_at is not null;

-- Runs that parked, woke, and cleared earliest_claim_at before this
-- migration have no recoverable boundary: the cleared resume survives
-- only in scattered deferral telemetry payloads, not in any column.
-- Rather than leave those in-flight runs to fall back to the suppress
-- decision plus the max wait (the false page this column exists to
-- prevent), stamp currently active runs once with the migration time.
-- This is a bounded, non-looping anchor: it grants at most one extra
-- max-wait window from deploy, ordinary writes and re-claims never
-- refresh it, and the next real park overwrites it via the trigger.
-- Terminal runs are untouched; they never extend the deadline.
update public.ai_flow_runs
set park_resume_at = now()
where park_resume_at is null
  and earliest_claim_at is null
  and status in (
    'queued', 'running', 'awaiting_approval', 'awaiting_agent',
    'awaiting_reply', 'awaiting_call'
  );

create or replace function public.tg_ai_flow_runs_park_resume_at()
returns trigger
language plpgsql
as $$
begin
  if new.earliest_claim_at is not null
     and (tg_op = 'INSERT' or new.earliest_claim_at is distinct from old.earliest_claim_at) then
    new.park_resume_at := new.earliest_claim_at;
  elsif tg_op = 'UPDATE'
     and old.earliest_claim_at is not null
     and new.earliest_claim_at is null
     and old.park_resume_at is not null
     and old.park_resume_at > now()
     and new.park_resume_at is not distinct from old.park_resume_at then
    -- Early wake: the run resumed before its scheduled park boundary,
    -- so the boundary is now, not the future resume it skipped. Fires
    -- once per park-to-clear transition; a normal claim never reaches
    -- here with a future boundary (see header), and ordinary writes
    -- or re-claims do not clear a set earliest_claim_at.
    new.park_resume_at := now();
  end if;
  return new;
end;
$$;

-- grants: none (tg_ai_flow_runs_park_resume_at): trigger function, runs as owner, never a PostgREST RPC

drop trigger if exists ai_flow_runs_park_resume_at on public.ai_flow_runs;
create trigger ai_flow_runs_park_resume_at
  before insert or update on public.ai_flow_runs
  for each row execute function public.tg_ai_flow_runs_park_resume_at();
