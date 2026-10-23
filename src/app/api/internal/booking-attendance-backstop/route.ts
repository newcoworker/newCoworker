/**
 * POST /api/internal/booking-attendance-backstop
 *
 * pg_cron -> Edge `booking-attendance-backstop` -> this route.
 * Bearer: `Authorization: Bearer <INTERNAL_CRON_SECRET>`.
 *
 * Marks booking attendance from Zoom when meeting.ended never arrived.
 * 60s matches the Edge bridge and the pg_cron timeout.
 */
import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, successResponse } from "@/lib/api-response";
import { withSweepRun } from "@/lib/cron/sweep-run";
import { logger } from "@/lib/logger";
import { runAttendanceBackstop } from "@/lib/bookings/attendance-backstop";

export const maxDuration = 60;
export const runtime = "nodejs";

async function runSweep(request: Request): Promise<Response> {
  if (!assertCronAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }
  const startedAt = Date.now();
  try {
    const result = await runAttendanceBackstop();
    const durationMs = Date.now() - startedAt;
    logger.info("booking-attendance-backstop: summary", {
      checked: result.checked,
      applied: result.applied,
      errors: result.errors.length,
      durationMs
    });
    return successResponse({ ...result, durationMs, sweep: "booking-attendance-backstop" });
  } catch (err) {
    logger.error("booking-attendance-backstop: failed", {
      error: err instanceof Error ? err.message : String(err)
    });
    return errorResponse("INTERNAL_SERVER_ERROR", "Sweep failed", 500);
  }
}

export const POST = withSweepRun("booking-attendance-backstop", runSweep);
