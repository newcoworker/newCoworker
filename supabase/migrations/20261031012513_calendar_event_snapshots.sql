-- Per-calendar snapshot for the AiFlow pre-send calendar check.
--
-- A send window can make hundreds of runs due at once. Each one used to
-- read the same calendars for the same horizon. This table stores one
-- snapshot per business and calendar key. A claim function lets one run
-- refresh it. The others wait and read the row. Slot confirmation does
-- not use this table: booking still reads the provider live.
--
-- Not residency data. It is a derived copy of the business's own
-- calendar, overwritten in place, with a short TTL in the app. RLS on,
-- no policies, service_role only.

create table if not exists public.calendar_event_snapshots (
  business_id uuid not null references public.businesses(id) on delete cascade,
  calendar_key text not null,
  payload jsonb not null default '{}'::jsonb,
  window_start timestamptz,
  window_end timestamptz,
  fetched_at timestamptz,
  failed boolean not null default false,
  refresh_until timestamptz,
  -- Set by the caller that owns the refresh. A late save must match it,
  -- so an expired owner cannot clear a newer claim.
  refresh_token text,
  primary key (business_id, calendar_key),
  constraint calendar_event_snapshots_key_len check (char_length(calendar_key) between 1 and 400)
);

alter table public.calendar_event_snapshots enable row level security;

grant select, insert, update, delete on table public.calendar_event_snapshots to service_role;

-- Single-flight refresh. True means this caller owns the provider read.
-- False means a fresh snapshot is already stored, or another caller holds
-- the lease. A failed snapshot stays fresh until the TTL so a stampede
-- does not retry the provider on every run. A success snapshot is stale
-- when its window does not cover the request.
create or replace function public.claim_calendar_event_snapshot(
  p_business_id uuid,
  p_calendar_key text,
  p_lease_seconds integer,
  p_ttl_seconds integer,
  p_needed_start timestamptz,
  p_needed_end timestamptz,
  p_check_window boolean,
  p_token text
) returns boolean
language plpgsql
set search_path = public
as $$
declare
  v_lease interval;
  v_ttl interval;
  v_claimed boolean := false;
begin
  if p_lease_seconds < 5 or p_lease_seconds > 60 then
    raise exception 'lease seconds out of range';
  end if;
  if p_ttl_seconds < 120 or p_ttl_seconds > 300 then
    raise exception 'ttl seconds out of range';
  end if;
  if p_calendar_key is null or char_length(p_calendar_key) < 1 or char_length(p_calendar_key) > 400 then
    raise exception 'calendar key out of range';
  end if;
  if p_token is null or char_length(p_token) < 1 or char_length(p_token) > 80 then
    raise exception 'refresh token out of range';
  end if;

  v_lease := make_interval(secs => p_lease_seconds);
  v_ttl := make_interval(secs => p_ttl_seconds);

  insert into public.calendar_event_snapshots (
    business_id, calendar_key, payload, refresh_until, refresh_token
  )
  values (p_business_id, p_calendar_key, '{}'::jsonb, now() + v_lease, p_token)
  on conflict (business_id, calendar_key) do nothing;

  if found then
    return true;
  end if;

  update public.calendar_event_snapshots
  set refresh_until = now() + v_lease,
      refresh_token = p_token
  where business_id = p_business_id
    and calendar_key = p_calendar_key
    and (refresh_until is null or refresh_until <= now())
    and (
      fetched_at is null
      or fetched_at <= now() - v_ttl
      or (
        failed is false
        and p_check_window
        and (
          window_start is null
          or window_end is null
          or window_start > p_needed_start
          or window_end < p_needed_end
        )
      )
    )
  returning true into v_claimed;

  return coalesce(v_claimed, false);
end;
$$;

grant execute on function public.claim_calendar_event_snapshot(uuid, text, integer, integer, timestamptz, timestamptz, boolean, text) to service_role;
