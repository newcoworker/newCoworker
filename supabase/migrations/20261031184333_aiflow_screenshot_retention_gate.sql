-- Gate and lease for the 90-day aiflow-screenshots sweep.
--
-- The sweep deletes nothing until the emailed-screenshot backfill has
-- finished: zero email_log rows still point at aiflow-screenshots, and zero
-- sources were missing. That fact is one row in this table, written only by
-- the service role. Skip-while-referenced stays as a second layer after the
-- gate opens.
--
-- A second overlapping sweep must not delete or overwrite the resume cursor.
-- The lease row expires after the caller-supplied ttl, which the route sets
-- above its 110s screenshot budget. The compare-and-set is a function so two
-- callers cannot both observe an expired lease and both win.

set local lock_timeout = '4s';

-- The central scan is `attachments @> [{"bucket":"aiflow-screenshots"}]`.
-- jsonb_path_ops is the smaller GIN class that supports that containment
-- operator. Not CONCURRENTLY: this migration runs in a transaction, and the
-- role that applies it is not a superuser. lock_timeout above is so a busy
-- email_log does not wait forever for the share lock.
create index if not exists email_log_attachments_path_ops_idx
  on public.email_log using gin (attachments jsonb_path_ops);

create table public.aiflow_screenshot_retention (
  id text primary key,
  completed_at timestamptz,
  holder text,
  expires_at timestamptz,
  checkpoint_id text,
  -- Authoritative screenshot sweep cursor. Written only while this row's
  -- lease holder still matches, so a run that lost the lease cannot replace it.
  resume_prefix text,
  details jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

comment on table public.aiflow_screenshot_retention is
  'Service-role state for the aiflow-screenshots sweep: the emailed-screenshot backfill marker (id emailed-screenshot-backfill) and the single-runner lease (id sweep-lease).';

alter table public.aiflow_screenshot_retention enable row level security;

-- No grants for anon, authenticated, or PUBLIC. Only service_role can touch
-- this table. Default privileges already omit those roles; the revoke keeps
-- the denial in this file if that default ever changes.
revoke all on table public.aiflow_screenshot_retention from public;
revoke all on table public.aiflow_screenshot_retention from anon;
revoke all on table public.aiflow_screenshot_retention from authenticated;

grant select, insert, update, delete on table public.aiflow_screenshot_retention to service_role;

create or replace function public.try_acquire_aiflow_screenshot_sweep_lease(
  p_holder text,
  p_ttl_seconds integer
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  -- Floor is above the route's 110s screenshot budget so a live run still
  -- owns the lease when that budget ends. Cap so a caller cannot pin it open.
  v_ttl integer := least(greatest(coalesce(p_ttl_seconds, 180), 120), 600);
  v_now timestamptz := pg_catalog.now();
begin
  if p_holder is null or length(btrim(p_holder)) = 0 then
    return false;
  end if;
  -- Update first so a held, unexpired lease matches zero rows. Two callers
  -- racing to create the row: one insert wins, the other conflicts and
  -- returns false instead of both observing an empty table.
  update public.aiflow_screenshot_retention
  set holder = p_holder,
      expires_at = v_now + make_interval(secs => v_ttl),
      updated_at = v_now
  where id = 'sweep-lease'
    and (expires_at is null or expires_at <= v_now or holder = p_holder);
  if found then
    return true;
  end if;
  insert into public.aiflow_screenshot_retention (id, holder, expires_at, updated_at)
  values ('sweep-lease', p_holder, v_now + make_interval(secs => v_ttl), v_now)
  on conflict (id) do nothing;
  return found;
end;
$$;

create or replace function public.release_aiflow_screenshot_sweep_lease(p_holder text)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  update public.aiflow_screenshot_retention
  set expires_at = pg_catalog.now(),
      updated_at = pg_catalog.now()
  where id = 'sweep-lease'
    and holder = p_holder;
end;
$$;

revoke all on function public.try_acquire_aiflow_screenshot_sweep_lease(text, integer) from public;
revoke all on function public.try_acquire_aiflow_screenshot_sweep_lease(text, integer) from anon;
revoke all on function public.try_acquire_aiflow_screenshot_sweep_lease(text, integer) from authenticated;
revoke all on function public.release_aiflow_screenshot_sweep_lease(text) from public;
revoke all on function public.release_aiflow_screenshot_sweep_lease(text) from anon;
revoke all on function public.release_aiflow_screenshot_sweep_lease(text) from authenticated;

grant execute on function public.try_acquire_aiflow_screenshot_sweep_lease(text, integer) to service_role;
grant execute on function public.release_aiflow_screenshot_sweep_lease(text) to service_role;

comment on function public.try_acquire_aiflow_screenshot_sweep_lease(text, integer) is
  'Takes the aiflow screenshot sweep lease when it is free or expired. False when another holder still owns it.';

comment on function public.release_aiflow_screenshot_sweep_lease(text) is
  'Ends the aiflow screenshot sweep lease when the caller is the holder. Does not clear resume_prefix.';

create or replace function public.save_aiflow_screenshot_sweep_cursor(p_holder text, p_prefix text)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if p_holder is null or length(btrim(p_holder)) = 0 then
    return false;
  end if;
  update public.aiflow_screenshot_retention
  set resume_prefix = nullif(p_prefix, ''),
      updated_at = pg_catalog.now()
  where id = 'sweep-lease'
    and holder = p_holder
    and expires_at > pg_catalog.now();
  return found;
end;
$$;

revoke all on function public.save_aiflow_screenshot_sweep_cursor(text, text) from public;
revoke all on function public.save_aiflow_screenshot_sweep_cursor(text, text) from anon;
revoke all on function public.save_aiflow_screenshot_sweep_cursor(text, text) from authenticated;
grant execute on function public.save_aiflow_screenshot_sweep_cursor(text, text) to service_role;

comment on function public.save_aiflow_screenshot_sweep_cursor(text, text) is
  'Stores the screenshot sweep cursor only when p_holder still owns an unexpired lease. Empty p_prefix clears it. A stale runner updates zero rows.';
