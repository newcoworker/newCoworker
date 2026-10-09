-- One in-flight assistant turn per dashboard chat thread.
--
-- Inline turns (central Gemini) never insert a dashboard_chat_jobs row, so
-- nothing stopped two POSTs on the same thread from both calling the model.
-- A timeout retry (Cloudflare 524 while the first function was still
-- running) then wrote a second reply that contradicted the first, including
-- one turn that edited a live AiFlow and a later turn that said nothing had
-- been applied.
--
-- Lease, not a permanent lock: claim inserts or takes over a row whose
-- locked_until has passed. The holder releases when the turn finishes
-- (inline: after the assistant message is stored; worker: the job-finish
-- trigger, when status becomes done or error). claim_chat_job extends the
-- same row on every claim, including a stale reclaim, so a job that is
-- still being worked keeps the thread. A holder that crashes frees the
-- thread when locked_until passes.
--
-- Release matches the token. A late release from a turn whose lease already
-- expired and was taken over does not clear the new holder's row.
--
-- Security posture: RLS on with NO policies (service-role only).

create table if not exists public.dashboard_chat_turn_leases (
  thread_id uuid primary key references public.dashboard_chat_threads(id) on delete cascade,
  token uuid not null,
  locked_until timestamptz not null,
  -- How many seconds claim_chat_job adds when it refreshes this hold.
  -- Stored on the row so the worker refresh uses the same window the
  -- route claimed with, not a second hardcoded copy.
  lease_seconds integer not null,
  created_at timestamptz not null default now()
);

comment on table public.dashboard_chat_turn_leases is
  'Exclusive in-flight assistant turn for one dashboard chat thread. Expired rows can be claimed again so a crashed turn cannot wedge the thread.';

alter table public.dashboard_chat_turn_leases enable row level security;

grant select, insert, update, delete on table public.dashboard_chat_turn_leases to service_role;

-- Returns the new token when this caller owns the lease, or null when a
-- live lease is already held. The ON CONFLICT WHERE is what makes takeover
-- of an expired lease atomic: a second caller whose UPDATE does not match
-- gets no row back.
create or replace function public.claim_dashboard_chat_turn(
  p_thread_id uuid,
  p_lease_seconds integer default 360
)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_token uuid := gen_random_uuid();
  v_got uuid;
begin
  if p_lease_seconds is null or p_lease_seconds < 1 or p_lease_seconds > 3600 then
    raise exception 'claim_dashboard_chat_turn: p_lease_seconds must be between 1 and 3600';
  end if;

  with attempted as (
    insert into public.dashboard_chat_turn_leases as l (
      thread_id, token, locked_until, lease_seconds
    )
    values (
      p_thread_id,
      v_token,
      pg_catalog.now() + make_interval(secs => p_lease_seconds),
      p_lease_seconds
    )
    on conflict (thread_id) do update
      set token = excluded.token,
          locked_until = excluded.locked_until,
          lease_seconds = excluded.lease_seconds,
          created_at = pg_catalog.now()
      where l.locked_until <= pg_catalog.now()
    returning token
  )
  select token into v_got from attempted;

  return v_got;
end;
$$;

-- Deletes only the row still holding this token. Returns false when the
-- lease already expired and another turn took it, or when it was already
-- released. Never clears a newer holder's lease.
create or replace function public.release_dashboard_chat_turn(
  p_thread_id uuid,
  p_token uuid
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_released boolean;
begin
  delete from public.dashboard_chat_turn_leases
   where thread_id = p_thread_id
     and token = p_token
  returning true into v_released;
  return coalesce(v_released, false);
end;
$$;

revoke all on function public.claim_dashboard_chat_turn(uuid, integer) from public, anon, authenticated;
revoke all on function public.release_dashboard_chat_turn(uuid, uuid) from public, anon, authenticated;
grant execute on function public.claim_dashboard_chat_turn(uuid, integer) to service_role;
grant execute on function public.release_dashboard_chat_turn(uuid, uuid) to service_role;

comment on function public.claim_dashboard_chat_turn(uuid, integer) is
  'Atomically claim the in-flight assistant turn for one dashboard chat thread. Returns the lease token, or null when a live lease is already held. Expired leases can be taken over.';

comment on function public.release_dashboard_chat_turn(uuid, uuid) is
  'Release a dashboard chat turn lease only when the token still matches. A stale release is a no-op.';

alter table public.dashboard_chat_jobs
  add column if not exists turn_lease_token uuid;

comment on column public.dashboard_chat_jobs.turn_lease_token is
  'Token of the thread turn lease this job is holding. The finish trigger releases that lease when status becomes done or error. Null on jobs that did not take a lease.';

-- Trigger body. The grants check skips functions that return trigger.
create or replace function public.release_dashboard_chat_turn_on_job_finish()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if new.turn_lease_token is not null
     and new.status in ('done', 'error')
     and old.status is distinct from new.status then
    perform public.release_dashboard_chat_turn(new.thread_id, new.turn_lease_token);
  end if;
  return new;
end;
$$;

drop trigger if exists dashboard_chat_jobs_release_turn_lease on public.dashboard_chat_jobs;
create trigger dashboard_chat_jobs_release_turn_lease
  after update of status on public.dashboard_chat_jobs
  for each row
  execute function public.release_dashboard_chat_turn_on_job_finish();

-- claim_chat_job returns setof dashboard_chat_jobs. Adding a column changes
-- that composite, and CREATE OR REPLACE cannot change a return type, so
-- drop and recreate. The body is the previous function plus a lease refresh.
drop function if exists public.claim_chat_job(text, uuid);

create function public.claim_chat_job(p_worker_id text, p_business_id uuid)
returns setof dashboard_chat_jobs
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
begin
  select id into v_id
  from dashboard_chat_jobs
  where status = 'queued' and business_id = p_business_id
  order by created_at
  for update skip locked
  limit 1;

  if v_id is null then
    return;
  end if;

  -- Keep the thread lease alive for another window while this job is
  -- actually being worked (first claim, retry, or stale reclaim). Token
  -- match: if the lease already expired and a newer turn took it, leave
  -- that newer hold alone.
  update public.dashboard_chat_turn_leases as l
     set locked_until = now() + make_interval(secs => l.lease_seconds)
    from public.dashboard_chat_jobs as j
   where j.id = v_id
     and j.turn_lease_token is not null
     and l.thread_id = j.thread_id
     and l.token = j.turn_lease_token;

  return query
  update dashboard_chat_jobs
  set status = 'processing',
      claimed_by = p_worker_id,
      claimed_at = now(),
      attempts = attempts + 1,
      started_at = coalesce(started_at, now())
  where id = v_id
  returning *;
end;
$$;

revoke all on function public.claim_chat_job(text, uuid) from public, anon, authenticated;
grant execute on function public.claim_chat_job(text, uuid) to service_role;

comment on function public.claim_chat_job(text, uuid) is
  'Atomic FOR UPDATE SKIP LOCKED claim of the next queued dashboard chat job for one tenant. Also refreshes that job''s thread turn lease when the job holds one.';
