/**
 * Internal Meta leadgen inbox drain.
 *
 * Call chain: pg_cron → Edge `meta-leadgen-drain` → this route (per-minute).
 * Bearer: `Authorization: Bearer <INTERNAL_CRON_SECRET>`.
 *
 * Retries pending and awaiting_reauth rows. A batch of two stays inside
 * the 15s Graph timeout times two, under the edge bridge's 55s budget.
 */

import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, successResponse } from "@/lib/api-response";
import { withSweepRun } from "@/lib/cron/sweep-run";
import { drainMetaLeadgenInbox } from "@/lib/meta/leadgen-inbox";
import { logger } from "@/lib/logger";

export const maxDuration = 60;
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function runSweep(request: Request): Promise<Response> {
  if (!assertCronAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }

  const startedAt = Date.now();
  const summary = await drainMetaLeadgenInbox();
  const durationMs = Date.now() - startedAt;

  if (summary.claimed > 0) {
    logger.info("meta-leadgen-drain: summary", { ...summary, durationMs });
  }
  return successResponse({ ...summary, durationMs });
}

export const POST = withSweepRun("meta-leadgen-drain", runSweep);
