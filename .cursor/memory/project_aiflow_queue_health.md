---
name: aiflow-queue-health
description: Stuck AiFlow queues and calendar precheck bursts page once through system logs and owner alerts
metadata:
  node_type: memory
  type: project
  originSessionId: aiflow-queue-health
---

`aiflow-queue-health` runs every five minutes. A business is stuck when its oldest claimable queued AiFlow run has been ready for more than 15 minutes. Ready means `status = queued`, `claimed_at` is null, and the claimable instant is more than 15 minutes ago. That instant is `ai_flow_run_claimable_at(earliest_claim_at, queued_since)`: the later of `queued_since` and `earliest_claim_at`. A future `earliest_claim_at` is not ready. Age never falls back to `created_at`.

`queued_since` is written by the before-row trigger `ai_flow_runs_stamp_queued_since`, not by each caller. It stamps on insert as queued, on every transition back to queued, and when a claim-time change would otherwise make the run look older (a future hold cleared back to an old stamp). Rewriting an already-due claim time does not reset the clock.

The sweep re-reads the flagged runs with `ai_flow_runs_still_stuck` before it sends. The same business must be stuck on two sweeps: the first writes info `aiflow_queue_stuck_pending` and does not notify. After a clear, a new alert waits 60 minutes unless the age is at least 30 minutes past the minutes stored on the last `aiflow_queue_stuck` log. Calendar precheck warns (`ai_flow_booking_precheck_calendar_hold`, level warn) page when a business has 10 or more in the last hour. That path is unchanged.

The alert is a `system_logs` error (`aiflow_queue_stuck` or `aiflow_calendar_precheck_burst`) plus `dispatchUrgentNotification`. A later sweep does not page again while that incident's latest log is the error. When the condition ends, an info clear log closes it. A pending observation that ends writes `aiflow_queue_stuck_pending_clear` and does not notify. KYP Ads (`056034a7-e84c-444d-8d15-747eeb1fa899`) passes `emailAndDashboardOnly` so the page is email and the dashboard.

The predicates are `ai_flow_stuck_queues`, `ai_flow_runs_still_stuck`, `ai_flow_calendar_precheck_bursts`, and `ai_flow_health_incident_state`. Constants live in `src/lib/ai-flows/queue-health.ts`: `QUEUE_STUCK_AFTER_MS`, `QUEUE_STUCK_CONFIRMATIONS`, `QUEUE_STUCK_REALERT_COOLDOWN_MS`, `QUEUE_STUCK_SIGNIFICANT_GROWTH_MINUTES`.
