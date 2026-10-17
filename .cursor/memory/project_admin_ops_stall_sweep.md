---
name: admin-ops-stall-sweep
description: Lost admin-ops chain kicks are re-sent by a one-minute sweep. The worker lease still owns the row.
metadata:
  type: project
---

# Admin ops stall sweep

`/api/internal/admin-ops-worker` runs one box inside `after()`, saves the row with `lease_until` null, then makes one HTTP call to start the next box. A lost call leaves `status = running` and nobody retries it. Job `784a7af5` sat at step 4/6 for 30 minutes on 2026-10-17 with `lease_until` and `inflight_index` null.

`admin-ops-stall-sweep` runs every minute (pg_cron `edge-admin-ops-stall-sweep` to the Edge bridge to `POST /api/internal/admin-ops-stall-sweep`). It re-sends `kickAdminOpsWorker` for rows with `status = running`, a null or expired lease, and `updated_at` at least 2 minutes old. It does not run a step. `recordAdminOpsStallKick` increments `stall_kicks` only while that snapshot is still the row, and it does not take the worker lease. The worker's `claimAdminOpsJob` is still what owns the box. A second kick while a lease is held comes back busy.

`stall_kicks` is not in the worker save patch, so the next box does not wipe the count. The ops mail (`sendOpsAdminOpsStallEmail`) goes out once, when the count passes 3, and `stall_alerted_at` stops a repeat. The same run puts the line in `errors` so the sweep watchdog can see a job that is still stalling. The first three re-kicks are quiet.
