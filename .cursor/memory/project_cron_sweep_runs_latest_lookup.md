---
name: cron-sweep-runs-latest-lookup
description: "Latest non-direct cron_sweep_runs row must probe cron_sweep_runs_nondirect_latest_idx. The (sweep, source, finished_at) index cannot order that lookup, and the sort spills past the Data API 8s timeout."
metadata:
  node_type: memory
  type: project
---

`cron_sweep_run_evidence` is the watchdog's latest-row read. It used to be
`DISTINCT ON (sweep) ORDER BY sweep, finished_at DESC` with
`WHERE source <> 'direct'`. The original index is
`(sweep, source, finished_at desc)`. The inequality on `source` sits in the
middle of that key, so the planner sorts the window. On 2026-11-10 the table
held about 401,653 rows, the sort spilled to disk, and the Data API role's
8 second `statement_timeout` cancelled the watchdog on 7 nights since
2026-10-31. Those nights wrote no watchdog row, so there was no sweep
alerting.

The lookup is a loose index scan on `cron_sweep_runs_nondirect_latest_idx`
`(sweep, finished_at desc, id desc) WHERE source <> 'direct'`: one probe per
sweep name. The 8-day lookback is only a lower bound on `finished_at`, so
taking the newest row and then dropping sweeps outside the window matches
`DISTINCT ON` inside the window. The other two watchdog reads are `LIMIT 1`
(oldest `finished_at`, and yesterday's own summary). They have to stay
`LIMIT 1` with the source filter.

Retention is 30 days. `cron_sweep_runs_prune_batch` deletes at most 5,000
rows per call, and `cron-sweep-runs-prune` runs it hourly at :55. pg_cron
runs the command in one transaction, so a loop that tries to `COMMIT`
between batches fails, and one unbounded `DELETE` rolls back entirely on
timeout. A day's inserts are about 10k to 15k rows, so one hourly batch
stays ahead, and a few-hundred-thousand backlog drains across later hours.

**How to apply:** any new latest-row read on this table needs the partial
index (or the same loose scan), not `ORDER BY finished_at` over a
`source <> 'direct'` filter that the `(sweep, source, finished_at)` index
cannot satisfy. Do not raise the API statement timeout to hide the sort.
The regression is `tests/worker-integration/cron-sweep-runs-latest-index.itest.ts`.
