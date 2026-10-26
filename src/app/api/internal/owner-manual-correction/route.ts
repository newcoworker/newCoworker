/**
 * Internal endpoint for an owner-written SMS correction.
 *
 * The Telnyx owner-reply relay cannot import the Next notification
 * dispatcher. It posts the text here. Auth is the cron bearer
 * (INTERNAL_CRON_SECRET). The send to the contact already happened;
 * this only saves the correction and proposes a memory update.
 */

import { z } from "zod";
import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, successResponse } from "@/lib/api-response";
import { applyOwnerCorrectionEffects } from "@/lib/sms/owner-manual-correction";

export const maxDuration = 15;
export const runtime = "nodejs";

const bodySchema = z.object({
  businessId: z.string().uuid(),
  toE164: z.string().min(8).max(20),
  text: z.string().min(1).max(4_000)
});

export async function POST(request: Request): Promise<Response> {
  if (!assertCronAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }

  let body: z.infer<typeof bodySchema>;
  try {
    body = bodySchema.parse(await request.json());
  } catch (err) {
    return errorResponse(
      "VALIDATION_ERROR",
      err instanceof Error ? err.message : "invalid body",
      400
    );
  }

  const result = await applyOwnerCorrectionEffects({
    businessId: body.businessId,
    toE164: body.toE164,
    text: body.text
  });
  return successResponse(result);
}
