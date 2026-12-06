/**
 * Buy one tenant's SMS pack immediately.
 *
 * A metered send that just hit the monthly cap calls this before it tells
 * the owner texting is paused or drops the message. The cron sweep is the
 * backstop; this is the same claim and charge, for the business that is
 * blocked right now.
 *
 * Bearers: `Authorization: Bearer <INTERNAL_CRON_SECRET>` for Edge and app
 * senders, or `Authorization: Bearer <VOICE_BRIDGE_SMS_RELOAD_SECRET>` for
 * the voice bridge. The bridge secret is accepted only by this route.
 */

import { assertCronAuth } from "@/lib/cron-auth";
import { assertVoiceBridgeSmsReloadAuth } from "@/lib/voice-bridge-sms-reload-auth";
import { errorResponse, successResponse } from "@/lib/api-response";
import { reloadUsagePackNow } from "@/lib/billing/auto-reload-sweep";

export const maxDuration = 60;
export const runtime = "nodejs";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: Request): Promise<Response> {
  if (!assertCronAuth(request) && !assertVoiceBridgeSmsReloadAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorResponse("VALIDATION_ERROR", "Expected a JSON body", 400);
  }
  const record = body as { businessId?: unknown; category?: unknown };
  if (typeof record?.businessId !== "string" || !UUID_RE.test(record.businessId)) {
    return errorResponse("VALIDATION_ERROR", "businessId is required", 400);
  }
  if (record.category !== undefined && record.category !== "sms") {
    return errorResponse("VALIDATION_ERROR", "category must be sms", 400);
  }

  const result = await reloadUsagePackNow(record.businessId);
  return successResponse(result);
}
