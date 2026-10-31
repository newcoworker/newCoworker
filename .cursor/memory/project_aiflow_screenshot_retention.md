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

Deletes go through the Storage `list` and `remove` APIs. Do not delete rows from `storage.objects`. One run is capped (400 businesses, 2000 deletes, 8000 list calls, 500 remove calls). The route passes a deadline 110s after its own start, so the tenant content prune that already ran counts, and the handler still writes `cron_sweep_runs` under the 150s ceiling. Each prefix is listed in one forward pass. Null means the root walk finished. The resume cursor is `resume_prefix` on `aiflow_screenshot_retention` id `sweep-lease`, written by `save_aiflow_screenshot_sweep_cursor` only while that holder still owns an unexpired lease. A summary row in `cron_sweep_runs` does not move it. An empty prefix means start at the beginning. A list or remove error on one business is recorded as `aiflow-screenshots:<uuid>` (bucket name alone when the platform list fails) and the sweep continues. Folders past the depth limit are not counted as kept. A lease (`try_acquire_aiflow_screenshot_sweep_lease`, 180s) stops a second run from deleting or replacing the cursor.

An emailed browse capture is copied into `email-attachments` under `{business_id}/flow-screenshot/...` at send time (`resolveFlowEmailScreenshot`), and `email_log.attachments` stores that path. A missing source is a terminal send failure. A copy failure throws and the message is not sent. The copy helper refuses a source whose first segment is not that business id.

The sweep deletes nothing until `aiflow_screenshot_retention` id `emailed-screenshot-backfill` has `completed_at`. The nightly route copies a bounded batch under the same lease and budget and writes that marker only when a fresh keyset scan finds zero screenshot references, zero excluded businesses, and this run had zero missing sources and zero failures. Historical checkpoint counts are not added in. `scripts/oneshot/copy-emailed-aiflow-screenshots.ts` is an optional accelerator of the same helper. It checkpoints `checkpoint_id` so a later run resumes. Merge does not run the script. After the marker exists, the sweep still skips any object `email_log` names. `pruneAiFlowScreenshots` itself refuses when the marker is absent. Authenticated reads of the table are Data API 42501 (no grant), not an empty RLS result. One vps box that fails to read excludes only that business for the night. The central scan is `id > last_id` plus `attachments @>`, backed by `email_log_attachments_path_ops_idx`. A second sweep cannot run while `try_acquire_aiflow_screenshot_sweep_lease` is held (ttl 180s, service_role only).

`screenshotsNextPrefix` is `businessId`, `businessId/runId` (start at that run), or `businessId/>runId` (start after that run). A cut-off business resumes at that run instead of at its first run. List and remove calls are capped per run (`maxListCalls`, `maxRemoveCalls`) along with the delete cap and the 110s deadline.

The run investigate view (`listAiFlowRunSteps` plus `AiFlowRunsManager`) leaves the URL off when the object is gone and shows "Capture no longer available." The emails pane signs whatever bucket the row names. After the copy, that is `email-attachments`, so the 90-day screenshot delete does not remove the email's bytes.
