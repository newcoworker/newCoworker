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

Deletes go through the Storage `list` and `remove` APIs. Do not delete rows from `storage.objects`. One run is capped (400 businesses, 2000 deletes). The route passes a deadline 110s after its own start, so the tenant content prune that already ran counts, and the handler still writes `cron_sweep_runs` under the 150s ceiling. Each prefix is listed in one forward pass. When a business does not finish (budget or delete cap), `screenshotsNextPrefix` is that business, and the next night starts after it so later businesses still run. Null means the root walk finished. A business that never finishes is retried on the next full pass, after the cursor wraps. The resume read is the latest `cron_sweep_runs` row for this sweep with `ok = true` whose summary has the `screenshotsNextPrefix` key. A failed run stores `{}` and must not wipe the cursor. A success from before the key existed means start at the beginning. A list or remove error on one business is recorded as `aiflow-screenshots:<uuid>` (bucket name alone when the platform list fails) and the sweep continues. Folders past the depth limit are not counted as kept.

An emailed browse capture is copied into `email-attachments` under `{business_id}/flow-screenshot/...` at send time (`stageEmailedScreenshot`), and `email_log.attachments` stores that path. The copy helper refuses a source whose first segment is not that business id, so a row cannot write another tenant's prefix. Rows written before that copy are rewritten by `scripts/oneshot/copy-emailed-aiflow-screenshots.ts` (dry-run by default, ledger on `--apply`, not run by CI). Until that rewrite, the sweep skips any object `email_log` still names (`screenshotRetainedForEmail`), including vps box rows. If the reference scan does not finish, the sweep deletes nothing. A foreign path on a row is not copied and does not shield the other tenant's object.

The run investigate view (`listAiFlowRunSteps` plus `AiFlowRunsManager`) leaves the URL off when the object is gone and shows "Capture no longer available." The emails pane signs whatever bucket the row names. After the copy, that is `email-attachments`, so the 90-day screenshot delete does not remove the email's bytes.
