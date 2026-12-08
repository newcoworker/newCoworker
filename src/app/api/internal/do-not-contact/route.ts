/**
 * Internal endpoint for the do-not-contact sweep and the SMS worker.
 *
 * The edge sweep posts a finished call's text. The SMS worker posts an
 * inbound message. STOP keywords post here too, so the owner alert can use
 * the same channels as every other urgent notification. Auth is the cron
 * bearer (INTERNAL_CRON_SECRET).
 */

import { z } from "zod";
import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, successResponse } from "@/lib/api-response";
import { logger } from "@/lib/logger";
import { reviewDoNotContact } from "@/lib/do-not-contact/review";

export const maxDuration = 15;
export const runtime = "nodejs";

const bodySchema = z.object({
  source: z.enum(["voice_call", "sms", "sms_stop"]),
  businessId: z.string().uuid(),
  phoneE164: z.string().min(8).max(20).optional(),
  callerE164: z.string().min(8).max(20).optional(),
  fromE164: z.string().min(8).max(20).optional(),
  text: z.string().max(20_000).optional(),
  message: z.string().max(4_000).optional(),
  transcriptId: z.string().uuid().optional(),
  sourceId: z.string().min(1).max(80).optional(),
  // Deterministic spoken opt-out the sweep already matched: the review
  // applies it and alerts the owner with no model call. Voice only.
  spokenQuote: z.string().max(4_000).optional()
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

  const phoneE164 = (body.phoneE164 ?? body.callerE164 ?? body.fromE164 ?? "").trim();
  const text = body.text ?? body.message ?? "";
  const sourceId = (body.sourceId ?? body.transcriptId ?? "").trim();
  if (!phoneE164 || !sourceId) {
    return errorResponse("VALIDATION_ERROR", "phone and source id are required", 400);
  }

  const result = await reviewDoNotContact({
    source: body.source,
    businessId: body.businessId,
    phoneE164,
    text,
    sourceId,
    spokenQuote: body.spokenQuote
  });
  logger.info("do-not-contact review", {
    businessId: body.businessId,
    source: body.source,
    flagged: result.flagged,
    terminal: result.terminal,
    reason: result.reason
  });
  return successResponse({
    flagged: result.flagged,
    terminal: result.terminal,
    reason: result.reason
  });
}
