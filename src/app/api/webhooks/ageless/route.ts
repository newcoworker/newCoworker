/**
 * POST /api/webhooks/ageless?business=<uuid>&token=<secret>
 *
 * Ageless, or a bridge that has the URL, posts one new contact or booking
 * request. The token is the per-business secret minted when the owner
 * saves the integration. A matching bearer or x-ageless-webhook-token
 * header is accepted too. Two different secrets at once are rejected.
 */
import { z } from "zod";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { rateLimit } from "@/lib/rate-limit";
import { deliverAgelessWebhook } from "@/lib/ageless/webhook";
import { agelessPresentedToken } from "@/lib/ageless/webhook-auth";
import { logger } from "@/lib/logger";

export const dynamic = "force-dynamic";

const MAX_BODY = 64 * 1024;
const businessIdSchema = z.string().uuid();

export async function POST(request: Request) {
  try {
    const url = new URL(request.url);
    const business = businessIdSchema.safeParse(url.searchParams.get("business"));
    if (!business.success) return errorResponse("UNAUTHORIZED", "Missing business");
    const limiter = rateLimit(`ageless-webhook:${business.data}`, {
      interval: 60 * 1000,
      maxRequests: 120
    });
    if (!limiter.success) {
      return errorResponse("CONFLICT", "Rate limit exceeded, retry shortly.", 429);
    }
    const text = await request.text();
    if (text.length > MAX_BODY) {
      return errorResponse("VALIDATION_ERROR", "payload too large (64KB max)", 413);
    }
    let json: unknown = null;
    if (text.length > 0) {
      try {
        json = JSON.parse(text);
      } catch {
        return errorResponse("VALIDATION_ERROR", "body must be JSON");
      }
    }
    const result = await deliverAgelessWebhook({
      businessId: business.data,
      presented: agelessPresentedToken(url, request.headers),
      body: json
    });
    if (!result.ok) {
      return errorResponse(
        result.http === 401 ? "UNAUTHORIZED" : "VALIDATION_ERROR",
        result.message,
        result.http
      );
    }
    return successResponse(result);
  } catch (err) {
    logger.warn("ageless webhook failed", {
      error: err instanceof Error ? err.message : String(err)
    });
    return handleRouteError(err);
  }
}
