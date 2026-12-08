-- Merge debug-max counters onto ai_flow_runs.context in one UPDATE.
--
-- persistDebugCounters used to read context and then write it back. A step
-- that saved vars between those two calls lost them. This function keeps
-- every other key. coalesce is required because
-- null || jsonb is null.
--
-- A null or non-positive byte count leaves debugCaptureBytes as it is.
-- A null attempt sequence leaves debugAttemptSeq as it is.
-- Both keys only move forward: greatest(stored, incoming). A later write
-- with a smaller number does not win.
-- Execute is service_role only. The worker calls it with the service key.

create or replace function public.merge_ai_flow_debug_counters(
  p_run_id uuid,
  p_debug_capture_bytes bigint default null,
  p_debug_attempt_seq integer default null
)
returns void
language plpgsql
security invoker
set search_path = pg_catalog, public
as $$
begin
  if (p_debug_capture_bytes is null or p_debug_capture_bytes <= 0)
     and p_debug_attempt_seq is null then
    return;
  end if;
  update public.ai_flow_runs as r
  set context = coalesce(r.context, '{}'::jsonb)
    || case
         when p_debug_capture_bytes is not null and p_debug_capture_bytes > 0 then
           jsonb_build_object(
             'debugCaptureBytes',
             greatest(
               coalesce((r.context ->> 'debugCaptureBytes')::bigint, 0),
               p_debug_capture_bytes
             )
           )
         else '{}'::jsonb
       end
    || case
         when p_debug_attempt_seq is not null then
           jsonb_build_object(
             'debugAttemptSeq',
             greatest(
               coalesce((r.context ->> 'debugAttemptSeq')::integer, 0),
               p_debug_attempt_seq
             )
           )
         else '{}'::jsonb
       end
  where r.id = p_run_id;
end;
$$;

revoke all on function public.merge_ai_flow_debug_counters(uuid, bigint, integer) from public;
revoke all on function public.merge_ai_flow_debug_counters(uuid, bigint, integer) from anon;
revoke all on function public.merge_ai_flow_debug_counters(uuid, bigint, integer) from authenticated;
grant execute on function public.merge_ai_flow_debug_counters(uuid, bigint, integer) to service_role;

comment on function public.merge_ai_flow_debug_counters(uuid, bigint, integer) is
  'Atomically merges debugCaptureBytes and debugAttemptSeq onto ai_flow_runs.context. Each key only moves forward (greatest). Other keys are kept. Service role only.';

-- A full context replace (the worker's buildContext save) must not move the
-- counters backwards either. The merge above only covers the RPC path.
create or replace function public.ai_flow_runs_keep_debug_counters()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  old_seq integer;
  new_seq integer;
  old_bytes bigint;
  new_bytes bigint;
begin
  if tg_op <> 'UPDATE' or old.context is null then
    return new;
  end if;
  new.context := coalesce(new.context, '{}'::jsonb);
  if jsonb_typeof(new.context) <> 'object' then
    return new;
  end if;
  begin
    old_seq := (old.context ->> 'debugAttemptSeq')::integer;
  exception when others then
    old_seq := null;
  end;
  begin
    new_seq := (new.context ->> 'debugAttemptSeq')::integer;
  exception when others then
    new_seq := null;
  end;
  if old_seq is not null and (new_seq is null or new_seq < old_seq) then
    new.context := jsonb_set(new.context, '{debugAttemptSeq}', to_jsonb(old_seq));
  end if;
  begin
    old_bytes := (old.context ->> 'debugCaptureBytes')::bigint;
  exception when others then
    old_bytes := null;
  end;
  begin
    new_bytes := (new.context ->> 'debugCaptureBytes')::bigint;
  exception when others then
    new_bytes := null;
  end;
  if old_bytes is not null and (new_bytes is null or new_bytes < old_bytes) then
    new.context := jsonb_set(new.context, '{debugCaptureBytes}', to_jsonb(old_bytes));
  end if;
  return new;
end;
$$;

-- grants: none (ai_flow_runs_keep_debug_counters): trigger only, never called through PostgREST

drop trigger if exists trg_ai_flow_runs_keep_debug_counters on public.ai_flow_runs;
create trigger trg_ai_flow_runs_keep_debug_counters
  before update on public.ai_flow_runs
  for each row
  execute function public.ai_flow_runs_keep_debug_counters();
