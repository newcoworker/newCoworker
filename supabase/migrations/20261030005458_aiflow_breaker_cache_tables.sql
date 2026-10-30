-- ---------------------------------------------------------------------------
-- Central scheduling part 2 (PR 4 replacement): move the per-business
-- circuit breaker and the per-business calendar snapshot cache out of
-- worker memory and into tables.
--
-- Why tables: the ai-flow-worker runs as edge functions, so an in-memory
-- Map is per instance. One instance tripping a breaker while another
-- keeps claiming defeats the breaker, and one instance caching a
-- calendar read while another refetches defeats the cache. Tables make
-- both shared across instances and durable across deploys.
--
-- Breaker (public.ai_flow_business_breakers): one row per business.
--   state: closed, open, or half_open. consecutive_failures counts
--     terminal failures plus transient requeues from external dependency
--     errors, with no successful run in between. opened_at and
--     cooldown_until mark the trip; failures recorded while open never
--     extend the cooldown, and successes while open are ignored, so the
--     breaker always recovers on schedule.
--   All writes go through the security-definer RPCs below. The record
--     RPC inserts the row if missing, then applies one UPDATE with the
--     transition in its SET expressions and RETURNING the new state.
--     Concurrent ticks serialize on the row lock, and Postgres
--     re-evaluates the UPDATE against the newest committed row after
--     the lock wait, so two ticks can never double-count one failure
--     or lose an increment.
--   The claim RPC is the same shape: it transitions an expired open
--     breaker to half_open in one UPDATE, then reports whether the
--     business may claim. Claim checks never change a closed or
--     half_open row and never extend an open cooldown.
--
-- Cache (public.ai_flow_calendar_snapshot_cache): one row per
--   (business, lead identity hash). lead_key_hash is the hex SHA-256 of
--   the plaintext cache key (business plus the lead identifiers the
--   booking-precheck route matches on); raw phone numbers and emails
--   are never stored in the table, only the hash. snapshot holds the
--   booked/clear read as JSON. fetched_at records the fetch, and
--   expires_at is fetched_at plus the TTL: a get deletes its own
--   expired row and returns null, a set prunes the business's expired
--   rows before upserting, and prune_aiflow_calendar_snapshot_cache
--   sweeps the whole table. Nothing here ever serves a stale-forever
--   snapshot, and unread reads are never stored (the worker only calls
--   set for booked/clear reads and calls invalidate for unread reads).
--
-- Both tables are service_role only: RLS on, no policies, explicit
-- grants below, same posture as the claim function migrations.
-- ---------------------------------------------------------------------------

create table public.ai_flow_business_breakers (
  business_id uuid primary key references public.businesses(id) on delete cascade,
  consecutive_failures integer not null default 0,
  state text not null default 'closed'
    check (state in ('closed', 'open', 'half_open')),
  opened_at timestamptz,
  cooldown_until timestamptz,
  updated_at timestamptz not null default now()
);
alter table public.ai_flow_business_breakers enable row level security;
grant select, insert, update, delete
  on table public.ai_flow_business_breakers to service_role;

create table public.ai_flow_calendar_snapshot_cache (
  business_id uuid not null references public.businesses(id) on delete cascade,
  lead_key_hash text not null,
  snapshot jsonb not null,
  fetched_at timestamptz not null default now(),
  expires_at timestamptz not null,
  primary key (business_id, lead_key_hash)
);
create index ai_flow_calendar_snapshot_cache_expires_at_idx
  on public.ai_flow_calendar_snapshot_cache (expires_at);
alter table public.ai_flow_calendar_snapshot_cache enable row level security;
grant select, insert, update, delete
  on table public.ai_flow_calendar_snapshot_cache to service_role;

comment on table public.ai_flow_business_breakers is
  'Per-business circuit breaker state for the central ai-flow-worker, written only through aiflow_breaker_claim and aiflow_breaker_record.';
comment on table public.ai_flow_calendar_snapshot_cache is
  'Per-business calendar snapshot cache for the central ai-flow-worker, keyed by business plus a SHA-256 hash of the lead identity. Raw phone numbers and emails are never stored here.';

-- Claim check for one business. Transitions an expired open breaker to
-- half_open (trial) and reports whether a claim is allowed, plus the
-- effective state, the consecutive failure count, and the cooldown end.
create function public.aiflow_breaker_claim(p_business_id uuid)
returns table(
  allowed boolean,
  breaker_state text,
  consecutive_failures integer,
  cooldown_until timestamptz
)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  insert into public.ai_flow_business_breakers (business_id)
  values (p_business_id)
  on conflict (business_id) do nothing;
  update public.ai_flow_business_breakers
  set state = 'half_open',
      opened_at = null,
      cooldown_until = null,
      updated_at = now()
  where business_id = p_business_id
    and state = 'open'
    and cooldown_until is not null
    and cooldown_until <= now();
  return query
  select (b.state <> 'open'),
         b.state,
         b.consecutive_failures,
         b.cooldown_until
  from public.ai_flow_business_breakers b
  where b.business_id = p_business_id;
end;
$$;

comment on function public.aiflow_breaker_claim(uuid) is
  'Circuit breaker claim check: true unless the business breaker is open and its cooldown has not elapsed. An expired open breaker moves to half_open in the same call.';
grant execute on function public.aiflow_breaker_claim(uuid) to service_role;

-- Record one breaker event for one business and return the new state.
-- p_kind is failure (terminal run failure), transient_requeue (a run
-- requeued after an external dependency error: a timeout or a 5xx from
-- a calendar or provider call), or success (a run completed). Failure
-- and transient_requeue share the counting transition: while open they
-- change nothing, from half_open they re-trip immediately, and from
-- closed they increment and trip at the threshold. Success resets a
-- closed or half_open breaker and is ignored while open. Ordinary
-- step-logic failures are never passed here; the worker classifies
-- them out before calling.
create function public.aiflow_breaker_record(
  p_business_id uuid,
  p_kind text,
  p_failure_threshold integer default 5,
  p_cooldown_seconds integer default 900
)
returns table(
  breaker_state text,
  consecutive_failures integer,
  cooldown_until timestamptz
)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_threshold integer := greatest(1, p_failure_threshold);
  v_cooldown interval := make_interval(secs => greatest(0, p_cooldown_seconds));
  v_state text;
  v_failures integer;
  v_cooldown_until timestamptz;
begin
  if p_kind not in ('failure', 'transient_requeue', 'success') then
    raise exception 'invalid breaker kind: %', p_kind;
  end if;
  insert into public.ai_flow_business_breakers (business_id)
  values (p_business_id)
  on conflict (business_id) do nothing;
  -- Column references are table-qualified throughout: the output
  -- parameters share names with columns, and an unqualified reference
  -- would bind to the parameter instead of the row.
  update public.ai_flow_business_breakers
  set consecutive_failures = case
        when p_kind = 'success' then
          case when ai_flow_business_breakers.state = 'open'
            then ai_flow_business_breakers.consecutive_failures else 0 end
        when ai_flow_business_breakers.state = 'open'
          then ai_flow_business_breakers.consecutive_failures
        when ai_flow_business_breakers.state = 'half_open' then v_threshold
        else ai_flow_business_breakers.consecutive_failures + 1
      end,
      state = case
        when p_kind = 'success' then
          case when ai_flow_business_breakers.state = 'open' then 'open' else 'closed' end
        when ai_flow_business_breakers.state = 'open' then 'open'
        when ai_flow_business_breakers.state = 'half_open' then 'open'
        when ai_flow_business_breakers.consecutive_failures + 1 >= v_threshold then 'open'
        else 'closed'
      end,
      opened_at = case
        when p_kind = 'success' then
          case when ai_flow_business_breakers.state = 'open'
            then ai_flow_business_breakers.opened_at else null end
        when ai_flow_business_breakers.state = 'open' then ai_flow_business_breakers.opened_at
        when ai_flow_business_breakers.state = 'half_open' then now()
        when ai_flow_business_breakers.consecutive_failures + 1 >= v_threshold then now()
        else ai_flow_business_breakers.opened_at
      end,
      cooldown_until = case
        when p_kind = 'success' then
          case when ai_flow_business_breakers.state = 'open'
            then ai_flow_business_breakers.cooldown_until else null end
        when ai_flow_business_breakers.state = 'open' then ai_flow_business_breakers.cooldown_until
        when ai_flow_business_breakers.state = 'half_open' then now() + v_cooldown
        when ai_flow_business_breakers.consecutive_failures + 1 >= v_threshold
          then now() + v_cooldown
        else ai_flow_business_breakers.cooldown_until
      end,
      updated_at = now()
  where business_id = p_business_id
  returning state, consecutive_failures, cooldown_until
  into v_state, v_failures, v_cooldown_until;
  breaker_state := v_state;
  consecutive_failures := v_failures;
  cooldown_until := v_cooldown_until;
  return next;
end;
$$;

comment on function public.aiflow_breaker_record(uuid, text, integer, integer) is
  'Circuit breaker event recorder: failure and transient_requeue count toward the trip threshold, success resets, and open breakers never move on any event except the claim transition.';
grant execute on function public.aiflow_breaker_record(uuid, text, integer, integer) to service_role;

-- Read one cached calendar snapshot. An expired row is deleted and
-- reads as a miss, so a stale snapshot is never served.
create function public.aiflow_calendar_snapshot_get(
  p_business_id uuid,
  p_lead_key_hash text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_snapshot jsonb;
begin
  delete from public.ai_flow_calendar_snapshot_cache
  where business_id = p_business_id
    and lead_key_hash = p_lead_key_hash
    and expires_at <= now();
  select snapshot into v_snapshot
  from public.ai_flow_calendar_snapshot_cache
  where business_id = p_business_id
    and lead_key_hash = p_lead_key_hash;
  return v_snapshot;
end;
$$;

comment on function public.aiflow_calendar_snapshot_get(uuid, text) is
  'Calendar snapshot cache read: the stored booked/clear read, or null on a miss or an expired entry (which is deleted).';
grant execute on function public.aiflow_calendar_snapshot_get(uuid, text) to service_role;

-- Store one cached calendar snapshot, pruning this business's expired
-- rows first. A TTL at or below zero stores nothing and drops any
-- existing entry for the key, matching the disabled-cache behavior.
create function public.aiflow_calendar_snapshot_set(
  p_business_id uuid,
  p_lead_key_hash text,
  p_snapshot jsonb,
  p_ttl_seconds integer default 300
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  delete from public.ai_flow_calendar_snapshot_cache
  where business_id = p_business_id
    and expires_at <= now();
  if p_ttl_seconds <= 0 then
    delete from public.ai_flow_calendar_snapshot_cache
    where business_id = p_business_id
      and lead_key_hash = p_lead_key_hash;
    return;
  end if;
  insert into public.ai_flow_calendar_snapshot_cache
    (business_id, lead_key_hash, snapshot, fetched_at, expires_at)
  values (
    p_business_id,
    p_lead_key_hash,
    p_snapshot,
    now(),
    now() + make_interval(secs => p_ttl_seconds)
  )
  on conflict (business_id, lead_key_hash) do update
  set snapshot = excluded.snapshot,
      fetched_at = excluded.fetched_at,
      expires_at = excluded.expires_at;
end;
$$;

comment on function public.aiflow_calendar_snapshot_set(uuid, text, jsonb, integer) is
  'Calendar snapshot cache write: upserts the booked/clear read with a TTL expiry, after pruning the business expired rows.';
grant execute on function public.aiflow_calendar_snapshot_set(uuid, text, jsonb, integer) to service_role;

-- Drop one cached calendar snapshot, used when a live read comes back
-- unread: an outage must never leave a cached clear behind.
create function public.aiflow_calendar_snapshot_invalidate(
  p_business_id uuid,
  p_lead_key_hash text
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  delete from public.ai_flow_calendar_snapshot_cache
  where business_id = p_business_id
    and lead_key_hash = p_lead_key_hash;
end;
$$;

comment on function public.aiflow_calendar_snapshot_invalidate(uuid, text) is
  'Calendar snapshot cache invalidation: deletes the entry for one business and lead hash.';
grant execute on function public.aiflow_calendar_snapshot_invalidate(uuid, text) to service_role;

-- Sweep expired cache rows across all businesses. Returns how many
-- rows were pruned. Per-business pruning also happens on every set,
-- so this is a backstop, not the only prune path.
create function public.prune_aiflow_calendar_snapshot_cache()
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_deleted integer;
begin
  delete from public.ai_flow_calendar_snapshot_cache
  where expires_at <= now();
  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

comment on function public.prune_aiflow_calendar_snapshot_cache() is
  'Calendar snapshot cache sweep: deletes every expired row and returns the count pruned.';
grant execute on function public.prune_aiflow_calendar_snapshot_cache() to service_role;
