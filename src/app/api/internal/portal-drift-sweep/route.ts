/**
 * Internal, cron-triggered portal drift sweep.
 *
 * Call chain: pg_cron -> Edge `portal-drift-sweep` -> this route.
 * Bearer: `Authorization: Bearer <INTERNAL_CRON_SECRET>`.
 *
 * Reads enabled browse_portal_watches, asks each tenant render sidecar
 * for a click-free label snapshot, and stores the diff. A new drift
 * leaves a dashboard notification. The same page the next day does not,
 * unless that notification never went out. Each alert is sent on its own,
 * and a failed send stays pending for the next sweep.
 */

import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, successResponse } from "@/lib/api-response";
import { withSweepRun } from "@/lib/cron/sweep-run";
import { logger } from "@/lib/logger";
import { dispatchUrgentNotification } from "@/lib/notifications/dispatch";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  clearDriftAlert,
  runPortalDriftSweep,
  type PortalDriftDb
} from "../../../../../supabase/functions/_shared/ai_flows/portal_drift";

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
    const db = await createSupabaseServiceClient();
    const renderUrl =
      (
        process.env.AIFLOW_RENDER_URL_TEMPLATE ??
        process.env.AIFLOW_RENDER_URL ??
        ""
      ).trim() || null;
    const result = await runPortalDriftSweep(db as unknown as PortalDriftDb, {
      nowMs: startedAt,
      renderUrl,
      renderToken: (process.env.AIFLOW_RENDER_TOKEN ?? "").trim()
    });
    const durationMs = Date.now() - startedAt;
    if (!result.ok) {
      logger.error("portal-drift-sweep: query failed", { error: result.error, durationMs });
      return errorResponse("INTERNAL_SERVER_ERROR", "Sweep failed", 500);
    }
    for (const alert of result.drifted) {
      try {
        await dispatchUrgentNotification({
          businessId: alert.businessId,
          summary: `Portal ${alert.portalKey} changed before a lead arrived. ${alert.detail}`.slice(0, 500),
          kind: "urgent_alert",
          dashboardOnly: true, // pragma: allowlist secret
          payload: {
            watch_id: alert.watchId,
            portal_key: alert.portalKey,
            detail: alert.detail
          },
          ctaPath: "/dashboard",
          ctaLabel: "Open dashboard"
        });
        await clearDriftAlert(db as unknown as PortalDriftDb, alert.watchId);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.error("portal-drift-sweep: alert failed", {
          watchId: alert.watchId,
          portalKey: alert.portalKey,
          error: message
        });
      }
    }
    if (result.drifted.length || result.errors.length) {
      logger.info("portal-drift-sweep: summary", { ...result, durationMs });
    }
    return successResponse({ ...result, durationMs });
  } catch (err) {
    logger.error("portal-drift-sweep: failed", {
      error: err instanceof Error ? err.message : String(err)
    });
    return errorResponse("INTERNAL_SERVER_ERROR", "Sweep failed", 500);
  }
}

// Every run lands in public.cron_sweep_runs; see src/lib/cron/sweep-run.ts.
export const POST = withSweepRun("portal-drift-sweep", runSweep);
