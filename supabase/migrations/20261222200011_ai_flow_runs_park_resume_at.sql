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
-- (a new earliest_claim_at) moves it.

alter table public.ai_flow_runs
  add column if not exists park_resume_at timestamptz;

comment on column public.ai_flow_runs.park_resume_at is
  'Last scheduled resume set by a park (copied from earliest_claim_at by trigger); survives the claim that clears earliest_claim_at.';

-- Runs already parked when this lands keep their boundary.
update public.ai_flow_runs
set park_resume_at = earliest_claim_at
where park_resume_at is null
  and earliest_claim_at is not null;

create or replace function public.tg_ai_flow_runs_park_resume_at()
returns trigger
language plpgsql
as $$
begin
  if new.earliest_claim_at is not null
     and (tg_op = 'INSERT' or new.earliest_claim_at is distinct from old.earliest_claim_at) then
    new.park_resume_at := new.earliest_claim_at;
  end if;
  return new;
end;
$$;

-- grants: none (tg_ai_flow_runs_park_resume_at): trigger function, runs as owner, never a PostgREST RPC

drop trigger if exists ai_flow_runs_park_resume_at on public.ai_flow_runs;
create trigger ai_flow_runs_park_resume_at
  before insert or update on public.ai_flow_runs
  for each row execute function public.tg_ai_flow_runs_park_resume_at();
