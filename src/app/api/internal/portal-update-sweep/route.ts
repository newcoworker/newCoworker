/**
 * Internal, cron-triggered partner-portal status update sweep.
 *
 * Call chain: pg_cron -> Edge `portal-update-sweep` -> this route.
 * Bearer: `Authorization: Bearer <INTERNAL_CRON_SECRET>`.
 *
 * Claims due portal_updates rows, posts each one to its partner portal
 * through the tenant's render sidecar, and writes the tags the transition
 * calls for, see supabase/functions/_shared/portal_updates.ts. A permanent
 * failure (login, dead action) dispatches an owner alert with the failure
 * screenshot path; transient failures retry with backoff inside the sweep.
 *
 * The render URL comes from AIFLOW_RENDER_URL_TEMPLATE (falling back to
 * AIFLOW_RENDER_URL for a static single-host setup) and may carry a
 * {businessId} placeholder, resolved per row by the shared module.
 */

import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, successResponse } from "@/lib/api-response";
import { withSweepRun } from "@/lib/cron/sweep-run";
import { logger } from "@/lib/logger";
import { dispatchUrgentNotification } from "@/lib/notifications/dispatch";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { runPortalUpdateSweep } from "../../../../../supabase/functions/_shared/portal_updates";

// 150 matches the chain's reachable budget: Supabase 504s the Edge bridge at
// 150s. The sweep itself is bounded (25 rows per run), so a longer
// declaration would only grant unused background time.
export const maxDuration = 150;
export const runtime = "nodejs";

async function runSweep(request: Request): Promise<Response> {
  if (!assertCronAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }

  const startedAt = Date.now();
  try {
    const db = await createSupabaseServiceClient();
    const renderUrl =
      (
        process.env.AIFLOW_RENDER_URL_TEMPLATE ??
        process.env.AIFLOW_RENDER_URL ??
        ""
      ).trim() || null;
    const result = await runPortalUpdateSweep(db, {
      nowMs: startedAt,
      renderUrl,
      renderToken: (process.env.AIFLOW_RENDER_TOKEN ?? "").trim()
    });
    const durationMs = Date.now() - startedAt;
    for (const failed of result.failed) {
      if (!failed.permanent) continue;
      await dispatchUrgentNotification({
        businessId: failed.businessId,
        summary: `Partner portal update failed${failed.firstName ? ` for ${failed.firstName}` : ""}: ${failed.reason}`,
        kind: "urgent_alert",
        payload: {
          row_id: failed.rowId,
          partner: failed.partner,
          reason: failed.reason,
          ...(failed.screenshotPath ? { screenshot_path: failed.screenshotPath } : {})
        },
        emailBody: `The partner portal status update for ${failed.firstName ?? "a lead"} could not be posted (${failed.reason}).${failed.screenshotPath ? ` The failure screenshot is stored at ${failed.screenshotPath}.` : ""} Fix the portal login or link, and the update will post on the next sweep.`,
        ctaPath: "/dashboard/aiflows/portal-updates",
        ctaLabel: "View pending portal updates"
      });
    }
    // Quiet runs (nothing claimed, nothing failed) stay unlogged.
    if (result.claimed || result.failed.length || result.tagErrors.length) {
      logger.info("portal-update-sweep: summary", { ...result, durationMs });
    }
    return successResponse({ ...result, durationMs });
  } catch (err) {
    logger.error("portal-update-sweep: failed", {
      error: err instanceof Error ? err.message : String(err)
    });
    return errorResponse("INTERNAL_SERVER_ERROR", "Sweep failed", 500);
  }
}

// Every run lands in public.cron_sweep_runs; see src/lib/cron/sweep-run.ts.
export const POST = withSweepRun("portal-update-sweep", runSweep);
