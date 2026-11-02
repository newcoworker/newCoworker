-- One locked update for the calendar circuit breaker.
--
-- The worker and the Node precheck used to read the row, decide, and
-- upsert. Two timeouts at once both wrote failure_count 1, and a slow
-- timeout could replace a half-open probe with a stale snapshot.
-- This function takes the row lock, then applies the same rules as
-- noteCircuitFailure / noteCircuitSuccess / noteWorkerPrecheckTimeout /
-- noteProbeFinished in supabase/functions/_shared/ai_flows/calendar_circuit.ts.
-- A worker timeout does not touch an open or half-open row, so it cannot
-- clear probe_id. A provider failure during half-open still reopens.

create or replace function public.record_calendar_circuit(
  p_business_id uuid,
  p_op text,
  p_calendar_key text,
  p_now timestamptz
) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v public.calendar_circuit_breakers%rowtype;
  v_key text;
  v_count integer;
  v_window timestamptz;
  v_open_until timestamptz;
  v_state text;
  v_failing text;
  v_opened boolean := false;
  v_closed boolean := false;
  v_changed boolean := false;
  v_in_window boolean;
  v_same boolean;
  v_lapsed boolean;
begin
  if p_op is null or p_op not in ('timeout', 'failure', 'success', 'probe_finish') then
    raise exception 'unknown circuit op';
  end if;
  if p_now is null then
    p_now := now();
  end if;
  if p_calendar_key is null or char_length(p_calendar_key) < 1 then
    p_calendar_key := 'precheck:worker-timeout';
  end if;

  select * into v
  from public.calendar_circuit_breakers
  where business_id = p_business_id
  for update;

  if not found then
    if p_op in ('success', 'probe_finish') then
      return jsonb_build_object(
        'changed', false, 'opened', false, 'closed', false,
        'state', 'closed', 'failure_count', 0, 'open_until', null, 'failing_key', null
      );
    end if;
    if p_op = 'timeout' then
      v_key := 'precheck:worker-timeout';
    else
      v_key := p_calendar_key;
    end if;
    begin
      insert into public.calendar_circuit_breakers (
        business_id, state, failure_count, window_started_at, opened_at, open_until,
        probe_id, probe_until, failing_key, updated_at
      ) values (
        p_business_id, 'closed', 1, p_now, null, null,
        null, null, v_key, p_now
      );
      return jsonb_build_object(
        'changed', true, 'opened', false, 'closed', false,
        'state', 'closed', 'failure_count', 1, 'open_until', null, 'failing_key', v_key
      );
    exception when unique_violation then
      -- The other transaction inserted first. Lock its row and apply on top.
      select * into v
      from public.calendar_circuit_breakers
      where business_id = p_business_id
      for update;
    end;
  end if;

  v_state := v.state;
  v_count := v.failure_count;
  v_window := v.window_started_at;
  v_open_until := v.open_until;
  v_failing := v.failing_key;

  if p_op = 'probe_finish' then
    if v.state = 'half_open' then
      v_changed := true;
      v_closed := true;
      v_state := 'closed';
      v_count := 0;
      v_window := null;
      v_open_until := null;
      v_failing := null;
    end if;
  elsif p_op = 'timeout' and v.state in ('open', 'half_open') then
    v_changed := false;
  elsif p_op = 'success' then
    v_same := v.failing_key is null or v.failing_key = p_calendar_key;
    if v.state in ('open', 'half_open') and v_same then
      v_changed := true;
      v_closed := true;
      v_state := 'closed';
      v_count := 0;
      v_window := null;
      v_open_until := null;
      v_failing := null;
    elsif v.state in ('open', 'half_open') then
      v_changed := false;
    elsif v.failing_key is not null and v.failing_key <> p_calendar_key then
      v_changed := false;
    elsif v.failure_count = 0 and v.failing_key is null then
      v_changed := false;
    else
      v_changed := true;
      v_state := 'closed';
      v_count := 0;
      v_window := null;
      v_open_until := null;
      v_failing := null;
    end if;
  else
    if p_op = 'timeout' then
      v_key := coalesce(nullif(v.failing_key, ''), 'precheck:worker-timeout');
    else
      v_key := p_calendar_key;
    end if;
    v_lapsed := v.state = 'open' and (v.open_until is null or v.open_until <= p_now);
    v_in_window := v.window_started_at is not null
      and p_now < v.window_started_at + interval '30 minutes';
    if v.state = 'half_open' or v_lapsed then
      v_changed := true;
      v_opened := true;
      v_state := 'open';
      v_count := 3;
      v_window := p_now;
      v_open_until := p_now + interval '5 minutes';
      v_failing := v_key;
    elsif v.state = 'open' then
      v_changed := false;
    elsif v_in_window and v.failing_key is not null and v.failing_key <> v_key then
      v_changed := false;
    else
      v_changed := true;
      if v_in_window then
        v_count := v.failure_count + 1;
        v_window := v.window_started_at;
      else
        v_count := 1;
        v_window := p_now;
      end if;
      v_failing := v_key;
      if v_count >= 3 then
        v_opened := true;
        v_state := 'open';
        v_open_until := p_now + interval '5 minutes';
      else
        v_state := 'closed';
        v_open_until := null;
      end if;
    end if;
  end if;

  if not v_changed then
    return jsonb_build_object(
      'changed', false, 'opened', false, 'closed', false,
      'state', v.state, 'failure_count', v.failure_count,
      'open_until', v.open_until, 'failing_key', v.failing_key
    );
  end if;

  update public.calendar_circuit_breakers
  set state = v_state,
      failure_count = v_count,
      window_started_at = v_window,
      opened_at = case when v_state = 'open' then p_now else null end,
      open_until = v_open_until,
      probe_id = null,
      probe_until = null,
      failing_key = v_failing,
      updated_at = p_now
  where business_id = p_business_id;

  return jsonb_build_object(
    'changed', true,
    'opened', v_opened,
    'closed', v_closed,
    'state', v_state,
    'failure_count', v_count,
    'open_until', v_open_until,
    'failing_key', v_failing
  );
end;
$$;

revoke all on function public.record_calendar_circuit(uuid, text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.record_calendar_circuit(uuid, text, text, timestamptz) to service_role;
