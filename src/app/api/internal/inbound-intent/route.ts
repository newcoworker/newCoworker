/**
 * Internal endpoint for the read-only inbound intent verdict. Edge
 * callers that cannot run the classifier themselves (the AiFlow classify
 * step) post the text here and get the decided intent back; this route
 * writes nothing, it only classifies. A bare carrier keyword or bare stop
 * phrase answers from the deterministic fast path without a model call.
 *
 * Auth is the cron bearer (INTERNAL_CRON_SECRET), same as the
 * do-not-contact review route.
 */

import { z } from "zod";
import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { logger } from "@/lib/logger";
import { classifyInboundIntent } from "@/lib/inbound-intent/classify";
import {
  decideInboundIntent,
  fastPathInboundIntent
} from "../../../../../supabase/functions/_shared/inbound_intent";
import { matchesExplicitStopRequest } from "../../../../../supabase/functions/_shared/do_not_contact";

export const maxDuration = 15;
export const runtime = "nodejs";

const bodySchema = z.object({
  businessId: z.string().uuid(),
  text: z.string().max(4_000),
  sourceId: z.string().min(1).max(80).optional()
});

export async function POST(request: Request): Promise<Response> {
  try {
    const body = bodySchema.parse(await request.json());
    if (!assertCronAuth(request)) {
      return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
    }
    const fastPath = fastPathInboundIntent(body.text);
    // A fast-path verdict needs no model call.
    const classified =
      fastPath !== null
        ? null
        : await classifyInboundIntent({ text: body.text, businessId: body.businessId });
    const decided = decideInboundIntent({
      text: body.text,
      fastPath,
      explicitStop: matchesExplicitStopRequest(body.text),
      classified
    });
    logger.info("inbound intent review", {
      businessId: body.businessId,
      action: decided.action,
      source: decided.source
    });
    return successResponse({
      intent: decided.action === "needs_review" ? "other" : decided.action,
      action: decided.action,
      confidence: decided.confidence,
      quote: decided.quote,
      source: decided.source
    });
  } catch (err) {
    return handleRouteError(err);
  }
}
