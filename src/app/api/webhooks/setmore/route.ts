/**
 * POST /api/webhooks/setmore?business=<uuid>&token=<secret>
 *
 * Zapier posts Setmore appointment created, rescheduled, and cancelled
 * events here. The URL secret is enough. When X-Setmore-Signature is also
 * sent, it must be the HMAC-SHA256 hex of the raw body (optional sha256=
 * prefix). Sending both means both have to pass.
 */
import { z } from "zod";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { getSetmoreSettings } from "@/lib/setmore/db";
import { consumeSetmoreWebhookRate, deliverSetmoreWebhook } from "@/lib/setmore/deliver";
import { parseSetmoreWebhookBody } from "@/lib/setmore/webhook-parse";
import { setmoreWebhookAuthorized } from "@/lib/setmore/urls";
import { logger } from "@/lib/logger";

export const dynamic = "force-dynamic";

const MAX_BODY = 64 * 1024;
const businessIdSchema = z.string().uuid();

function presentedToken(url: URL, request: Request): string | null | "conflict" {
  const query = (url.searchParams.get("token") ?? "").trim();
  const authorization = request.headers.get("authorization") ?? "";
  const bearer = /^Bearer\s+/i.test(authorization)
    ? authorization.replace(/^Bearer\s+/i, "").trim()
    : "";
  const header = (request.headers.get("x-setmore-webhook-secret") ?? "").trim();
  const parts = [query, bearer, header].filter((part) => part.length > 0);
  if (parts.length === 0) return null;
  if (parts.some((part) => part !== parts[0])) return "conflict";
  return parts[0];
}

export async function POST(request: Request) {
  try {
    const url = new URL(request.url);
    const business = businessIdSchema.safeParse(url.searchParams.get("business"));
    if (!business.success) return errorResponse("UNAUTHORIZED", "Missing business");
    const businessId = business.data;

    const limiter = consumeSetmoreWebhookRate(businessId);
    if (!limiter.allowed) return errorResponse("CONFLICT", "Rate limit exceeded, retry shortly.", 429);

    const row = await getSetmoreSettings(businessId);
    if (!row) return errorResponse("UNAUTHORIZED", "Invalid webhook token");

    const text = await request.text();
    if (text.length > MAX_BODY) {
      return errorResponse("VALIDATION_ERROR", "payload too large (64KB max)", 413);
    }
    const token = presentedToken(url, request);
    if (token === "conflict") return errorResponse("UNAUTHORIZED", "Invalid webhook token");
    const signature = request.headers.get("x-setmore-signature");
    if (
      !setmoreWebhookAuthorized({
        secret: row.webhook_secret,
        token,
        signature,
        rawBody: text
      })
    ) {
      return errorResponse("UNAUTHORIZED", "Invalid webhook token");
    }

    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      return errorResponse("VALIDATION_ERROR", "body must be JSON");
    }
    const event = parseSetmoreWebhookBody(json);
    if ("error" in event) return errorResponse("VALIDATION_ERROR", event.error);
    const result = await deliverSetmoreWebhook(businessId, event);
    if (!result.ok) return errorResponse("VALIDATION_ERROR", "start and end are required");
    return successResponse(result);
  } catch (err) {
    logger.warn("setmore webhook failed", {
      error: err instanceof Error ? err.message : String(err)
    });
    return handleRouteError(err);
  }
}
