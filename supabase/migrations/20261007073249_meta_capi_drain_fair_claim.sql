-- The per-minute Conversion Leads drain claimed the oldest 50 pending
-- meta_capi_events and, when the business was not CAPI-ready, wrote them
-- straight back to pending. Those same 50 won the next tick, for hours.
-- On 2026-10-07 that was HQ before a dataset id existed: 279 rows aged out
-- with last_error 'no capi-ready meta connection', and nothing behind them
-- (including any other tenant) could be claimed.
--
-- Two changes:
--   1. next_attempt_at. A deferred row is not eligible again until this
--      time. Null means due now. Terminal statuses clear it.
--   2. claim_meta_capi_events only takes rows whose connection is
--      CAPI-ready (active, capi_enabled, dataset id, page token present)
--      and whose event_time is still inside the caller's window. Within
--      that set it round-robins: every ready tenant's oldest due row is
--      taken before anyone's second row, then the batch limit applies.
--      A tenant alone in the queue still fills the batch. Unready rows
--      are not read at all, so they cannot occupy a slot. They stay
--      pending and become eligible the moment the connection is ready,
--      and expire_stale_meta_capi_events still retires them at the window.

alter table public.meta_capi_events
  add column if not exists next_attempt_at timestamptz;

comment on column public.meta_capi_events.next_attempt_at is
  'Earliest time a pending row may be claimed again. Null means due now. Set when the drain defers a row (connection not actually sendable, a transient read, or a failed upload) so it leaves the head of the queue. Cleared on a terminal status.';

-- The claim probes each ready business's oldest pending rows.
create index if not exists idx_meta_capi_events_pending_business
  on public.meta_capi_events (business_id, created_at, id)
  where status = 'pending';

-- The expiry pass scans pending rows by event_time, including rows the
-- claim will never touch because the connection is not ready.
create index if not exists idx_meta_capi_events_pending_event_time
  on public.meta_capi_events (event_time)
  where status = 'pending';

-- Retire pending rows whose event_time is already outside Meta's acceptance
-- window. Bounded per call so a backlog cannot hold one long lock. Sending
-- rows are left alone: a live drain still owns them, and the stale-claim
-- reclaim turns a crashed one back into pending for the next pass.
create or replace function public.expire_stale_meta_capi_events(
  p_min_event_time timestamptz,
  p_limit integer
)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_count integer;
  v_limit integer := greatest(1, least(coalesce(p_limit, 1000), 5000));
begin
  with doomed as (
    select e.id
    from public.meta_capi_events e
    where e.status = 'pending'
      and e.event_time < p_min_event_time
    order by e.event_time, e.id
    limit v_limit
  )
  update public.meta_capi_events u
  set status = 'expired',
      claimed_at = null,
      next_attempt_at = null
  from doomed
  where u.id = doomed.id
    and u.status = 'pending';
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

comment on function public.expire_stale_meta_capi_events(timestamptz, integer) is
  'Mark up to p_limit pending meta_capi_events expired when event_time is strictly before p_min_event_time. Returns how many rows changed.';

revoke all on function public.expire_stale_meta_capi_events(timestamptz, integer) from public;
grant execute on function public.expire_stale_meta_capi_events(timestamptz, integer) to service_role;

-- Fair claim. p_min_event_time is the caller's 7-day cutoff (event_time >=
-- cutoff is still sendable). p_limit is clamped to 1..200.
create or replace function public.claim_meta_capi_events(
  p_limit integer,
  p_now timestamptz,
  p_min_event_time timestamptz
)
returns setof public.meta_capi_events
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_limit integer := greatest(1, least(coalesce(p_limit, 50), 200));
  v_now timestamptz := coalesce(p_now, pg_catalog.now());
  v_min timestamptz := coalesce(p_min_event_time, v_now - interval '7 days');
  v_ids uuid[];
begin
  with ready as (
    select c.business_id
    from public.meta_connections c
    where c.status = 'active'
      and c.is_active
      and c.capi_enabled
      and c.dataset_id is not null
      and pg_catalog.btrim(c.dataset_id) <> ''
      and c.page_token_encrypted is not null
      and pg_catalog.length(c.page_token_encrypted) > 0
  ),
  per_tenant as (
    select
      ev.id,
      ev.created_at,
      ev.business_id,
      row_number() over (
        partition by ev.business_id
        order by ev.created_at, ev.id
      ) as rn
    from ready r
    cross join lateral (
      select e.id, e.business_id, e.created_at
      from public.meta_capi_events e
      where e.business_id = r.business_id
        and e.status = 'pending'
        and (e.next_attempt_at is null or e.next_attempt_at <= v_now)
        and e.event_time >= v_min
      order by e.created_at, e.id
      limit v_limit
      for update of e skip locked
    ) ev
  ),
  picked as (
    select t.id
    from per_tenant t
    order by t.rn, t.created_at, t.id
    limit v_limit
  )
  select coalesce(array_agg(picked.id), '{}'::uuid[]) into v_ids
  from picked;

  return query
  update public.meta_capi_events u
  set status = 'sending',
      claimed_at = v_now
  where u.id = any(v_ids)
    and u.status = 'pending'
  returning u.*;
end;
$$;

comment on function public.claim_meta_capi_events(integer, timestamptz, timestamptz) is
  'Claim a fair batch of due, in-window meta_capi_events for CAPI-ready connections. Round-robin by tenant (each tenant''s oldest due row before anyone''s second), capped by p_limit. Unready businesses are not read. Returns the rows flipped to sending.';

revoke all on function public.claim_meta_capi_events(integer, timestamptz, timestamptz) from public;
grant execute on function public.claim_meta_capi_events(integer, timestamptz, timestamptz) to service_role;
