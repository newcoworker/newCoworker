/**
 * POST /api/internal/aiflow-queue-health
 *
 * pg_cron -> Edge `aiflow-queue-health` -> this route.
 * Bearer: `Authorization: Bearer <INTERNAL_CRON_SECRET>`.
 *
 * Flags a business whose oldest claimable queued AiFlow run has been
 * ready past the stuck threshold on two checks in a row, and one whose
 * calendar precheck failures exceed the threshold in the last hour.
 * One open incident is one alert. The first two in a 24 hour streak are
 * warnings. The third, or one still open after 2 hours, is a system error.
 *
 * Also runs the sibling SMS-trigger sweep: an enabled SMS flow whose
 * triggers matched recent inbound texts but which started no runs in the
 * last 24 hours (a failure the queue sweep cannot see, because no run was
 * ever queued). That sweep never throws; its own errors ride in its
 * summary.
 *
 * 60s matches the Edge bridge.
 */

import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, successResponse } from "@/lib/api-response";
import { withSweepRun } from "@/lib/cron/sweep-run";
import { logger } from "@/lib/logger";
import { sweepQueueHealth } from "@/lib/ai-flows/queue-health";
import { sweepSmsTriggerHealth } from "@/lib/ai-flows/sms-trigger-health";

export const maxDuration = 60;
export const runtime = "nodejs";

async function runSweep(request: Request): Promise<Response> {
  if (!assertCronAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }
  const startedAt = Date.now();
  try {
    const result = await sweepQueueHealth();
    const smsTriggerHealth = await sweepSmsTriggerHealth();
    const durationMs = Date.now() - startedAt;
    logger.info("aiflow-queue-health: summary", {
      stuck: result.stuck,
      queueAlerted: result.queueAlerted,
      queueCleared: result.queueCleared,
      queuePending: result.queuePending,
      queueRecheckSkipped: result.queueRecheckSkipped,
      queueSuppressed: result.queueSuppressed,
      queueLeaseSkipped: result.queueLeaseSkipped,
      calendarBursts: result.calendarBursts,
      calendarAlerted: result.calendarAlerted,
      calendarCleared: result.calendarCleared,
      queueEscalated: result.queueEscalated,
      calendarEscalated: result.calendarEscalated,
      errors: result.errors.length,
      smsFlowsChecked: smsTriggerHealth.flowsChecked,
      smsMissed: smsTriggerHealth.missed,
      smsPending: smsTriggerHealth.pending,
      smsAlerted: smsTriggerHealth.alerted,
      smsCleared: smsTriggerHealth.cleared,
      smsEscalated: smsTriggerHealth.escalated,
      smsLeaseSkipped: smsTriggerHealth.leaseSkipped,
      smsTruncated: smsTriggerHealth.truncated,
      smsErrors: smsTriggerHealth.errors.length,
      durationMs
    });
    return successResponse({
      ...result,
      smsTriggerHealth,
      durationMs,
      sweep: "aiflow-queue-health"
    });
  } catch (err) {
    logger.error("aiflow-queue-health: failed", {
      error: err instanceof Error ? err.message : String(err)
    });
    return errorResponse("INTERNAL_SERVER_ERROR", "Sweep failed", 500);
  }
}

export const POST = withSweepRun("aiflow-queue-health", runSweep);
