-- Multi-Meta-Page support, PR 2 of 6 (schema).
--
-- A business can now hold one meta_connections row per Facebook Page.
-- The old one-row-per-business rule is replaced by a narrower guard:
-- at most one UNFINISHED add (page_id null) per business. The label
-- column lets the owner name each connected Page in the UI (PR 4).
-- The CAPI fair-claim ready query counts a business once even when it
-- holds several ready connections, so a multi-Page business cannot take
-- more than its fair share of the drain batch.
--
-- No new table, view, or sequence is created here, so no new Data API
-- grants are needed. The claim_meta_capi_events function is redefined
-- (create or replace) with the same signature; its service_role grant
-- is re-asserted below, matching the original migration.

-- Drop the one-row-per-business rule.
drop index if exists public.uq_meta_connections_business;

-- At most one unfinished add per business (page_id null while pending).
create unique index if not exists uq_meta_connections_business_pending
  on public.meta_connections (business_id)
  where page_id is null;

-- Owner-facing label for each connected Page (PR 4 UI).
alter table public.meta_connections
  add column if not exists label text;

comment on column public.meta_connections.label is
  'Owner-facing label for this connected Page, shown next to the Page name in the UI. Null until the owner sets one.';

-- Fair claim. p_min_event_time is the caller's 7-day cutoff (event_time >=
-- cutoff is still sendable). p_limit is clamped to 1..200.
-- Redefined from 20261007073249_meta_capi_drain_fair_claim.sql with one
-- change: the ready CTE now selects DISTINCT business_id, so a business
-- holding several ready connections is counted once and cannot take more
-- than its fair share of the drain batch.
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
    select distinct c.business_id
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
  'Claim a fair batch of due, in-window meta_capi_events for CAPI-ready connections. Round-robin by tenant (each tenant''s oldest due row before anyone''s second), capped by p_limit. A business with several ready connections is counted once. Unready businesses are not read. Returns the rows flipped to sending.';

revoke all on function public.claim_meta_capi_events(integer, timestamptz, timestamptz) from public;
grant execute on function public.claim_meta_capi_events(integer, timestamptz, timestamptz) to service_role;
