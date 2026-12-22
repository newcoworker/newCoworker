/**
 * Internal, cron-triggered watchdog over the scheduled sweep fleet.
 *
 * Call chain: pg_cron -> Edge `cron-sweep-watchdog` -> this route.
 * Bearer: `Authorization: Bearer <INTERNAL_CRON_SECRET>`.
 *
 * Runs at 03:30 UTC, after the four overnight sweeps and inside the ~6h
 * net._http_response retention window of the earliest of them. Reads both
 * halves of the record (see src/lib/cron/sweep-watchdog.ts for why one is
 * not enough), and emails the operator ONLY when there are findings.
 */

import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, successResponse } from "@/lib/api-response";
import { DIRECT_SOURCE, SWEEP_RUN_STARTED_MESSAGE, withSweepRun } from "@/lib/cron/sweep-run";
import { logger } from "@/lib/logger";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { sendOpsCronSweepHealthEmail } from "@/lib/email/ops-notify";
import {
  SWEEP_EXPECTATIONS,
  WATCHDOG_SWEEP,
  evaluateSweepHealth,
  type HttpFailureRow,
  type SweepRunRow
} from "@/lib/cron/sweep-watchdog";
import {
  OWNER_FALLBACK_ROW_CAP,
  type OwnerFallbackRow
} from "@/lib/cron/owner-operator-fallback";

// A couple of indexed reads and one email. Set to exactly the Edge ceiling
// so this route never joins KNOWN_ABOVE_EDGE_CEILING.
export const maxDuration = 150;
export const runtime = "nodejs";

/**
 * Lookback for the run ledger: wide enough to cover the longest max gap in
 * SWEEP_EXPECTATIONS (the weekly blog digest at 10,200 minutes) plus room,
 * so a weekly sweep is judged against real history rather than an empty
 * window.
 */
const LOOKBACK_MINUTES = 11_520; // 8 days

/** net._http_response only retains ~6h, so asking for more is pointless. */
const HTTP_LOOKBACK_MINUTES = 360;

/**
 * Owner-operator fallback window: one day, matching this watchdog's own
 * cadence, so consecutive runs neither double-report the same rows nor leave
 * a gap. Deliberately narrower than the 8-day run ledger: the fallback bar is
 * about a rate right now, and an 8-day window would keep paging for a week
 * about an incident already fixed on day one.
 */
const OWNER_FALLBACK_LOOKBACK_MINUTES = 1_440;

async function runSweep(request: Request): Promise<Response> {
  if (!assertCronAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }

  const startedAt = Date.now();
  try {
    const supabase = await createSupabaseServiceClient();

    // Cron-sourced rows only, on both reads. The cron bearer is not
    // exclusive to pg_cron (the Meta webhook kicks messenger-worker with it
    // on every inbound message), so counting direct runs would let webhook
    // traffic stand in for a dead cron job. Direct runs stay in the table
    // for debugging; they are just not evidence that a SCHEDULE is alive.
    //
    // The run window MUST come through the evidence RPC, never a windowed
    // table select. PostgREST caps an un-limited select at 1,000 rows, and
    // the fleet writes ~8,800 cron rows per day, so a raw 8-day select
    // silently truncates to the newest ~3 hours and every daily sweep older
    // than that reads as "no run recorded". That was the 2026-08-10 email:
    // seven healthy dailies reported STOPPED. The RPC aggregates
    // server-side (latest row per sweep, plus every failing row, both
    // bounded) so its result cannot grow with fleet chatter.
    //
    // The latest-row half probes cron_sweep_runs_nondirect_latest_idx once
    // per sweep (source <> 'direct', ordered by sweep then finished_at).
    // DISTINCT ON could not use (sweep, source, finished_at) because the
    // inequality on source sits in the middle of that key, so it sorted the
    // window, spilled to disk, and hit the Data API role's 8s statement
    // timeout once the ledger held a few hundred thousand rows. The
    // failing-rows half probes cron_sweep_runs_nondirect_failures_idx
    // (non-direct rows with ok = false or error_count > 0, newest
    // finished_at first). Without that partial index the planner walks the
    // 8-day lookback and the same 8s timeout cancels the watchdog. The two
    // LIMIT 1 reads below have to stay LIMIT 1 with the source filter: the
    // oldest finished_at rides cron_sweep_runs_finished_idx, and yesterday's
    // summary rides the latest-row partial index. Dropping either makes them
    // sort the ledger too.
    const [runsResult, oldestResult, httpResult, prevResult, fallbackResult] = await Promise.all([
      supabase.rpc("cron_sweep_run_evidence", { since_minutes: LOOKBACK_MINUTES }),
      // The ledger's own age. Without it, every sweep looks "missing" on the
      // day this ships, and again any time a prune empties the table.
      supabase
        .from("cron_sweep_runs")
        .select("finished_at")
        .neq("source", DIRECT_SOURCE)
        .order("finished_at", { ascending: true })
        .limit(1),
      supabase.rpc("cron_http_failures", { since_minutes: HTTP_LOOKBACK_MINUTES }),
      // Yesterday's own summary row, the memory behind the new-sweep
      // first-night grace: its `missing` array is what this run graced or
      // paged last time. withSweepRun inserts THIS run's start row at entry,
      // so the latest existing row is the placeholder (empty summary), not
      // yesterday: read two rows and let the grace memory below skip past
      // any placeholder. Explicit .limit(2): bounded by construction.
      supabase
        .from("cron_sweep_runs")
        .select("summary, errors")
        .eq("sweep", WATCHDOG_SWEEP)
        .neq("source", DIRECT_SOURCE)
        .order("finished_at", { ascending: false })
        .limit(2),
      // Owner turns that fell off the platform engine onto the box worker.
      // Explicitly capped: an un-limited PostgREST select truncates at 1000
      // silently, which would report a catastrophe as a smaller number than
      // it is. Hitting the cap is said out loud in the finding instead.
      supabase
        .from("telemetry_events")
        .select("payload, created_at")
        .eq("event_type", "sms_owner_operator_fallback")
        .gte("created_at", new Date(Date.now() - OWNER_FALLBACK_LOOKBACK_MINUTES * 60_000).toISOString())
        .order("created_at", { ascending: false })
        .limit(OWNER_FALLBACK_ROW_CAP)
    ]);

    if (runsResult.error) {
      logger.error("cron-sweep-watchdog: could not read cron_sweep_runs", {
        error: runsResult.error.message
      });
      return errorResponse("DB_ERROR", "Could not read the sweep run ledger", 500);
    }
    if (httpResult.error) {
      // Not fatal. The HTTP half is a bonus signal; losing it must not cost
      // us the "a sweep has stopped" alert, which is the important one.
      logger.warn("cron-sweep-watchdog: could not read cron_http_failures", {
        error: httpResult.error.message
      });
    }

    if (fallbackResult.error) {
      // Same posture as the HTTP half: a bonus signal whose loss must not
      // cost the "a sweep has stopped" alert, which is the important one.
      logger.warn("cron-sweep-watchdog: could not read owner-operator fallbacks", {
        error: fallbackResult.error.message
      });
    }
    // The reason lives inside the telemetry payload; flatten it here so the
    // decision function never has to know the envelope shape.
    const ownerFallbacks: OwnerFallbackRow[] = fallbackResult.error
      ? []
      : ((fallbackResult.data ?? []) as Array<{
          payload?: { reason?: string; business_id?: string };
          created_at: string;
        }>).map((row) => ({
          reason: typeof row.payload?.reason === "string" ? row.payload.reason : "unknown",
          created_at: row.created_at,
          business_id: row.payload?.business_id ?? null
        }));

    const result = evaluateSweepHealth({
      runs: (runsResult.data ?? []) as SweepRunRow[],
      ownerFallbacks,
      ownerFallbacksTruncated: ownerFallbacks.length >= OWNER_FALLBACK_ROW_CAP,
      ownerFallbackWindowMinutes: OWNER_FALLBACK_LOOKBACK_MINUTES,
      httpFailures: httpResult.error ? [] : ((httpResult.data ?? []) as HttpFailureRow[]),
      // Reported as its own "degraded" finding, NOT folded into this run's
      // errors[]: the recorder reads errors[] as per-tenant work failures,
      // so putting an infrastructure problem there would make the next run
      // classify it as a silent-200 and print per-tenant remediation for
      // what is really a missing migration or grant.
      httpReadError: httpResult.error ? httpResult.error.message : null,
      ledgerOldestAt: oldestResult.data?.[0]?.finished_at ?? null,
      // FAILS OPEN: an unreadable or pre-upgrade yesterday row (no `missing`
      // key) yields null, which the evaluator treats as "no grace", so a
      // memory problem can only ever page too much, never mute. The read
      // above returns up to two rows because this run's own start row is
      // the latest; skip past any placeholder row to yesterday's finish.
      previouslyMissing: (() => {
        if (prevResult.error) return null;
        const rows = (prevResult.data ?? []) as Array<{
          summary?: unknown;
          errors?: unknown;
        }>;
        const row = rows.find(
          (r) =>
            !(Array.isArray(r.errors) && r.errors.includes(SWEEP_RUN_STARTED_MESSAGE))
        );
        const summary = row?.summary ?? null;
        const missing = (summary as { missing?: unknown } | null)?.missing;
        return Array.isArray(missing) && missing.every((m) => typeof m === "string")
          ? (missing as string[])
          : null;
      })(),
      now: startedAt
    });

    let emailed = false;
    if (result.findings.length > 0) {
      emailed = await sendOpsCronSweepHealthEmail({
        findings: result.findings,
        healthy: result.healthy,
        checked: result.checked
      });
    }

    const durationMs = Date.now() - startedAt;
    const summary = {
      sweeps: Object.keys(SWEEP_EXPECTATIONS).length,
      findings: result.findings.length,
      byKind: result.findings.reduce<Record<string, number>>((acc, f) => {
        acc[f.kind] = (acc[f.kind] ?? 0) + 1;
        return acc;
      }, {}),
      healthy: result.healthy.length,
      // Tomorrow's previouslyMissing. Includes graced sweeps, so a graced
      // absentee that is STILL absent tomorrow escalates to a page.
      missing: result.missingSweeps,
      graced: result.graced,
      suppressedHttp: result.suppressedHttp,
      suppressedHostingerFlakes: result.suppressedHostingerFlakes,
      // Raw anomaly count from the HTTP window, whether it paged as a burst
      // or was suppressed as isolated noise.
      httpFailures: httpResult.error ? 0 : (httpResult.data ?? []).length,
      emailed,
      // Deliberately not named "errors": that key is the per-tenant work
      // failure list the recorder counts. This run did its work fine, it
      // just did it half-blind, which the degraded finding above reports.
      httpReadError: httpResult.error?.message ?? null,
      durationMs
    };
    logger.info("cron-sweep-watchdog: summary", summary);
    return successResponse(summary);
  } catch (err) {
    logger.error("cron-sweep-watchdog: failed", {
      error: err instanceof Error ? err.message : String(err)
    });
    return errorResponse("INTERNAL_SERVER_ERROR", "Watchdog failed", 500);
  }
}

// Every run lands in public.cron_sweep_runs; see src/lib/cron/sweep-run.ts.
export const POST = withSweepRun("cron-sweep-watchdog", runSweep);
