/**
 * Internal, cron-triggered usage-pack auto-reload sweep.
 *
 * Call chain: pg_cron -> Edge `usage-pack-auto-reload-sweep` -> this route.
 * Bearer: `Authorization: Bearer <INTERNAL_CRON_SECRET>`.
 *
 * Lives in the Next app rather than the edge function because the balance
 * math needs contracts that only exist here (the tier-and-env chat base cap,
 * the Mexico SMS clamp) and the charge needs the Stripe Node SDK.
 */

import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, successResponse } from "@/lib/api-response";
import { withSweepRun } from "@/lib/cron/sweep-run";
import { logger } from "@/lib/logger";
import { sweepUsagePackAutoReloads } from "@/lib/billing/auto-reload-sweep";

// 150 matches the chain's reachable budget: Supabase 504s the Edge bridge
// at 150s, and this sweep's worst run in the ledger's first full week was
// 1.5s (cron_sweep_runs, 2026-08-15). Declaring more only granted unused
// background time after the 504.
export const maxDuration = 150;
export const runtime = "nodejs";

async function runSweep(request: Request): Promise<Response> {
  if (!assertCronAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }

  // Two jobs hit this route. `?mode=flagged` runs every minute over only the
  // rules a consume path stamped; anything else is the 15 minute full rescan.
  // Unrecognised values fall back to the full scan, which is the safe default:
  // it can only do more work, never less.
  const mode = new URL(request.url).searchParams.get("mode") === "flagged" ? "flagged" : "full";

  const startedAt = Date.now();
  try {
    const result = await sweepUsagePackAutoReloads({ mode });
    const durationMs = Date.now() - startedAt;
    logger.info("usage-pack-auto-reload-sweep: summary", { ...result, mode, durationMs });
    // A per-tenant throw used to come back HTTP 200 with ok:true and an
    // errors array. That shape is not ACTION REQUIRED, and the watchdog
    // only reads the latest row. Flagged and full scans share this sweep
    // name, and the fast query clears its stamp before the work runs, so
    // the next minute's empty tick used to record ok over the crash.
    // Failing here writes ok:false. The sweep also puts the rule back on
    // the fast queue, so the next minute hits the same tenant until the
    // throw stops. A throw after the claim is in flight, and the fast
    // query skips that row, so a later tick can still record ok. The
    // watchdog treats a not-ok run inside this sweep's gap as failed
    // even when the newest row is ok. The claim is idempotent, so a
    // later tick cannot double-charge.
    if (result.errors.length > 0) {
      const first = result.errors[0];
      return errorResponse(
        "INTERNAL_SERVER_ERROR",
        `${result.errors.length} candidate error(s). ${first.category} ${first.businessId}: ${first.message}`,
        500
      );
    }
    return successResponse({ ...result, mode, durationMs });
  } catch (err) {
    logger.error("usage-pack-auto-reload-sweep: failed", {
      error: err instanceof Error ? err.message : String(err)
    });
    return errorResponse("INTERNAL_SERVER_ERROR", "Sweep failed", 500);
  }
}

// Every run lands in public.cron_sweep_runs; see src/lib/cron/sweep-run.ts.
export const POST = withSweepRun("usage-pack-auto-reload-sweep", runSweep);
