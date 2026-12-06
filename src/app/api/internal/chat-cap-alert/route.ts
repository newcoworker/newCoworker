/**
 * Internal endpoint the chat worker calls on claim-time over-cap detection.
 *
 * Why this exists: the meter's fuse (fuse_newly_tripped in
 * owner_chat_record_spend / owner_chat_ai_settle) only trips on a Gemini
 * spend write that crosses the cap. After the cap is crossed all turns go
 * local ($0, unmetered), so no further metered write ever trips it, and a
 * tenant whose spend crossed the cap on a turn the meter never saw gets no
 * alert at all (BA Fitness: $10.018535 spent vs a $10.00 cap, no
 * chat_spend alert row). The chat worker detects over-cap at claim time
 * before it routes the turn, and calls here so the once-per-period alert
 * fires from the detection point instead of the fuse.
 *
 * Call chain:
 *   VPS chat-worker (claim-time over-cap detection) → this route
 *     → sendCapAlertOnce (kind chat_spend)
 *
 * Auth: `Authorization: Bearer <INTERNAL_CRON_SECRET>`, same shape and
 * same secret as /api/internal/dashboard-chat-summarize (trusted internal
 * traffic only; the worker holds the secret as WORKER_VERCEL_BEARER).
 *
 * Fire-and-forget safe: returns 200 even when the alert was already sent
 * this period, mark_usage_cap_alert dedupes once per business/kind/period.
 */

import { z } from "zod";
import { assertCronAuth } from "@/lib/cron-auth";
import {
  errorResponse,
  handleRouteError,
  successResponse
} from "@/lib/api-response";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { sendCapAlertOnce } from "../../../../../supabase/functions/_shared/cap_alerts";
import { notificationsWebhookBearer } from "@/lib/notifications/webhook-bearer";

export const maxDuration = 60;
export const runtime = "nodejs";

const bodySchema = z.object({
  businessId: z.string().uuid(),
  // Billing-period key for chat spend (the period start the detector
  // resolved, e.g. the subscription's current month-window start).
  periodStart: z.string().min(1).max(100),
  surface: z.string().min(1).max(100),
  over_cap_behavior: z.enum(["local", "pause"])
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

  try {
    const db = await createSupabaseServiceClient();
    const result = await sendCapAlertOnce(db, {
      businessId: body.businessId,
      kind: "chat_spend",
      periodKey: body.periodStart,
      notifyUrl: `${process.env.NEXT_PUBLIC_SUPABASE_URL ?? ""}/functions/v1/notifications`,
      bearer: notificationsWebhookBearer(),
      payload: { surface: body.surface, over_cap_behavior: body.over_cap_behavior }
    });
    // 200 even when the alert was already sent this period: the worker
    // fire-and-forgets this call, and dedupe is the expected outcome on
    // every detection after the first.
    return successResponse({ alerted: result === "sent", result });
  } catch (err) {
    return handleRouteError(err);
  }
}
