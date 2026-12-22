-- Failing-row lookups on cron_sweep_runs must not walk the lookback.
--
-- cron_sweep_run_evidence returns the newest non-direct row per sweep, UNION
-- up to 200 failing rows:
--
--   WHERE source <> 'direct'
--     AND finished_at > now() - make_interval(...)
--     AND (ok = false OR error_count > 0)
--   ORDER BY finished_at DESC
--   LIMIT 200
--
-- The latest-row half already probes cron_sweep_runs_nondirect_latest_idx.
-- The failing half had no matching partial index. On 2026-12-22 the table
-- held about 432,186 rows, the 8-day lookback held about 115,510, and only
-- 6 of those were failures. EXPLAIN ANALYZE of the RPC took 10,776 ms.
-- The Data API role's statement_timeout (8 seconds) cancelled the watchdog
-- on 6 of the 7 nights from 2026-12-16 through 2026-12-22. A cancelled
-- watchdog writes DB_ERROR "Could not read the sweep run ledger", so those
-- nights had no sweep alerting.
--
-- cron_sweep_runs_nondirect_failures_idx matches that predicate and the
-- newest-first order, so the failing half reads the failures themselves
-- instead of filtering every recent row. UNION stays UNION: a failing row
-- that is also the latest row for its sweep would otherwise appear twice.
--
-- CREATE INDEX CONCURRENTLY cannot run here. Supabase CLI applies each
-- migration file inside a transaction, and the database rejects
-- CONCURRENTLY in that block. A regular build is the form that applies on
-- db push and on supabase start. On a few hundred thousand rows the build
-- holds a share lock for seconds, which pauses inserts. recordSweepRun
-- swallows an insert failure rather than failing the sweep.

set local statement_timeout = '120s';

create index if not exists cron_sweep_runs_nondirect_failures_idx
  on public.cron_sweep_runs (finished_at desc)
  where source <> 'direct'
    and (ok = false or error_count > 0);

comment on index public.cron_sweep_runs_nondirect_failures_idx is
  'Failing non-direct cron_sweep_runs rows, newest first. Without this partial index the watchdog evidence RPC walked the 8-day lookback and hit the Data API 8s statement timeout.';
