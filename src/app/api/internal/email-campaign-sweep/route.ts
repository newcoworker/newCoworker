/**
 * Internal, cron-triggered email-campaign sender.
 *
 * Call chain: pg_cron → Edge `email-campaign-sweep` → this route.
 * Bearer: `Authorization: Bearer <INTERNAL_CRON_SECRET>`.
 *
 * Promotes due scheduled campaigns (snapshotting their audiences) and
 * drains each sending campaign's pending recipients in bounded batches,
 * see src/lib/campaigns/send.ts.
 */

import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, successResponse } from "@/lib/api-response";
import { withSweepRun } from "@/lib/cron/sweep-run";
import { logger } from "@/lib/logger";
import { processCampaignSweep } from "@/lib/campaigns/send";

// 150 matches the chain's reachable budget: Supabase 504s the Edge bridge
// at 150s, and this sweep's worst run in the ledger's first full week was
// 9.0s (cron_sweep_runs, 2026-08-15). Declaring more only granted unused
// background time after the 504.
export const maxDuration = 150;
export const runtime = "nodejs";

async function runSweep(request: Request): Promise<Response> {
  if (!assertCronAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }

  // Optional per-tenant scope: a VPS worker posts { businessId } so its
  // sweep only touches its own campaigns. The central pg_cron bridge
  // posts {} (no businessId = all businesses). A present-but-malformed
  // businessId is a 400, never a silent fleet-wide pass: a worker that
  // meant to scope itself must not accidentally sweep every tenant.
  // Only a cleanly absent businessId (empty body, a JSON null body, or
  // an object without the businessId key) means the central
  // all-businesses sweep. A non-empty body that is not parseable JSON,
  // is not a JSON object, or carries a non-string or blank businessId
  // is a 400.
  let businessId: string | null = null;
  const rawBody = await request.text();
  if (rawBody.trim() !== "") {
    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return errorResponse("VALIDATION_ERROR", "Invalid JSON body", 400);
    }
    if (body === null) {
      businessId = null;
    } else if (typeof body !== "object" || Array.isArray(body)) {
      return errorResponse("VALIDATION_ERROR", "Expected a JSON object body", 400);
    } else if ("businessId" in body) {
      const raw = (body as { businessId?: unknown }).businessId;
      if (typeof raw !== "string" || raw.trim() === "") {
        return errorResponse("VALIDATION_ERROR", "businessId must be a non-empty string", 400);
      }
      businessId = raw.trim();
    }
  }

  const startedAt = Date.now();
  try {
    const result = await processCampaignSweep({ businessId });
    const durationMs = Date.now() - startedAt;
    // Quiet minutes (nothing due, nothing sending) stay unlogged.
    if (result.promoted || result.sent || result.failed || result.completed || result.errors.length) {
      logger.info("email-campaign-sweep: summary", { ...result, durationMs });
    }
    return successResponse({ ...result, durationMs });
  } catch (err) {
    logger.error("email-campaign-sweep: failed", {
      error: err instanceof Error ? err.message : String(err)
    });
    return errorResponse("INTERNAL_SERVER_ERROR", "Sweep failed", 500);
  }
}

// Every run lands in public.cron_sweep_runs; see src/lib/cron/sweep-run.ts.
export const POST = withSweepRun("email-campaign-sweep", runSweep);
