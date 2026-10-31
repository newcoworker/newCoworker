---
name: aiflow-queue-health
description: Stuck AiFlow queues and calendar precheck bursts page once through system logs and owner alerts
metadata:
  node_type: memory
  type: project
  originSessionId: aiflow-queue-health
---

`aiflow-queue-health` runs every five minutes. A business is stuck when its oldest claimable queued AiFlow run (`status = queued`, `earliest_claim_at` null or already due) is more than 15 minutes past that claim time. Calendar precheck warns (`ai_flow_booking_precheck_calendar_hold`, level warn) page when a business has 10 or more in the last hour.

The alert is a `system_logs` error (`aiflow_queue_stuck` or `aiflow_calendar_precheck_burst`) plus `dispatchUrgentNotification`. A later sweep does not page again while that incident's latest log is the error. When the condition ends, an info clear log closes it. KYP Ads (`056034a7-e84c-444d-8d15-747eeb1fa899`) passes `emailAndDashboardOnly` so the page is email and the dashboard.

The predicates are `ai_flow_stuck_queues`, `ai_flow_calendar_precheck_bursts`, and `ai_flow_health_incident_state`.
