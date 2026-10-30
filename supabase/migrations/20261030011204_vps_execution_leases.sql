-- Scoped per-business execution leases (PR 5 rework, replacing draft
-- PR #2163). Restamped from 20261030000948, which never merged: the old
-- stamp sorted below the PR 3 and PR 4 replacement migrations, so the
-- Supabase Drift Check failed on it. This stamp sorts after the current
-- main head and after both replacement migrations.
--
-- Central-side lease ledger for the scoped execution API
-- (src/app/api/internal/vps-execution). A VPS worker never touches the
-- queue tables directly and never holds a platform secret: it calls the
-- API with its own business's vps_gateway_tokens credential, and these
-- RPCs are the only execution state the API writes. PR 6 builds the VPS
-- executor that calls the API; this migration is the API's state only.
--
-- Lease plus claim is ONE RPC (lease_ai_flow_run). It claims through the
-- central claim function, never by updating a queued run directly, so the
-- priority lane and the per-business bulk cap from PR 3 apply to VPS
-- leases exactly as they apply to the central worker: the RPC calls
-- claim_ai_flow_runs with the two-argument form, which exists on main
-- today (PR #2137) and keeps working after the PR 3 replacement lands
-- (its third argument defaults), so the lane and the cap start applying
-- to VPS leases the moment that replacement merges, with no change here.
-- The RPC also validates the run: claim only ever returns a queued run
-- of the caller's own business, so a token can never lease an arbitrary
-- UUID, a run of another business, or a run that is not queued.
--
-- Retry bound: ai_flow_runs gains max_attempts (default 3). A failed run
-- is terminal and is never claimable again, so it cannot be re-leased
-- forever. A queued run whose attempt_count already reached max_attempts
-- (for example after a manual requeue) is flipped to failed by the lease
-- RPC instead of being leased. Note the claim bump: claim_ai_flow_runs
-- increments attempt_count, so the RPC compares the post-claim count
-- against max_attempts (post-claim count above max means the pre-claim
-- count had already reached it).
--
-- Expiry, heartbeat, and the central worker. A lease lives 5 minutes
-- (p_lease_seconds, default 300), matching the worker-heartbeat stale
-- threshold; a worker heartbeating on its normal 60 second cadence never
-- loses a lease. Expiry is lazy and single-statement: heartbeat,
-- complete, and fail each first try a conditional update that requires
-- status in (leased, claimed), lease_expires_at in the future, and the
-- matching worker_id, and only when that matches nothing do they run the
-- single-statement expiry below. A refresh and an expiry are therefore
-- never a read followed by a write across statements: whichever commits
-- first wins cleanly, and an expiry can never land on a lease a
-- heartbeat just refreshed, because the refresh already pushed the
-- expiry into the future and the expiry predicate only matches rows
-- whose expiry already passed.
--
-- An expired lease hands the run back without double execution. The
-- expiry flips the lease to expired and, in the same transaction, flips
-- the run from running back to queued, but only when it is still running
-- and only when that lease was the run's active lease. After that, the
-- old worker's heartbeat, complete, and fail all match nothing and
-- return a conflict, so the old worker cannot acknowledge work that was
-- already handed back, and the run is claimable again through the normal
-- claim path. reclaim_stale_ai_flow_runs (15 minutes) stays the backstop
-- for a run whose worker died without any later API operation ever
-- triggering lazy expiry: it flips a running run back to queued on
-- claimed_at staleness alone. While a VPS worker is alive and
-- heartbeating, the heartbeat RPC also refreshes the run's claimed_at,
-- so reclaim cannot fire on a healthy VPS execution: the 5 minute lease
-- window is strictly inside the 15 minute reclaim window, and a live
-- worker refreshes both clocks every heartbeat. The one bound this does
-- not give is exactly-once side effects: a worker that already sent an
-- SMS and then loses its lease will see its late complete rejected with
-- a conflict, and the reclaimed run may perform that side effect again.
-- Workers must treat a conflict on complete as "stop, the run was
-- reclaimed", never as "retry the work".
--
-- Rollout: vps_execution_rollout gates new leases per business, default
-- off (no row means off). Turning a business off stops new leases but
-- never strands in-flight work: heartbeat, complete, and fail do not
-- check the flag.

create table if not exists public.vps_execution_leases (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  run_id uuid not null references public.ai_flow_runs(id) on delete cascade,
  run_kind text not null check (run_kind in ('aiflow')),
  worker_id text not null,
  status text not null default 'claimed'
    check (status in ('leased', 'claimed', 'completed', 'failed', 'expired')),
  leased_at timestamptz not null default now(),
  lease_expires_at timestamptz not null,
  claimed_at timestamptz,
  last_heartbeat_at timestamptz,
  completed_at timestamptz,
  failed_at timestamptz,
  failure_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.vps_execution_leases is
  'Central lease ledger for the scoped per-business execution API. One active (leased or claimed) lease per (business, run, run kind); the lease row references ai_flow_runs, so a lease cannot exist for a run that does not exist. Expired leases free the run for re-lease. No person columns; rows cascade with the business and with the run.';

create unique index if not exists uq_vps_execution_leases_active
  on public.vps_execution_leases (business_id, run_id, run_kind)
  where status in ('leased', 'claimed');

create index if not exists idx_vps_execution_leases_expiry
  on public.vps_execution_leases (lease_expires_at)
  where status in ('leased', 'claimed');

create index if not exists idx_vps_execution_leases_business
  on public.vps_execution_leases (business_id, created_at desc);

create table if not exists public.vps_execution_rollout (
  business_id uuid primary key references public.businesses(id) on delete cascade,
  enabled boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.vps_execution_rollout is
  'Per-business rollout flag for the scoped execution API. Absence means off: a business with no row cannot lease. Only new leases check the flag; in-flight leases still heartbeat, complete, and fail. Rows cascade with the business.';

alter table public.ai_flow_runs
  add column if not exists max_attempts int not null default 3
    check (max_attempts >= 1);

comment on column public.ai_flow_runs.max_attempts is
  'Retry bound for ai_flow_runs. The scoped execution lease RPC refuses a queued run whose attempt_count already reached this value and flips it to failed instead of leasing it. The central claim path does not enforce it yet; it is the VPS lease path bound for now.';

alter table public.vps_execution_leases enable row level security;
alter table public.vps_execution_rollout enable row level security;

grant select, insert, update, delete on table public.vps_execution_leases to service_role;
grant select, insert, update, delete on table public.vps_execution_rollout to service_role;
revoke all on table public.vps_execution_leases from anon, authenticated;
revoke all on table public.vps_execution_rollout from anon, authenticated;

-- ---------------------------------------------------------------------------
-- expire_stale_vps_execution_leases: single-statement lazy expiry.
-- Flips every already-expired active lease for one run to expired and,
-- in the same transaction, hands the run back to central scheduling
-- (running back to queued) when it is still running. Callers run this
-- only after their own conditional update matched nothing, so a lease a
-- heartbeat just refreshed (expiry now in the future) never matches the
-- expiry predicate here.
-- ---------------------------------------------------------------------------
create or replace function public.expire_stale_vps_execution_leases(
  p_business_id uuid,
  p_run_id uuid
)
returns int
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  v_expired int := 0;
begin
  update public.vps_execution_leases
  set status = 'expired'
  where business_id = p_business_id
    and run_id = p_run_id
    and status in ('leased', 'claimed')
    and lease_expires_at <= now();
  get diagnostics v_expired = row_count;
  if v_expired > 0 then
    update public.ai_flow_runs
    set status = 'queued'
    where id = p_run_id
      and business_id = p_business_id
      and status = 'running';
  end if;
  return v_expired;
end;
$$;

comment on function public.expire_stale_vps_execution_leases(uuid, uuid) is
  'Lazy expiry for the scoped execution API: expire already-expired active leases for one run and hand the run back to queued when it is still running. Single statement per step, so it cannot expire a lease a heartbeat just refreshed. Called by the heartbeat, complete, and fail RPCs only after their conditional update matched nothing.';

-- ---------------------------------------------------------------------------
-- lease_ai_flow_run: lease plus claim in one RPC. Claims through
-- claim_ai_flow_runs (two-argument form: limit plus business filter), so
-- the priority lane and bulk cap apply exactly as for central claims.
-- Returns jsonb: { leased, reason, lease, run, existing_lease }.
-- Reasons when leased is false: rollout_disabled, no_queued_runs,
-- max_attempts_exceeded, duplicate_lease. The caller maps these to HTTP
-- statuses; the RPC itself raises nothing for expected outcomes.
-- ---------------------------------------------------------------------------
create or replace function public.lease_ai_flow_run(
  p_business_id uuid,
  p_worker_id text,
  p_lease_seconds int default 300
)
returns jsonb
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  v_rollout boolean := false;
  v_claimed public.ai_flow_runs%rowtype;
  v_lease public.vps_execution_leases%rowtype;
  v_existing public.vps_execution_leases%rowtype;
  v_window interval;
begin
  select exists(
    select 1
    from public.vps_execution_rollout
    where business_id = p_business_id
      and enabled
  ) into v_rollout;
  if not v_rollout then
    return jsonb_build_object('leased', false, 'reason', 'rollout_disabled');
  end if;

  select * into v_claimed
  from public.claim_ai_flow_runs(1, p_business_id)
  limit 1;
  if not found then
    return jsonb_build_object('leased', false, 'reason', 'no_queued_runs');
  end if;

  if v_claimed.attempt_count > v_claimed.max_attempts then
    update public.ai_flow_runs
    set status = 'failed',
        last_error = 'max attempts exceeded'
    where id = v_claimed.id
      and status = 'running';
    return jsonb_build_object(
      'leased', false,
      'reason', 'max_attempts_exceeded',
      'run', jsonb_build_object(
        'id', v_claimed.id,
        'status', 'failed',
        'attempt_count', v_claimed.attempt_count,
        'max_attempts', v_claimed.max_attempts
      )
    );
  end if;

  -- Any active lease still attached to this run lost it when the run
  -- returned to queued (reclaim or a prior lazy expiry requeued the run
  -- without sweeping this row). Expire it so the new lease is the only
  -- active one; without this the unique index below would reject the
  -- insert for a lease that no longer owns the run.
  update public.vps_execution_leases
  set status = 'expired'
  where business_id = p_business_id
    and run_id = v_claimed.id
    and status in ('leased', 'claimed');

  v_window := make_interval(secs => greatest(30, p_lease_seconds));
  begin
    insert into public.vps_execution_leases (
      business_id, run_id, run_kind, worker_id, status,
      leased_at, lease_expires_at, claimed_at, last_heartbeat_at
    ) values (
      p_business_id, v_claimed.id, 'aiflow', p_worker_id, 'claimed',
      now(), now() + v_window, now(), now()
    )
    returning * into v_lease;
  exception when unique_violation then
    select * into v_existing
    from public.vps_execution_leases
    where business_id = p_business_id
      and run_id = v_claimed.id
      and status in ('leased', 'claimed')
    order by created_at desc
    limit 1;
    return jsonb_build_object(
      'leased', false,
      'reason', 'duplicate_lease',
      'existing_lease', row_to_json(v_existing)
    );
  end;

  return jsonb_build_object(
    'leased', true,
    'lease', row_to_json(v_lease),
    'run', jsonb_build_object(
      'id', v_claimed.id,
      'status', 'running',
      'attempt_count', v_claimed.attempt_count,
      'max_attempts', v_claimed.max_attempts
    )
  );
end;
$$;

comment on function public.lease_ai_flow_run(uuid, text, integer) is
  'Scoped execution lease plus claim in one RPC: claims the next queued run for the business through claim_ai_flow_runs (priority lane and bulk cap apply), then writes the lease in the same transaction. The run row is already running when the lease is written, so lease and claim cannot diverge. Returns jsonb with leased, reason, lease, and run; duplicate_lease carries the existing lease instead of raising.';

-- ---------------------------------------------------------------------------
-- heartbeat_vps_execution_lease: conditional refresh. Matches only a
-- live lease (active status, expiry in the future, matching worker), so
-- a heartbeat on an expired, completed, or foreign lease matches nothing
-- and returns no_live_lease after running lazy expiry. A successful
-- refresh also refreshes the run claimed_at, which keeps
-- reclaim_stale_ai_flow_runs from reclaiming a healthy VPS execution.
-- ---------------------------------------------------------------------------
create or replace function public.heartbeat_vps_execution_lease(
  p_business_id uuid,
  p_run_id uuid,
  p_worker_id text,
  p_lease_seconds int default 300
)
returns jsonb
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  v_lease public.vps_execution_leases%rowtype;
  v_window interval;
begin
  v_window := make_interval(secs => greatest(30, p_lease_seconds));
  update public.vps_execution_leases
  set last_heartbeat_at = now(),
      lease_expires_at = now() + v_window
  where business_id = p_business_id
    and run_id = p_run_id
    and status in ('leased', 'claimed')
    and lease_expires_at > now()
    and worker_id = p_worker_id
  returning * into v_lease;
  if found then
    update public.ai_flow_runs
    set claimed_at = now()
    where id = p_run_id
      and business_id = p_business_id
      and status = 'running';
    return jsonb_build_object('ok', true, 'lease', row_to_json(v_lease));
  end if;
  perform public.expire_stale_vps_execution_leases(p_business_id, p_run_id);
  return jsonb_build_object('ok', false, 'reason', 'no_live_lease');
end;
$$;

comment on function public.heartbeat_vps_execution_lease(uuid, uuid, text, integer) is
  'Scoped execution heartbeat: refreshes a live lease (active status, future expiry, matching worker_id) and the run claimed_at, so reclaim_stale cannot fire on a healthy VPS execution. Returns ok false with reason no_live_lease when nothing matches, after lazily expiring the stale lease and handing the run back.';

-- ---------------------------------------------------------------------------
-- complete_vps_execution_lease: idempotent complete. A completed lease
-- row replays as alreadyDone with no second side effect. Otherwise the
-- conditional update requires a live lease for the matching worker; on
-- success the run row moves to done when it is still running.
-- ---------------------------------------------------------------------------
create or replace function public.complete_vps_execution_lease(
  p_business_id uuid,
  p_run_id uuid,
  p_worker_id text
)
returns jsonb
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  v_lease public.vps_execution_leases%rowtype;
  v_run public.ai_flow_runs%rowtype;
begin
  select * into v_lease
  from public.vps_execution_leases
  where business_id = p_business_id
    and run_id = p_run_id
    and status = 'completed'
  order by created_at desc
  limit 1;
  if found then
    return jsonb_build_object('ok', true, 'alreadyDone', true, 'lease', row_to_json(v_lease));
  end if;

  update public.vps_execution_leases
  set status = 'completed',
      completed_at = now()
  where business_id = p_business_id
    and run_id = p_run_id
    and status in ('leased', 'claimed')
    and lease_expires_at > now()
    and worker_id = p_worker_id
  returning * into v_lease;
  if found then
    update public.ai_flow_runs
    set status = 'done'
    where id = p_run_id
      and business_id = p_business_id
      and status = 'running';
    select * into v_run
    from public.ai_flow_runs
    where id = p_run_id;
    return jsonb_build_object(
      'ok', true,
      'lease', row_to_json(v_lease),
      'run', jsonb_build_object(
        'id', v_run.id,
        'status', v_run.status,
        'attempt_count', v_run.attempt_count,
        'max_attempts', v_run.max_attempts
      )
    );
  end if;
  perform public.expire_stale_vps_execution_leases(p_business_id, p_run_id);
  return jsonb_build_object('ok', false, 'reason', 'no_live_lease');
end;
$$;

comment on function public.complete_vps_execution_lease(uuid, uuid, text) is
  'Scoped execution complete: idempotent (a completed lease replays as alreadyDone), otherwise requires a live lease for the matching worker and moves the run to done when it is still running. Returns no_live_lease after lazy expiry when nothing matches.';

-- ---------------------------------------------------------------------------
-- fail_vps_execution_lease: terminal fail. A same-worker replay of an
-- already failed lease returns alreadyDone with the original row. On
-- success the run row moves to failed with the reason, and because
-- failed is terminal and the lease path only claims queued runs, a
-- failed run is never re-leasable. Retries are bounded by max_attempts
-- on any later manual requeue (see lease_ai_flow_run).
-- ---------------------------------------------------------------------------
create or replace function public.fail_vps_execution_lease(
  p_business_id uuid,
  p_run_id uuid,
  p_worker_id text,
  p_failure_reason text
)
returns jsonb
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  v_lease public.vps_execution_leases%rowtype;
begin
  select * into v_lease
  from public.vps_execution_leases
  where business_id = p_business_id
    and run_id = p_run_id
    and status = 'failed'
    and worker_id = p_worker_id
  order by created_at desc
  limit 1;
  if found then
    return jsonb_build_object('ok', true, 'alreadyDone', true, 'lease', row_to_json(v_lease));
  end if;

  update public.vps_execution_leases
  set status = 'failed',
      failed_at = now(),
      failure_reason = p_failure_reason
  where business_id = p_business_id
    and run_id = p_run_id
    and status in ('leased', 'claimed')
    and lease_expires_at > now()
    and worker_id = p_worker_id
  returning * into v_lease;
  if found then
    update public.ai_flow_runs
    set status = 'failed',
        last_error = p_failure_reason
    where id = p_run_id
      and business_id = p_business_id
      and status = 'running';
    return jsonb_build_object('ok', true, 'lease', row_to_json(v_lease));
  end if;
  perform public.expire_stale_vps_execution_leases(p_business_id, p_run_id);
  return jsonb_build_object('ok', false, 'reason', 'no_live_lease');
end;
$$;

comment on function public.fail_vps_execution_lease(uuid, uuid, text, text) is
  'Scoped execution fail: requires a live lease for the matching worker and moves the run to failed with the reason. A same-worker replay of an already failed lease returns alreadyDone. Failed is terminal, so a failed run is never re-leasable through the lease path.';

grant execute on function public.expire_stale_vps_execution_leases(uuid, uuid) to service_role;
grant execute on function public.lease_ai_flow_run(uuid, text, integer) to service_role;
grant execute on function public.heartbeat_vps_execution_lease(uuid, uuid, text, integer) to service_role;
grant execute on function public.complete_vps_execution_lease(uuid, uuid, text) to service_role;
grant execute on function public.fail_vps_execution_lease(uuid, uuid, text, text) to service_role;
revoke execute on function public.expire_stale_vps_execution_leases(uuid, uuid) from anon, authenticated;
revoke execute on function public.lease_ai_flow_run(uuid, text, integer) from anon, authenticated;
revoke execute on function public.heartbeat_vps_execution_lease(uuid, uuid, text, integer) from anon, authenticated;
revoke execute on function public.complete_vps_execution_lease(uuid, uuid, text) from anon, authenticated;
revoke execute on function public.fail_vps_execution_lease(uuid, uuid, text, text) from anon, authenticated;
