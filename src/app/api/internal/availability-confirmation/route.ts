/**
 * Send-time availability gate for workers that cannot import the Next app
 * (the SMS edge worker, the box chat worker).
 *
 * Auth matches /api/internal/contact-booking-context: the platform cron
 * bearer, or a per-tenant gateway token bound to the posted business.
 * A lookup failure inside the guard rewrites the reply. This route does
 * not fail open.
 */
import { z } from "zod";
import { assertCronAuth } from "@/lib/cron-auth";
import { verifyGatewayTokenForBusiness } from "@/lib/rowboat/gateway-token";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { guardOutgoingTimeConfirmation } from "@/lib/calendar-tools/availability-guard";

export const maxDuration = 30;
export const runtime = "nodejs";

const bodySchema = z.object({
  businessId: z.string().uuid(),
  reply: z.string().max(16_000),
  customerText: z.string().max(16_000),
  timezone: z.string().trim().min(1).max(64).nullish()
});

export async function POST(request: Request): Promise<Response> {
  try {
    const body = bodySchema.parse(await request.json());
    if (!assertCronAuth(request) && !(await verifyGatewayTokenForBusiness(request, body.businessId))) {
      return errorResponse("FORBIDDEN", "Invalid bearer", 403);
    }
    const result = await guardOutgoingTimeConfirmation({
      businessId: body.businessId,
      reply: body.reply,
      customerText: body.customerText,
      timezone: body.timezone ?? undefined
    });
    return successResponse(result);
  } catch (err) {
    return handleRouteError(err);
  }
}
