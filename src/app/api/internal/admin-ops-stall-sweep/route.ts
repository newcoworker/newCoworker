/**
 * POST /api/internal/admin-ops-stall-sweep
 *
 * pg_cron -> Edge `admin-ops-stall-sweep` -> this route.
 * Bearer: `Authorization: Bearer <INTERNAL_CRON_SECRET>`.
 *
 * Re-sends the worker kick for admin_ops_jobs that are running, have a
 * free or expired lease, and have been quiet for about two minutes. It
 * does not run a box. The worker claim is still what owns the row.
 *
 * 60s matches the Edge bridge. Each kick returns 202. The box work stays
 * on the admin-ops worker, which has its own 1800s budget.
 */

import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, successResponse } from "@/lib/api-response";
import { withSweepRun } from "@/lib/cron/sweep-run";
import { logger } from "@/lib/logger";
import { sweepStalledAdminOps } from "@/lib/admin/ops-stall";
import {
  listRunningAdminOpsJobs,
  markAdminOpsStallAlerted,
  recordAdminOpsStallKick
} from "@/lib/admin/ops-jobs";
import { kickAdminOpsWorker } from "@/lib/admin/ops-kick";
import { sendOpsAdminOpsStallEmail } from "@/lib/email/ops-notify";

export const maxDuration = 60;
export const runtime = "nodejs";

async function runSweep(request: Request): Promise<Response> {
  if (!assertCronAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }
  const startedAt = Date.now();
  try {
    const result = await sweepStalledAdminOps({
      now: () => new Date(),
      listRunning: () => listRunningAdminOpsJobs(),
      recordStallKick: (job, now) =>
        recordAdminOpsStallKick(job.id, job.stallKicks, job.updatedAt, now),
      kick: async (jobId) => {
        const kicked = await kickAdminOpsWorker(jobId);
        return kicked.ok ? { ok: true, detail: "" } : { ok: false, detail: kicked.skipped };
      },
      alert: (job, kicks) =>
        sendOpsAdminOpsStallEmail({
          jobId: job.id,
          kind: job.kind,
          stepIndex: job.stepIndex,
          stepTotal: job.stepTotal,
          stallKicks: kicks,
          businessId: job.businessId
        }),
      markAlerted: (jobId, at) => markAdminOpsStallAlerted(jobId, at)
    });
    const durationMs = Date.now() - startedAt;
    logger.info("admin-ops-stall-sweep: summary", {
      considered: result.considered,
      kicked: result.kicked,
      skipped: result.skipped,
      alerted: result.alerted,
      errors: result.errors.length,
      durationMs
    });
    return successResponse({ ...result, durationMs, sweep: "admin-ops-stall-sweep" });
  } catch (err) {
    logger.error("admin-ops-stall-sweep: failed", {
      error: err instanceof Error ? err.message : String(err)
    });
    return errorResponse("INTERNAL_SERVER_ERROR", "Sweep failed", 500);
  }
}

export const POST = withSweepRun("admin-ops-stall-sweep", runSweep);
