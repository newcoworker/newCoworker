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
 *
 * The fleet sweep runs under a time budget (see scanAllBusinesses): when
 * a run stops with tenants unscanned, the resume position rides the run's
 * own cron_sweep_runs summary, and the next run picks those tenants up
 * from there instead of starting over or dropping them.
 */

import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, successResponse } from "@/lib/api-response";
import { withSweepRun } from "@/lib/cron/sweep-run";
import { logger } from "@/lib/logger";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { knowledgeContradictionAlertsEnabled } from "@/lib/knowledge-contradictions/flags";
import { scanAllBusinesses } from "@/lib/knowledge-contradictions/scan";

// 150 matches the chain's reachable budget: Supabase 504s the Edge bridge
// at 150s. Declaring more only grants unused background time after the 504.
export const maxDuration = 150;
export const runtime = "nodejs";

const SWEEP_NAME = "knowledge-contradiction-sweep";

/**
 * First tenant the previous run left unscanned, from its
 * cron_sweep_runs summary, or null to start at the top. Fail-open: an
 * unreadable ledger must not fail a sweep, it only loses the resume,
 * so the run starts over and covers the fleet from the top.
 *
 * Only finished runs carry a resume position, so the query reads the
 * latest ok=true row. The current run's own start row (ok false,
 * empty summary, finished_at equal to started_at) would otherwise win
 * the finished_at ordering, and a run that threw has an empty summary
 * too, so without the filter resumeFrom is always null and leftover
 * tenants are never picked up.
 */
async function readSweepResume(): Promise<string | null> {
  try {
    const supabase = await createSupabaseServiceClient();
    const { data, error } = await supabase
      .from("cron_sweep_runs")
      .select("summary")
      .eq("sweep", SWEEP_NAME)
      .eq("ok", true)
      .order("finished_at", { ascending: false })
      .limit(1);
    if (error) {
      logger.warn("knowledge-contradiction-sweep: could not read resume position, starting at the top", {
        error: error.message
      });
      return null;
    }
    const summary = (data?.[0] as { summary?: unknown } | undefined)?.summary as
      | { resumeFrom?: unknown }
      | null
      | undefined;
    const resumeFrom = summary?.resumeFrom;
    return typeof resumeFrom === "string" && resumeFrom !== "" ? resumeFrom : null;
  } catch (err) {
    logger.warn("knowledge-contradiction-sweep: could not read resume position, starting at the top", {
      error: err instanceof Error ? err.message : String(err)
    });
    return null;
  }
}

async function runSweep(request: Request): Promise<Response> {
  if (!assertCronAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }

  const startedAt = Date.now();
  let dryRun = false;
  try {
    const body = (await request.clone().json()) as { dryRun?: unknown };
    dryRun = body?.dryRun === true; // pragma: allowlist secret
  } catch {
    dryRun = false;
  }
  if (!dryRun && !knowledgeContradictionAlertsEnabled()) {
    logger.info("knowledge-contradiction-sweep: alerts disabled, skipping run");
    return successResponse({ skipped: true, reason: "alerts_disabled", durationMs: Date.now() - startedAt }); // pragma: allowlist secret
  }
  try {
    const resumeFrom = await readSweepResume();
    const result = await scanAllBusinesses({ resumeFrom, dryRun });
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
