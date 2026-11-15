/**
 * Internal, cron-triggered retention sweep (security review G6).
 *
 * Call chain: pg_cron → Edge `data-retention-sweep` → this route.
 * Bearer: `Authorization: Bearer <INTERNAL_CRON_SECRET>`.
 *
 * For every business with `data_retention_days` set, prunes content history
 * older than the window via `pruneExpiredContent` (residency-aware: dual/vps
 * tenants are pruned on their box too). Per-tenant errors are captured and
 * the sweep continues, one unreachable box can't block the fleet; every
 * delete is idempotent so tomorrow's run converges. The same run also
 * deletes browse captures in `aiflow-screenshots` once they are 90 days old.
 */

import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, successResponse } from "@/lib/api-response";
import { withSweepRun } from "@/lib/cron/sweep-run";
import { logger } from "@/lib/logger";
import { listBusinessesWithRetention } from "@/lib/db/businesses";
import { pruneExpiredContent } from "@/lib/privacy/retention";
import { pruneKgRetrievalEvents } from "@/lib/memory/kg-events";
import { pruneAiTrafficEvents } from "@/lib/marketing/ai-traffic";
import { pruneBookingSlotChoice } from "@/lib/calendar-tools/booking-slot-sms";
import { randomUUID } from "node:crypto";
import {
  AIFLOW_SCREENSHOT_RETENTION_DAYS,
  pruneAiFlowScreenshots,
  releaseScreenshotSweepLease,
  saveScreenshotSweepCursor,
  tryAcquireScreenshotSweepLease,
  type ScreenshotPruneResult
} from "@/lib/ai-flows/screenshot-retention";
import {
  emailedScreenshotBackfillFinished,
  loadLiveReferencedScreenshotPaths,
  MAX_SCREENSHOT_COPY_CALLS_PER_RUN,
  runEmailedScreenshotBackfill,
  updateBoxEmailedScreenshotAttachments,
  writeEmailedScreenshotAttachments
} from "@/lib/email/emailed-screenshot-copy";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  runBoundedCopyCall,
  screenshotCopyCallBudgetMs
} from "@/lib/email/copy-call-timeout";

/**
 * Screenshot work must stop in time for this handler to write
 * cron_sweep_runs. 110s from the route's own start counts the tenant
 * content prune that already ran. A row already in flight is bounded by
 * `screenshotCopyCallBudgetMs`: each download, upload, and email_log write
 * aborts after at most 8s, and none run past 142s. Prune checks this same
 * 110s budget before its first list. The last 8s of the 150s ceiling is
 * the lease release in `finally` and the cron_sweep_runs insert.
 */
const SCREENSHOT_DEADLINE_FROM_START_MS = 110_000;

/** Central and box pages of emailed screenshots copied on one sweep night. */
const SCREENSHOT_BACKFILL_PAGES_PER_RUN = 4;

// A fleet-wide sweep does many small deletes (and box round-trips for
// residency tenants); pin the Vercel ceiling like the other sweeps.
// 150 matches the chain's reachable budget: Supabase 504s the Edge bridge
// at 150s, and this sweep's worst run in the ledger's first full week was
// 0.2s (cron_sweep_runs, 2026-08-15). Declaring more only granted unused
// background time after the 504.
export const maxDuration = 150;
export const runtime = "nodejs";

async function runSweep(request: Request): Promise<Response> {
  if (!assertCronAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }

  const startedAt = Date.now();

  let targets;
  try {
    targets = await listBusinessesWithRetention();
  } catch (err) {
    logger.error("data-retention-sweep: listBusinessesWithRetention failed", {
      error: err instanceof Error ? err.message : String(err)
    });
    return errorResponse("INTERNAL_SERVER_ERROR", "Failed to list retention targets", 500);
  }

  let pruned = 0;
  let centralRows = 0;
  let boxRows = 0;
  const errors: Array<{ businessId: string; message: string }> = [];

  for (const target of targets) {
    try {
      const res = await pruneExpiredContent(target.id, target.data_retention_days);
      pruned += 1;
      centralRows += res.tables.reduce((s, t) => s + t.central, 0);
      boxRows += res.tables.reduce((s, t) => s + (t.box ?? 0), 0);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      errors.push({ businessId: target.id, message });
      logger.error("data-retention-sweep: tenant prune failed; continuing", {
        businessId: target.id,
        error: message
      });
    }
  }

  // Fixed 90-day platform prune of the KG comparison ledger, independent
  // of tenant retention settings (kg_retrieval_events is an ops artifact,
  // not tenant-configurable history). A failure logs and retries tomorrow.
  let kgEventsPruned = 0;
  try {
    kgEventsPruned = await pruneKgRetrievalEvents();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    errors.push({ businessId: "platform:kg_retrieval_events", message });
    logger.error("data-retention-sweep: kg_retrieval_events prune failed", { error: message });
  }

  // Same fixed 90-day platform prune for the AI-traffic ledger: ops data
  // about crawlers and referrers, not tenant content.
  let aiTrafficPruned = 0;
  try {
    aiTrafficPruned = await pruneAiTrafficEvents();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    errors.push({ businessId: "platform:ai_traffic_events", message });
    logger.error("data-retention-sweep: ai_traffic_events prune failed", { error: message });
  }

  // Offer logs are operational, not tenant content. Seven days is enough
  // for a customer to finish booking. A failure logs and retries tomorrow.
  let bookingSlotChoicePruned = 0;
  try {
    bookingSlotChoicePruned = await pruneBookingSlotChoice(
      await createSupabaseServiceClient()
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    errors.push({ businessId: "platform:booking_slot_choice", message });
    logger.error("data-retention-sweep: booking_slot_choice prune failed", { error: message });
  }

  // Fixed 90-day prune of browse captures in the private aiflow-screenshots
  // bucket. Independent of tenant retention settings. One business's list or
  // remove failure stays in `errors` and the rest of the fleet still runs.
  // The time budget is measured from this route's start, so the tenant prune
  // above counts, and the handler can still write cron_sweep_runs under the
  // 150s ceiling. Nothing is deleted until the emailed-screenshot backfill
  // marker exists. After that, paths an email_log row still names are skipped,
  // and one vps box that cannot be read excludes only that business.
  let screenshots: ScreenshotPruneResult = {
    deleted: 0,
    kept: 0,
    businessesVisited: 0,
    nextPrefix: null,
    capped: false,
    errors: []
  };
  let screenshotsBackfillRefused = 0;
  const leaseHolder = randomUUID();
  let leased = false;
  try {
    const deadlineAt = startedAt + SCREENSHOT_DEADLINE_FROM_START_MS;
    const pastBudget = () => Date.now() >= deadlineAt;
    leased = await tryAcquireScreenshotSweepLease(leaseHolder);
    if (!leased) {
      // Do not write screenshotsNextPrefix. A stale echo would land in
      // cron_sweep_runs after this handler returns, and the lease row is the
      // cursor that the next night actually reads.
      errors.push({
        businessId: "aiflow-screenshots",
        message: "sweep lease held; no screenshots deleted"
      });
    } else {
      const db = await createSupabaseServiceClient();
      const backfill = await runEmailedScreenshotBackfill({
        db,
        apply: true,
        maxPages: SCREENSHOT_BACKFILL_PAGES_PER_RUN,
        maxCopyCalls: MAX_SCREENSHOT_COPY_CALLS_PER_RUN,
        pastBudget,
        store: {
          async download(bucket, path) {
            try {
              const { data, error } = await runBoundedCopyCall(
                screenshotCopyCallBudgetMs(startedAt),
                (signal) => db.storage.from(bucket).download(path, {}, { signal })
              );
              if (error || !data) return { data: null, error: { message: error?.message ?? "no data" } };
              return { data: new Uint8Array(await data.arrayBuffer()), error: null };
            } catch (err) {
              return { data: null, error: { message: err instanceof Error ? err.message : String(err) } };
            }
          },
          async upload(bucket, path, bytes, contentType) {
            try {
              const { error } = await runBoundedCopyCall(screenshotCopyCallBudgetMs(startedAt), (signal) => {
                // The storage upload options have no signal field. The
                // AbortSignal still ends this await, which is what keeps
                // the sweep inside the route ceiling.
                void signal;
                return db.storage.from(bucket).upload(path, bytes, {
                  contentType,
                  upsert: true
                });
              });
              return { error: error ? { message: error.message } : null };
            } catch (err) {
              return { error: { message: err instanceof Error ? err.message : String(err) } };
            }
          }
        },
        writeRow: (row, next) => {
          const budgetMs = screenshotCopyCallBudgetMs(startedAt);
          return writeEmailedScreenshotAttachments(
            db,
            row,
            next,
            (businessId, emailLogId, attachments) =>
              updateBoxEmailedScreenshotAttachments(businessId, emailLogId, attachments, budgetMs),
            budgetMs
          );
        },
        log: (message, details) => logger.warn(message, details)
      });
      screenshotsBackfillRefused = backfill.refused;
      if (backfill.refused > 0) {
        logger.warn("emailed screenshot copy refused paths outside the business", {
          refused: backfill.refused
        });
      }
      if (backfill.excludedBusinessIds.length > 0 || backfill.failed > 0 || backfill.missing > 0) {
        errors.push({
          businessId: "aiflow-screenshots",
          message: "emailed screenshot backfill paused; no screenshots deleted this run"
        });
      }
      if (await emailedScreenshotBackfillFinished()) {
        const scan = await loadLiveReferencedScreenshotPaths(pastBudget);
        if (!scan.complete) {
          errors.push({
            businessId: "aiflow-screenshots",
            message: "email reference scan did not finish; no screenshots deleted"
          });
        } else {
          screenshots = await pruneAiFlowScreenshots({
            deadlineAt,
            retainPaths: scan.paths,
            excludeBusinessIds: new Set(scan.excludedBusinessIds)
          });
          if (!screenshots.blocked) {
            const saved = await saveScreenshotSweepCursor(leaseHolder, screenshots.nextPrefix);
            if (!saved) {
              errors.push({
                businessId: "aiflow-screenshots",
                message: "screenshot cursor not saved; lease no longer held"
              });
            }
          }
        }
      } else {
        errors.push({
          businessId: "aiflow-screenshots",
          message: "emailed screenshot backfill has not finished; no screenshots deleted"
        });
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    errors.push({ businessId: "aiflow-screenshots", message });
    logger.error("data-retention-sweep: aiflow-screenshots prune failed", { error: message });
  } finally {
    if (leased) {
      try {
        await releaseScreenshotSweepLease(leaseHolder);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        errors.push({ businessId: "aiflow-screenshots", message });
      }
    }
  }
  for (const entry of screenshots.errors) {
    errors.push({ businessId: entry.prefix, message: entry.message });
  }

  const durationMs = Date.now() - startedAt;
  logger.info("data-retention-sweep: summary", {
    targets: targets.length,
    pruned,
    centralRows,
    boxRows,
    kgEventsPruned,
    aiTrafficPruned,
    bookingSlotChoicePruned,
    screenshotsDeleted: screenshots.deleted,
    screenshotsKept: screenshots.kept,
    screenshotsBusinesses: screenshots.businessesVisited,
    screenshotsNextPrefix: screenshots.nextPrefix,
    screenshotsCapped: screenshots.capped,
    screenshotsBackfillRefused,
    errors: errors.length,
    durationMs
  });

  return successResponse({
    targets: targets.length,
    pruned,
    centralRows,
    boxRows,
    kgEventsPruned,
    aiTrafficPruned,
    bookingSlotChoicePruned,
    screenshotsDeleted: screenshots.deleted,
    screenshotsKept: screenshots.kept,
    screenshotsBusinesses: screenshots.businessesVisited,
    screenshotsNextPrefix: screenshots.nextPrefix,
    screenshotsCapped: screenshots.capped,
    screenshotsBackfillRefused,
    screenshotsRetentionDays: AIFLOW_SCREENSHOT_RETENTION_DAYS,
    errors,
    durationMs
  });
}

// Every run lands in public.cron_sweep_runs; see src/lib/cron/sweep-run.ts.
export const POST = withSweepRun("data-retention-sweep", runSweep);
