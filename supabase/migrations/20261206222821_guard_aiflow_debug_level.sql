-- Owners can update ai_flows through PostgREST (policy "Owner updates own
-- ai_flows"). That skips the app gate and can set options.debugLevel to max.
-- This trigger rejects any change to debugLevel or debugMaxUntil unless the
-- caller is service_role, which is how the app and the worker write.
-- An echo of the same two values is not a change, so a round-trip save of a
-- flow that already has max still succeeds.

create or replace function public.ai_flows_guard_debug_level()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  caller text;
  old_level text;
  new_level text;
  old_until text;
  new_until text;
begin
  caller := coalesce(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role',
    current_user
  );
  if caller = 'service_role' then
    return new;
  end if;
  if tg_op = 'UPDATE' then
    old_level := old.definition #>> '{options,debugLevel}';
    old_until := old.definition #>> '{options,debugMaxUntil}';
  end if;
  new_level := new.definition #>> '{options,debugLevel}';
  new_until := new.definition #>> '{options,debugMaxUntil}';
  if new_level is distinct from old_level or new_until is distinct from old_until then
    raise exception 'debugLevel and debugMaxUntil can only be changed by the service role'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

-- grants: none (ai_flows_guard_debug_level): trigger only, never called through PostgREST

drop trigger if exists trg_ai_flows_guard_debug_level on public.ai_flows;
create trigger trg_ai_flows_guard_debug_level
  before insert or update on public.ai_flows
  for each row
  execute function public.ai_flows_guard_debug_level();

-- Debug-max paths live in result.debug_max. Owners can select ai_flow_run_steps,
-- so move that object onto a column they cannot read, and drop attempt-folder
-- paths from the screenshot fields they can read.
alter table public.ai_flow_run_steps
  add column if not exists debug_capture jsonb;

comment on column public.ai_flow_run_steps.debug_capture is
  'Debug-max manifest taken out of result. Authenticated and anon cannot select this column. service_role can.';

-- A column-level REVOKE alone does not hide debug_capture: authenticated
-- keeps table-level SELECT on ai_flow_run_steps from the pre-20260820
-- defaults (the table predates the default-grant revoke), and Postgres
-- grants access when EITHER the table-level or the column-level privilege
-- holds. So revoke the table-level privilege and grant back every other
-- column instead; service_role keeps full table-level access.
-- WARNING: any future migration adding a column to ai_flow_run_steps must
-- also grant column-level select on the new column to authenticated, or
-- owners lose that column (see tests/aiflow-debug-capture.test.ts,
-- "debug migration pins").
revoke select on table public.ai_flow_run_steps from public;
revoke select on table public.ai_flow_run_steps from anon;
revoke select on table public.ai_flow_run_steps from authenticated;
grant select on table public.ai_flow_run_steps to service_role;
grant select (id, run_id, business_id, step_index, step_type, status, result, error, created_at, updated_at) on table public.ai_flow_run_steps to authenticated;

create or replace function public.ai_flow_run_steps_hide_debug_capture()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  key text;
  val text;
begin
  if new.result is null or jsonb_typeof(new.result) <> 'object' then
    return new;
  end if;
  if new.result ? 'debug_max' then
    new.debug_capture := new.result -> 'debug_max';
    new.result := new.result - 'debug_max';
  end if;
  foreach key in array array['screenshot_path', 'screenshot_before_path', 'source_path', 'source_before_path']
  loop
    val := new.result ->> key;
    if val is not null and val ~ '/step-[0-9]+/attempt-[0-9]+/' then
      new.result := new.result - key;
    end if;
  end loop;
  return new;
end;
$$;

-- grants: none (ai_flow_run_steps_hide_debug_capture): trigger only, never called through PostgREST

drop trigger if exists trg_ai_flow_run_steps_hide_debug_capture on public.ai_flow_run_steps;
create trigger trg_ai_flow_run_steps_hide_debug_capture
  before insert or update on public.ai_flow_run_steps
  for each row
  execute function public.ai_flow_run_steps_hide_debug_capture();

update public.ai_flow_run_steps
set debug_capture = result -> 'debug_max',
    result = result - 'debug_max'
where jsonb_typeof(result) = 'object' and result ? 'debug_max';
