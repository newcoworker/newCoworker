/**
 * Internal, cron-triggered Prospecting sweep.
 *
 * Call chain: pg_cron → Edge `outreach-sweep` → this route.
 * Bearer: `Authorization: Bearer <INTERNAL_CRON_SECRET>`.
 *
 * Discovers, drafts, sends, and follows up for every business with
 * Prospecting switched on, see src/lib/outreach/sweep.ts.
 *
 * Optional POST JSON body `{ businessId }` scopes the pass to one tenant:
 * a per-tenant VPS worker posts its own BUSINESS_ID, while the central Edge
 * bridge posts `{}` and keeps the historical full-fleet pass during migration.
 * The bearer <redacted> the security boundary; this field is a scope, not an
 * authorization upgrade, and callers are our own bridges and workers.
 *
 * The scope fails closed, never open: only an absent/empty body, or an
 * object with no `businessId` key, means the full-fleet pass. A body that
 * is present but unparseable, not a JSON object, or carries a present-but-
 * invalid `businessId` (wrong type, empty, whitespace-only) is a 400, so a
 * worker that meant to scope itself can never silently sweep the fleet.
 * A lone snake_case `business_id` key is likewise a 400: it is almost
 * certainly a misspelled scope intent, not a fleet-wide request.
 */

import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, successResponse } from "@/lib/api-response";
import { withSweepRun } from "@/lib/cron/sweep-run";
import { logger } from "@/lib/logger";
import { processOutreachSweep } from "@/lib/outreach/sweep";

// 150 matches the chain's reachable budget: Supabase 504s the Edge bridge
// at 150s, and this sweep's worst run in the ledger's first full week was
// 17.0s (cron_sweep_runs, 2026-08-15). Declaring more only granted unused
// background time after the 504.
export const maxDuration = 150;
export const runtime = "nodejs";

async function runSweep(request: Request): Promise<Response> {
  if (!assertCronAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }

  // Scoped pass for a per-tenant VPS worker; absent means the central
  // full-fleet pass. Fail closed: only an absent/empty body, or an object
  // with no businessId key, means the fleet. Anything present-but-malformed
  // is a 400, never a silent widening to the fleet.
  let businessId: string | undefined;
  const rawBody = await request.text();
  if (rawBody.trim() !== "") {
    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return errorResponse("VALIDATION_ERROR", "Invalid JSON body", 400);
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      return errorResponse("VALIDATION_ERROR", "Expected a JSON object body", 400);
    }
    const scope = body as Record<string, unknown>;
    if ("business_id" in scope && !("businessId" in scope)) {
      return errorResponse(
        "VALIDATION_ERROR",
        "Unknown scope key business_id: use businessId",
        400
      );
    }
    if ("businessId" in scope) {
      const raw = scope.businessId;
      if (typeof raw !== "string" || raw.trim() === "") {
        return errorResponse(
          "VALIDATION_ERROR",
          "businessId must be a non-empty string",
          400
        );
      }
      businessId = raw.trim();
    }
  }

  const startedAt = Date.now();
  try {
    const result = await processOutreachSweep({ businessId });
    const durationMs = Date.now() - startedAt;
    // Quiet minutes (every business outside its window, nothing to draft) stay
    // unlogged; notes alone are not news.
    if (result.discovered || result.drafted || result.sent || result.nudged || result.errors.length) {
      logger.info("outreach-sweep: summary", { ...result, durationMs });
    }
    return successResponse({ ...result, durationMs });
  } catch (err) {
    logger.error("outreach-sweep: failed", {
      error: err instanceof Error ? err.message : String(err)
    });
    return errorResponse("INTERNAL_SERVER_ERROR", "Sweep failed", 500);
  }
}

// Every run lands in public.cron_sweep_runs; see src/lib/cron/sweep-run.ts.
export const POST = withSweepRun("outreach-sweep", runSweep);
