/**
 * POST /api/internal/setmore-ical-sweep
 *
 * pg_cron -> Edge `setmore-ical-sweep` -> this route.
 * Bearer: `Authorization: Bearer <INTERNAL_CRON_SECRET>`.
 *
 * Refreshes due Setmore iCal feeds. 60s matches the Edge bridge. Slot
 * search reads the stored blocks and does not wait on this sweep.
 */
import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, successResponse } from "@/lib/api-response";
import { withSweepRun } from "@/lib/cron/sweep-run";
import { logger } from "@/lib/logger";
import { refreshDueSetmoreFeeds } from "@/lib/setmore/refresh";

export const maxDuration = 60;
export const runtime = "nodejs";

async function runSweep(request: Request): Promise<Response> {
  if (!assertCronAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }
  const startedAt = Date.now();
  try {
    const result = await refreshDueSetmoreFeeds();
    const durationMs = Date.now() - startedAt;
    logger.info("setmore-ical-sweep: summary", {
      checked: result.checked,
      refreshed: result.refreshed,
      errors: result.errors.length,
      durationMs
    });
    return successResponse({ ...result, durationMs, sweep: "setmore-ical-sweep" });
  } catch (err) {
    logger.error("setmore-ical-sweep: failed", {
      error: err instanceof Error ? err.message : String(err)
    });
    return errorResponse("INTERNAL_SERVER_ERROR", "Sweep failed", 500);
  }
}

export const POST = withSweepRun("setmore-ical-sweep", runSweep);
