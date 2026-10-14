/**
 * Internal endpoint: the business's active mail-capable mailbox addresses.
 *
 * SMS (cron bearer) and the voice bridge (per-tenant gateway bearer) ask
 * here before they build a prompt, so the tool description can name every
 * connected mailbox. Auth matches /api/internal/contact-booking-context.
 */
import { z } from "zod";
import { assertCronAuth } from "@/lib/cron-auth";
import { verifyGatewayTokenForBusiness } from "@/lib/rowboat/gateway-token";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { coworkerMailboxInstruction, listCoworkerMailSenders } from "@/lib/email/coworker-send";

export const maxDuration = 15;
export const runtime = "nodejs";

const bodySchema = z.object({
  businessId: z.string().uuid()
});

export async function POST(request: Request): Promise<Response> {
  try {
    const { businessId } = bodySchema.parse(await request.json());
    if (!assertCronAuth(request) && !(await verifyGatewayTokenForBusiness(request, businessId))) {
      return errorResponse("FORBIDDEN", "Invalid bearer", 403);
    }
    const senders = await listCoworkerMailSenders(businessId);
    const addresses = senders.map((sender) => sender.email);
    return successResponse({
      addresses,
      line: coworkerMailboxInstruction(addresses)
    });
  } catch (err) {
    return handleRouteError(err);
  }
}
