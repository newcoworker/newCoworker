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
import { resolveCallBrandScope } from "@/lib/voice-tools/call-brand";
import type { SalesModeSurface } from "@/lib/sales-mode/types";

export const runtime = "nodejs";
export const maxDuration = 20;

const bodySchema = z.object({
  businessId: z.string().uuid(),
  surface: z.enum(["voice_inbound", "voice_outbound", "sms"]),
  // Voice call identifiers for per-conversation brand separation. The
  // bridge sends ids, never a brand value: the brand is resolved here
  // from the session stamp / evidence. Absent on older bridges and on
  // the SMS surface, which keep the primary-page prompt.
  callControlId: z.string().max(200).optional(),
  callerE164: z.string().max(32).optional(),
  businessNumberE164: z.string().max(32).optional()
});

export async function POST(request: Request): Promise<Response> {
  try {
    const body = bodySchema.parse(await request.json());
    if (!assertCronAuth(request) && !(await verifyGatewayTokenForBusiness(request, body.businessId))) {
      return errorResponse("FORBIDDEN", "Invalid bearer", 403);
    }
    const brandScope = body.callControlId
      ? await resolveCallBrandScope({
          businessId: body.businessId,
          callControlId: body.callControlId,
          callerE164: body.callerE164 ?? null,
          businessNumberE164: body.businessNumberE164 ?? null,
          direction: body.surface === "voice_outbound" ? "outbound" : "inbound"
        })
      : null;
    const prompt = await loadSalesModePrompt(
      body.businessId,
      body.surface as SalesModeSurface,
      undefined,
      brandScope?.identity ? { brandIdentity: brandScope.identity } : {}
    );
    return successResponse({ prompt });
  } catch (err) {
    return handleRouteError(err);
  }
}
