/**
 * Sales-mode prompt block for voice and SMS.
 *
 * The voice bridge and the SMS worker ask for this best-effort before they
 * build a customer prompt. Off, or any failure the caller treats as a
 * non-200, means "append nothing", so a tenant who leaves sales mode off
 * keeps the prompt they had.
 *
 * Auth matches /api/internal/contact-booking-context: the edge worker's
 * cron bearer, or the box's own gateway token bound to this business.
 */
import { z } from "zod";
import { assertCronAuth } from "@/lib/cron-auth";
import { verifyGatewayTokenForBusiness } from "@/lib/rowboat/gateway-token";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { loadSalesModePrompt } from "@/lib/sales-mode/load";
import type { SalesModeSurface } from "@/lib/sales-mode/types";

export const runtime = "nodejs";
export const maxDuration = 20;

const bodySchema = z.object({
  businessId: z.string().uuid(),
  surface: z.enum(["voice_inbound", "voice_outbound", "sms"])
});

export async function POST(request: Request): Promise<Response> {
  try {
    const body = bodySchema.parse(await request.json());
    if (!assertCronAuth(request) && !(await verifyGatewayTokenForBusiness(request, body.businessId))) {
      return errorResponse("FORBIDDEN", "Invalid bearer", 403);
    }
    const prompt = await loadSalesModePrompt(body.businessId, body.surface as SalesModeSurface);
    return successResponse({ prompt });
  } catch (err) {
    return handleRouteError(err);
  }
}
