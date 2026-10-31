/**
 * Internal endpoint: pre-send booking check for one AiFlow run (Calendly +
 * Vagaro + Acuity).
 *
 * The ai-flow-worker Edge Function POSTs { businessId, runId } here
 * synchronously before a run's FIRST communication step (only for flows
 * watching the `appointment_booked` goal). The core
 * (src/lib/ai-flows/booking-precheck.ts) answers whether the run's lead
 * already holds an active future-start booking on the connected provider,
 * and on a hit fires the standard goal machinery for the lead's OTHER
 * parked runs; the worker jumps its own claimed run in-process when
 * `booked` comes back true.
 *
 * Auth: `Authorization: Bearer <INTERNAL_CRON_SECRET>`, same shape as the
 * other /api/internal/* endpoints. A provider hiccup still answers
 * booked:false. calendarUnread means the calendar could not be read; the
 * worker holds that outreach message and retries for 30 minutes.
 */
import { z } from "zod";
import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { bookingPrecheckForRun } from "@/lib/ai-flows/booking-precheck";

// A check is 1-2 Calendly calls in the common (email) path and a bounded
// scan in the phone path; 30s is generous headroom.
export const maxDuration = 30;
export const runtime = "nodejs";

const bodySchema = z.object({
  businessId: z.string().uuid(),
  runId: z.string().uuid(),
  probe: z.boolean().optional()
});

export async function POST(request: Request): Promise<Response> {
  if (!assertCronAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }
  try {
    const { businessId, runId, probe } = bodySchema.parse(await request.json());
    const result = probe
      ? await bookingPrecheckForRun(businessId, runId, { forceCalendarRefresh: true })
      : await bookingPrecheckForRun(businessId, runId);
    return successResponse(result);
  } catch (err) {
    return handleRouteError(err);
  }
}
