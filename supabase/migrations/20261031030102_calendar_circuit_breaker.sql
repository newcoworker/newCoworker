-- Per-business circuit breaker for calendar reads.
--
-- Repeated failures open the breaker. Bulk and drip runs then share one
-- backoff instead of each retrying the provider. Lead, referral, and
-- inbound runs are not parked by this row. A half-open probe is one
-- claim. Service role only. Not residency data: counters, no person fields.

create table if not exists public.calendar_circuit_breakers (
  business_id uuid primary key references public.businesses(id) on delete cascade,
  state text not null default 'closed' check (state in ('closed', 'open', 'half_open')),
  failure_count integer not null default 0,
  window_started_at timestamptz,
  opened_at timestamptz,
  open_until timestamptz,
  probe_id text,
  probe_until timestamptz,
  -- The calendar key the failure count belongs to. A success on a
  -- different key does not clear it.
  failing_key text,
  updated_at timestamptz not null default now()
);

alter table public.calendar_circuit_breakers enable row level security;

grant select, insert, update, delete on table public.calendar_circuit_breakers to service_role;

-- One half-open probe. True means this caller may read the provider.
-- False means another probe is in flight, or the breaker is not ready.
create or replace function public.claim_calendar_circuit_probe(
  p_business_id uuid,
  p_probe_id text
) returns boolean
language plpgsql
set search_path = public
as $$
declare
  v_claimed boolean := false;
begin
  if p_probe_id is null or char_length(p_probe_id) < 1 or char_length(p_probe_id) > 200 then
    raise exception 'probe id out of range';
  end if;

  update public.calendar_circuit_breakers
  set state = 'half_open',
      probe_id = p_probe_id,
      probe_until = now() + interval '30 seconds',
      updated_at = now()
  where business_id = p_business_id
    and (
      (state = 'open' and open_until is not null and open_until <= now())
      or (
        state = 'half_open'
        and (probe_until is null or probe_until <= now() or probe_id = p_probe_id)
      )
    )
  returning true into v_claimed;

  return coalesce(v_claimed, false);
end;
$$;

grant execute on function public.claim_calendar_circuit_probe(uuid, text) to service_role;
