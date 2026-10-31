---
name: aiflow-queue-health
description: Stuck AiFlow queues and calendar precheck bursts page once through system logs and owner alerts
metadata:
  node_type: memory
  type: project
  originSessionId: aiflow-queue-health
---

`aiflow-queue-health` runs every five minutes. A business is stuck when its oldest claimable queued AiFlow run has been ready for more than 15 minutes. Ready means `status = queued`, `claimed_at` is null, and the claimable instant is more than 15 minutes ago. That instant is `ai_flow_run_claimable_at(earliest_claim_at, queued_since)`: the later of `queued_since` and `earliest_claim_at`. A future `earliest_claim_at` is not ready. Age never falls back to `created_at`.

`queued_since` is written by the before-row trigger `ai_flow_runs_stamp_queued_since`, not by each caller. It stamps on insert as queued, on every transition back to queued, and when a future hold is released. Moving a due time earlier while it stays in the past does not reset the clock. The stamp is cleared when the run leaves queued. An explicit null while the run stays queued is rewritten to now, so the check constraint is not violated.

The sweep re-reads the flagged runs with `ai_flow_runs_still_stuck` before it sends. The same business must be stuck on two sweeps. The first writes info `aiflow_queue_stuck_pending` and does not notify. That pending log counts only when it is newer than two sweep intervals (10 minutes) or names the same run. A page for a run that sits claimable lands about 20 to 25 minutes after it became claimable: the 15 minute threshold, then one more 5 minute sweep. After a clear, the same run stays quiet for 60 minutes unless its age is at least 30 minutes past the minutes on that alert. A different run is not muted. Calendar precheck warns (`ai_flow_booking_precheck_calendar_hold`, level warn) page when a business has 10 or more in the last hour. That path is unchanged.

`reclaim_stale_ai_flow_runs` resets `queued_since`, so a worker death never sits queued for 15 minutes. Thrown errors already stop at `MAX_ATTEMPTS`. `queue_reclaims` counts claimable returns from running, and the sweep pages at 3. A future hold does not count.

One sweep holds `ai_flow_queue_health_sweep` for 3 minutes, above the route limit of 60 seconds, and renews that lease before it sends. A skip while the lease is held is not an error. A session advisory lock does not span separate API calls. `queue_reclaims` resets when `current_step` advances, and reclaim age uses `last_reclaim_at`, never `created_at`. Same-run pending logs older than 60 minutes are not confirmation 1. The backfill sets `app.skip_row_triggers` so the revision and updated_at triggers return immediately. Do not set session_replication_role in a migration: the production migration role has rolsuper false and no parameter privilege, so that SET fails with 42501, and local CI is a superuser so it will not catch it. The stamp trigger stays on and keeps the explicit queued_since. The claimable index inlines the age expression. Measured 2026-10-31: 201 queued rows of 4144.

The alert is a `system_logs` error (`aiflow_queue_stuck` or `aiflow_calendar_precheck_burst`) plus `dispatchUrgentNotification`. A later sweep does not page again while that incident's latest log is the error. When the condition ends, an info clear log closes it. A pending observation that ends writes `aiflow_queue_stuck_pending_clear` and does not notify. KYP Ads (`056034a7-e84c-444d-8d15-747eeb1fa899`) passes `emailAndDashboardOnly` so the page is email and the dashboard.

The predicates are `ai_flow_stuck_queues`, `ai_flow_runs_still_stuck`, `ai_flow_calendar_precheck_bursts`, and `ai_flow_health_incident_state`. Constants in `src/lib/ai-flows/queue-health.ts`: `QUEUE_STUCK_AFTER_MS` (15 min), `QUEUE_STUCK_CONFIRMATIONS` (2), `QUEUE_PENDING_MAX_AGE_MS` (10 min), `QUEUE_STUCK_REALERT_COOLDOWN_MS` (60 min), `QUEUE_STUCK_SIGNIFICANT_GROWTH_MINUTES` (30), `QUEUE_RECLAIM_ALERT_AFTER` (3). The column add, the backfill, the constraint validation, and the index are separate migrations so the exclusive lock does not cover the scan. `CREATE INDEX CONCURRENTLY` cannot run under Supabase CLI 2.78.1.
