/**
 * Internal VPS worker fallback sweeper endpoint.
 *
 * Call chain: pg_cron -> Edge `vps-worker-fallback-sweep` -> this route
 * (every 2 minutes). Bearer: `Authorization: Bearer <INTERNAL_CRON_SECRET>`.
 *
 * Flips fallback_active flags and logs transitions for stale VPS worker
 * heartbeats; it never executes runs itself. See
 * src/lib/vps/worker-heartbeat.ts for the flag contract.
 */

import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, successResponse } from "@/lib/api-response";
import { withSweepRun } from "@/lib/cron/sweep-run";
import { runVpsWorkerFallbackSweep } from "@/lib/vps/worker-heartbeat";
import { logger } from "@/lib/logger";

export const maxDuration = 120;
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function runSweep(request: Request): Promise<Response> {
  if (!assertCronAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }

  const startedAt = Date.now();
  const summary = await runVpsWorkerFallbackSweep();
  const durationMs = Date.now() - startedAt;

  if (summary.activated > 0 || summary.deactivated > 0) {
    logger.info("vps-worker-fallback: summary", { ...summary, durationMs });
  }
  return successResponse({ ...summary, durationMs });
}

// Every run lands in public.cron_sweep_runs; see src/lib/cron/sweep-run.ts.
export const POST = withSweepRun("vps-worker-fallback-sweep", runSweep);
