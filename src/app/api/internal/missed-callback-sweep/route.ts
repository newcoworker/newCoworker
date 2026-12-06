/**
 * Internal endpoint that runs one missed-callback reminder pass.
 *
 * Kicked ~1/min by the ai-flow-worker's cron tick, beside the booking
 * reminders. A pass is a single indexed read per opted-in business when
 * no agreed callback is overdue, which is most ticks.
 *
 * Auth: `Authorization: Bearer <INTERNAL_CRON_SECRET>`, same shape and
 * secret as the other /api/internal/* endpoints.
 *
 * Self-healing: every reminder is claimed on its to-do row before it goes
 * out, so a failed or overlapping tick can never page twice about the
 * same promise; a late reminder still goes (a late one beats none).
 */
import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { sweepMissedCallbacks } from "@/lib/missed-callback/reminders";

export const maxDuration = 60;
export const runtime = "nodejs";

export async function POST(request: Request): Promise<Response> {
  if (!assertCronAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }
  try {
    const result = await sweepMissedCallbacks();
    return successResponse(result);
  } catch (err) {
    return handleRouteError(err);
  }
}
