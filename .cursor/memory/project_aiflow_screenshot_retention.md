---
name: aiflow-screenshot-retention
description: Browse captures in aiflow-screenshots are deleted after 90 days by the daily data-retention sweep
metadata:
  node_type: memory
  type: project
  originSessionId: aiflow-screenshot-retention
---

Browse screenshots and page source live in the private bucket `aiflow-screenshots` under `{business_id}/{run_id}/`. Flat files are `step-N.jpg` and `step-N.html`. Debug captures nest at `step-N/attempt-K/action-M-before.jpg` (and `.html`) plus `manifest.json`. The sweep recurses those folders (depth limit 6 under the run) and deletes every old object there, any extension. Only `{uuid}/{uuid}/` prefixes are walked. Folder entries do not count toward the delete cap.

The cleanup is not its own cron. It runs inside the existing daily retention sweep: pg_cron `edge-data-retention-sweep` at 01:35 UTC, Edge `data-retention-sweep`, Next `POST /api/internal/data-retention-sweep`. The helper is `pruneAiFlowScreenshots` in `src/lib/ai-flows/screenshot-retention.ts`. The window is `AIFLOW_SCREENSHOT_RETENTION_DAYS` (90), the same length as the KG and AI-traffic prunes on that sweep, and it does not follow `businesses.data_retention_days`.

Deletes go through the Storage `list` and `remove` APIs. Do not delete rows from `storage.objects`. One run is capped (400 businesses, 2000 deletes, 60s) so it stays under the sweep's 150s ceiling and the 120s watchdog line. The response field `screenshotsNextPrefix` is stored on `cron_sweep_runs.summary`; the next night resumes after that business folder. Null means the pass finished and the next night starts over. A list or remove error on one business is recorded and the sweep continues.

The run investigate view (`listAiFlowRunSteps` plus `AiFlowRunsManager`) leaves the URL off when the object is gone and shows "Capture no longer available." An email attachment that points at this bucket becomes a null URL, which the emails pane already labels Unavailable.
