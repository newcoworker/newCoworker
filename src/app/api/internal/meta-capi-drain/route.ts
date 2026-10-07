/**
 * Internal Meta Conversion Leads drain endpoint.
 *
 * Call chain: pg_cron → Edge `meta-capi-drain` → this route (per-minute).
 * Bearer: `Authorization: Bearer <INTERNAL_CRON_SECRET>`.
 *
 * Drains a bounded, per-tenant-fair batch of due meta_capi_events rows
 * via drainMetaCapiEvents (identifier resolution → Conversions API upload
 * → terminal-state bookkeeping). Connections that are not CAPI-ready are
 * not claimed, so they cannot fill the batch.
 */

import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, successResponse } from "@/lib/api-response";
import { withSweepRun } from "@/lib/cron/sweep-run";
import { drainMetaCapiEvents } from "@/lib/meta/capi-drain";
import { logger } from "@/lib/logger";

// A batch of 50 uploads at ~1s of Graph latency each needs headroom.
export const maxDuration = 120;
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function runSweep(request: Request): Promise<Response> {
  if (!assertCronAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }

  const startedAt = Date.now();
  const summary = await drainMetaCapiEvents();
  const durationMs = Date.now() - startedAt;

  if (summary.claimed > 0) {
    logger.info("meta-capi-drain: summary", { ...summary, durationMs });
  }
  return successResponse({ ...summary, durationMs });
}

// Every run lands in public.cron_sweep_runs; see src/lib/cron/sweep-run.ts.
export const POST = withSweepRun("meta-capi-drain", runSweep);
