/**
 * Internal, cron-triggered knowledge-contradiction sweep.
 *
 * Call chain: pg_cron → Edge `knowledge-contradiction-sweep` → this route.
 * Bearer: `Authorization: Bearer <INTERNAL_CRON_SECRET>`.
 *
 * Scans every tenant's identity/soul/memory, memory facts, flow step text,
 * and the last 14 days of outbound messages for conflicting business facts
 * (the KYP $100/week vs $200/week case), stores new conflicts, alerts the
 * owner once per new conflict, and re-syncs the vault so the AI holds off
 * quoting the disputed fact until the owner settles it.
 */

import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, successResponse } from "@/lib/api-response";
import { withSweepRun } from "@/lib/cron/sweep-run";
import { logger } from "@/lib/logger";
import { scanAllBusinesses } from "@/lib/knowledge-contradictions/scan";

// 150 matches the chain's reachable budget: Supabase 504s the Edge bridge
// at 150s. Declaring more only grants unused background time after the 504.
export const maxDuration = 150;
export const runtime = "nodejs";

async function runSweep(request: Request): Promise<Response> {
  if (!assertCronAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }

  const startedAt = Date.now();
  try {
    const result = await scanAllBusinesses();
    const durationMs = Date.now() - startedAt;
    logger.info("knowledge-contradiction-sweep: summary", { ...result, durationMs });
    return successResponse({ ...result, durationMs });
  } catch (err) {
    logger.error("knowledge-contradiction-sweep: failed", {
      error: err instanceof Error ? err.message : String(err)
    });
    return errorResponse("INTERNAL_SERVER_ERROR", "Sweep failed", 500);
  }
}

// Every run lands in public.cron_sweep_runs; see src/lib/cron/sweep-run.ts.
export const POST = withSweepRun("knowledge-contradiction-sweep", runSweep);
