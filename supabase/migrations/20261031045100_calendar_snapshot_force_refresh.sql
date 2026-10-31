-- A circuit probe must refresh a snapshot even when a failed row is still
-- inside the TTL. The extra argument is what lets that one caller claim
-- the row. Everyone else still treats a fresh failure as the answer.

drop function if exists public.claim_calendar_event_snapshot(uuid, text, integer, integer, timestamptz, timestamptz, boolean, text);

create function public.claim_calendar_event_snapshot(
  p_business_id uuid,
  p_calendar_key text,
  p_lease_seconds integer,
  p_ttl_seconds integer,
  p_needed_start timestamptz,
  p_needed_end timestamptz,
  p_check_window boolean,
  p_token text,
  p_force boolean default false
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
      p_force
      or fetched_at is null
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

grant execute on function public.claim_calendar_event_snapshot(uuid, text, integer, integer, timestamptz, timestamptz, boolean, text, boolean) to service_role;
