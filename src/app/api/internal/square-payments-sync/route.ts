/**
 * Internal, cron-triggered Square payments sync.
 *
 * Call chain: pg_cron -> Edge `square-payments-sync` -> this route.
 * Bearer: `Authorization: Bearer <INTERNAL_CRON_SECRET>`.
 *
 * Hourly: lists every payment (online checkout + in-person POS) on each
 * active Square connection into square_payments for the revenue card
 * (see src/lib/square/payments-sync.ts). Needs-reauth connections are
 * skipped; a grant without PAYMENTS_READ records insufficient_scopes
 * on the connection instead of failing the sweep.
 */

import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, successResponse } from "@/lib/api-response";
import { withSweepRun } from "@/lib/cron/sweep-run";
import { logger } from "@/lib/logger";
import { runSquarePaymentsSync } from "@/lib/square/payments-sync";

// Same ceiling as the other fleet sweeps: Supabase 504s the Edge bridge
// at 150s, and one connection is a handful of Square pages.
export const maxDuration = 150;
export const runtime = "nodejs";

async function runSweep(request: Request): Promise<Response> {
  if (!assertCronAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }

  const startedAt = Date.now();
  try {
    const result = await runSquarePaymentsSync();
    const durationMs = Date.now() - startedAt;
    logger.info("square-payments-sync: summary", { ...result, durationMs });
    return successResponse({ ...result, durationMs });
  } catch (err) {
    logger.error("square-payments-sync: failed", {
      error: err instanceof Error ? err.message : String(err)
    });
    return errorResponse("INTERNAL_SERVER_ERROR", "Square payments sync failed", 500);
  }
}

// Every run lands in public.cron_sweep_runs; see src/lib/cron/sweep-run.ts.
export const POST = withSweepRun("square-payments-sync", runSweep);
