/**
 * Internal endpoint: is this person already on a calendar the business reads?
 *
 * The ai-flow-worker POSTs the rendered email, phone, and name from a
 * check_calendar step. The answer is the next 14 days (or the step's own
 * day count) across Google, Outlook, and CalDAV. Fails open inside
 * calendarCheckForLead: a thrown search comes back scheduled:false.
 *
 * Auth: `Authorization: Bearer <INTERNAL_CRON_SECRET>`.
 */
import { z } from "zod";
import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import {
  CALENDAR_CHECK_MAX_DAYS,
  calendarCheckForLead
} from "@/lib/ai-flows/calendar-check";

export const maxDuration = 30;
export const runtime = "nodejs";

const bodySchema = z.object({
  businessId: z.string().uuid(),
  email: z.string().max(320).optional(),
  phone: z.string().max(40).optional(),
  name: z.string().max(200).optional(),
  days: z.number().int().min(1).max(CALENDAR_CHECK_MAX_DAYS).optional()
});

export async function POST(request: Request): Promise<Response> {
  if (!assertCronAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }
  try {
    const body = bodySchema.parse(await request.json());
    const result = await calendarCheckForLead(body.businessId, body);
    return successResponse(result);
  } catch (err) {
    return handleRouteError(err);
  }
}
