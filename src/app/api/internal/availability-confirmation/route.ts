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
  timezone: z.string().trim().min(1).max(64).nullish(),
  // Optional lead identities for the own-booking pass: a worker that knows
  // the texter's phone or email passes it so a time the business already
  // confirmed is not denied by a slot read that cannot see it. Absent or
  // blank means no booking lookup, the previous behavior.
  customerPhone: z.string().trim().max(64).nullish(),
  customerEmail: z.string().trim().max(254).nullish(),
  // The current turn on its own, when the caller builds customerText
  // from history: the paste detector runs on this, never on an earlier
  // turn's pasted schedule.
  currentTurnText: z.string().max(16_000).nullish(),
  // Who the reply goes to. The box chat worker passes "owner" for
  // dashboard owner-chat jobs: owner chat never fires the "lead accepted
  // a time" alert, and a pasted staff schedule never runs the check.
  audience: z.enum(["lead", "owner"]).nullish(),
  // Availability-question guard context from the SMS worker: the lead's
  // per-booking reschedule link, tenant identity and soul text (link
  // rules and the blanket never-auto-reply check), the lead label for the one owner alert, and
  // the inbound job arrival used to dedupe an alert already sent.
  rescheduleUrl: z.string().trim().max(2048).nullish(),
  tenantInstructionText: z.string().max(40_000).nullish(),
  leadLabel: z.string().trim().max(200).nullish(),
  alertSinceIso: z.string().trim().max(64).nullish()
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
      timezone: body.timezone ?? undefined,
      ...(body.customerPhone ? { customerPhone: body.customerPhone } : {}),
      ...(body.customerEmail ? { customerEmail: body.customerEmail } : {}),
      ...(body.currentTurnText ? { currentTurnText: body.currentTurnText } : {}),
      ...(body.audience ? { audience: body.audience } : {}),
      ...(body.rescheduleUrl ? { rescheduleUrl: body.rescheduleUrl } : {}),
      ...(body.tenantInstructionText
        ? { tenantInstructionText: body.tenantInstructionText }
        : {}),
      ...(body.leadLabel ? { leadLabel: body.leadLabel } : {}),
      ...(body.alertSinceIso ? { alertSinceIso: body.alertSinceIso } : {})
    });
    return successResponse(result);
  } catch (err) {
    return handleRouteError(err);
  }
}
