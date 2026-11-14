-- Latest-row lookups on cron_sweep_runs must not sort the ledger.
--
-- cron_sweep_run_evidence used to be DISTINCT ON (sweep) ORDER BY sweep,
-- finished_at DESC with WHERE source <> 'direct'. The index from
-- 20260822100702 is (sweep, source, finished_at desc). An inequality on
-- source sits in the middle of that key, so the planner cannot walk it in
-- finished_at order. It sorts every non-direct row in the window. On
-- 2026-11-10 the table held about 401,653 rows, that sort spilled to disk,
-- and the Data API role's statement_timeout (8 seconds) cancelled the
-- watchdog on 7 nights since 2026-10-31. A cancelled watchdog writes no
-- row, so those nights had no sweep alerting.
--
-- cron_sweep_runs_nondirect_latest_idx matches the predicate the watchdog
-- actually uses (source <> 'direct') and the order it needs (sweep, then
-- newest finished_at, then id). The rewritten evidence function is a loose
-- index scan: one index probe per sweep name, not a sort of the table. The
-- lookback is only a lower bound on finished_at, so a sweep's newest row is
-- either inside the window or the sweep has no row in the window at all.
-- Filtering after the probe returns the same rows as DISTINCT ON inside the
-- window, including the tie break on id when two rows share a finished_at.
--
-- Retention stays 30 days. That is the window chosen when the table was
-- created: long enough to debug a recent night and to cover the watchdog's
-- 8-day lookback, and short enough that the ledger cannot grow without
-- bound. The old cron command was one DELETE of every row older than 30
-- days. pg_cron runs that command inside a single transaction, so a timeout
-- rolls the whole delete back and a backlog never shrinks. A procedure
-- that COMMITs between batches is rejected with "invalid transaction
-- termination" for the same reason. The replacement deletes at most 5,000
-- rows per run and is scheduled hourly at minute 55. The fleet writes on
-- the order of 10k to 15k rows a day, so about 500 to 600 rows age out per
-- hour and one batch stays ahead. A backlog of about 400,000 rows drains
-- in about 80 runs (a bit over 3 days). Each transaction locks only the
-- rows it deletes.
--
-- Minute 55 is the same offset the daily job used, clear of the */5 sweeps
-- and of the :07 hourly job. It now repeats every hour because one daily
-- batch of 5,000 cannot keep up with a day's inserts.
--
-- CREATE INDEX CONCURRENTLY cannot run here. Supabase CLI applies each
-- migration file inside a transaction, and the database rejects
-- CONCURRENTLY in that block. A regular build is the form that applies on
-- db push and on supabase start. On a few hundred thousand rows the build
-- holds a share lock for seconds, which pauses inserts. recordSweepRun
-- swallows an insert failure rather than failing the sweep.

set local statement_timeout = '120s';

create index if not exists cron_sweep_runs_nondirect_latest_idx
  on public.cron_sweep_runs (sweep, finished_at desc, id desc)
  where source <> 'direct';

comment on index public.cron_sweep_runs_nondirect_latest_idx is
  'Latest non-direct row per sweep. WHERE source <> ''direct'' cannot use (sweep, source, finished_at) in finished_at order, and that sort spilled past the Data API 8s statement timeout.';

create or replace function public.cron_sweep_run_evidence(since_minutes integer)
returns table (
  sweep text,
  finished_at timestamptz,
  duration_ms integer,
  ok boolean,
  error_count integer,
  errors jsonb
)
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  with recursive latest as (
    (
      select r.sweep, r.finished_at, r.duration_ms, r.ok, r.error_count, r.errors
      from public.cron_sweep_runs r
      where r.source <> 'direct'
      order by r.sweep, r.finished_at desc, r.id desc
      limit 1
    )
    union all
    (
      select n.sweep, n.finished_at, n.duration_ms, n.ok, n.error_count, n.errors
      from latest l
      cross join lateral (
        select r.sweep, r.finished_at, r.duration_ms, r.ok, r.error_count, r.errors
        from public.cron_sweep_runs r
        where r.source <> 'direct'
          and r.sweep > l.sweep
        order by r.sweep, r.finished_at desc, r.id desc
        limit 1
      ) n
    )
  )
  select l.sweep, l.finished_at, l.duration_ms, l.ok, l.error_count, l.errors
  from latest l
  where l.finished_at > now() - make_interval(mins => greatest(since_minutes, 1))
  union
  (
    select r.sweep, r.finished_at, r.duration_ms, r.ok, r.error_count, r.errors
    from public.cron_sweep_runs r
    where r.source <> 'direct'
      and r.finished_at > now() - make_interval(mins => greatest(since_minutes, 1))
      and (r.ok = false or r.error_count > 0)
    order by r.finished_at desc
    limit 200
  );
$$;

revoke execute on function public.cron_sweep_run_evidence(integer) from public;
grant execute on function public.cron_sweep_run_evidence(integer) to service_role;

comment on function public.cron_sweep_run_evidence(integer) is
  'Watchdog evidence: newest non-direct row per sweep inside the lookback, plus up to 200 failing rows. The newest-row half probes cron_sweep_runs_nondirect_latest_idx once per sweep.';

-- One committed batch. The 5,000 cap is the largest delete this function
-- will run, including when a caller passes a bigger p_limit, so a manual
-- catch-up cannot recreate the unbounded delete.
create or replace function public.cron_sweep_runs_prune_batch(p_limit integer default 5000)
returns integer
language plpgsql
volatile
security definer
set search_path = pg_catalog, public
as $$
declare
  lim integer;
  n integer;
begin
  lim := least(greatest(coalesce(p_limit, 5000), 1), 5000);
  with doomed as materialized (
    select id
    from public.cron_sweep_runs
    where finished_at < now() - interval '30 days'
    order by finished_at
    limit lim
    for update skip locked
  )
  delete from public.cron_sweep_runs as c
  using doomed as d
  where c.id = d.id;
  get diagnostics n = row_count;
  return n;
end;
$$;

revoke all on function public.cron_sweep_runs_prune_batch(integer) from public;
grant execute on function public.cron_sweep_runs_prune_batch(integer) to service_role;

comment on function public.cron_sweep_runs_prune_batch(integer) is
  'Deletes at most 5,000 cron_sweep_runs rows older than 30 days. Hourly pg_cron job cron-sweep-runs-prune calls it once per run.';

do
$unschedule$
begin
  perform cron.unschedule('cron-sweep-runs-prune')
  where exists (select 1 from cron.job where jobname = 'cron-sweep-runs-prune');
end
$unschedule$;

select cron.schedule(
  'cron-sweep-runs-prune',
  '55 * * * *',
  $$ select public.cron_sweep_runs_prune_batch(); $$
);
