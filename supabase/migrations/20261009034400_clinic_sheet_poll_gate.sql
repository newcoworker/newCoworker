-- One clinic-sheet poll at a time, plus a pause after Google Sheets 429.
--
-- The ai-flow-worker kicks /api/internal/clinic-sheet-poll on every tick.
-- On 2026-10-07 the worker stalled, then about 13 ticks fired within two
-- seconds. Each tick polled three sheets with no overlap guard, and a 429
-- was retried inside the same second, so the robot crossed the 60 reads
-- per minute per user quota.
--
-- claim_clinic_sheet_poll takes the single gate row only when three things
-- are all true: no live lease (locked_until has passed), the previous poll
-- started at least 45 seconds ago, and not_before has passed. A crash that
-- never releases keeps the lease until locked_until (70 seconds, past the
-- route's 60 second maxDuration). Release clears locked_until only, so the
-- 45 second gap still collapses a burst of ticks that arrive after a fast
-- poll returns. not_before is written by the app when Sheets returns 429
-- and is at least 60 seconds ahead, plus jitter.
--
-- tab_titles remembers "spreadsheetId:gid" -> tab title so the next poll
-- can read the data range without listing tabs. A renamed tab fails that
-- read and the app refreshes the title.
--
-- Security posture: RLS on with NO policies (service-role only).

create table public.clinic_sheet_poll_gate (
  id integer primary key,
  started_at timestamptz,
  locked_until timestamptz,
  token uuid,
  not_before timestamptz,
  tab_titles jsonb not null default '{}'::jsonb,
  constraint clinic_sheet_poll_gate_singleton check (id = 1)
);

comment on table public.clinic_sheet_poll_gate is
  'Single-row lease for the BA Fitness clinic sheet poll. started_at enforces a 45 second gap, locked_until is the in-flight lease, not_before pauses after a Sheets 429, tab_titles caches gid to tab title.';

insert into public.clinic_sheet_poll_gate (id) values (1);

alter table public.clinic_sheet_poll_gate enable row level security;

grant select, insert, update, delete on table public.clinic_sheet_poll_gate to service_role;

create or replace function public.claim_clinic_sheet_poll()
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_token uuid := gen_random_uuid();
  v_row public.clinic_sheet_poll_gate%rowtype;
begin
  update public.clinic_sheet_poll_gate g
  set started_at = pg_catalog.now(),
      locked_until = pg_catalog.now() + interval '70 seconds',
      token = v_token
  where g.id = 1
    and (g.locked_until is null or g.locked_until <= pg_catalog.now())
    and (g.started_at is null or g.started_at <= pg_catalog.now() - interval '45 seconds')
    and (g.not_before is null or g.not_before <= pg_catalog.now())
  returning g.* into v_row;

  if found then
    return pg_catalog.jsonb_build_object(
      'claimed', true,
      'token', v_row.token,
      'tab_titles', coalesce(v_row.tab_titles, '{}'::jsonb)
    );
  end if;

  select * into v_row from public.clinic_sheet_poll_gate where id = 1;
  if not found then
    raise exception 'clinic_sheet_poll_gate row is missing';
  end if;

  return pg_catalog.jsonb_build_object(
    'claimed', false,
    'skip_reason', case
      when v_row.not_before is not null and v_row.not_before > pg_catalog.now() then 'backoff'
      else 'overlap'
    end
  );
end;
$$;

comment on function public.claim_clinic_sheet_poll() is
  'Claim the clinic sheet poll lease. Returns claimed true and the tab title cache, or claimed false with skip_reason overlap or backoff.';

create or replace function public.release_clinic_sheet_poll(p_token uuid)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_released boolean := false;
begin
  update public.clinic_sheet_poll_gate
  set locked_until = pg_catalog.now()
  where id = 1
    and token = p_token
  returning true into v_released;
  return coalesce(v_released, false);
end;
$$;

comment on function public.release_clinic_sheet_poll(uuid) is
  'End the in-flight clinic sheet poll lease when the token still matches. started_at stays, so a burst still waits out the 45 second gap. A stale token is a no-op.';

revoke all on function public.claim_clinic_sheet_poll() from public, anon, authenticated;
revoke all on function public.release_clinic_sheet_poll(uuid) from public, anon, authenticated;
grant execute on function public.claim_clinic_sheet_poll() to service_role;
grant execute on function public.release_clinic_sheet_poll(uuid) to service_role;
