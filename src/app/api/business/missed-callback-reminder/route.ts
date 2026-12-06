/**
 * Missed-callback reminder preference (Notifications page).
 *
 * POST { businessId, enabled, windowHours }: toggle whether the sweep
 * reminds the owner or assigned teammate when a lead asked for a callback
 * and nobody called them in time, plus the fallback window in hours for
 * agreements whose promised time could not be parsed (default 24, range
 * 1-168). Default is off for every tenant; see migration
 * 20261204203437_missed_callback_reminder.
 *
 * Auth: manage_settings on the business (owner/manager), admins bypass.
 */
import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { setMissedCallbackReminder } from "@/lib/db/businesses";
import {
  MISSED_CALLBACK_DEFAULT_WINDOW_HOURS,
  MISSED_CALLBACK_MAX_WINDOW_HOURS
} from "@/lib/missed-callback/constants";
import { recordSystemLog } from "@/lib/db/system-logs";

const bodySchema = z.object({
  businessId: z.string().uuid(),
  enabled: z.boolean(),
  windowHours: z
    .number()
    .int()
    .min(1)
    .max(MISSED_CALLBACK_MAX_WINDOW_HOURS)
    .default(MISSED_CALLBACK_DEFAULT_WINDOW_HOURS)
});

export async function POST(request: Request) {
  try {
    const user = await getAuthUser();
    if (!user?.email) return errorResponse("UNAUTHORIZED", "Authentication required");
    const body = bodySchema.parse(await request.json());
    if (!user.isAdmin) await requireBusinessRole(body.businessId, "manage_settings");

    await setMissedCallbackReminder(body.businessId, {
      enabled: body.enabled,
      windowHours: body.windowHours
    });
    // Audit-worthy: flipping this decides whether a missed callback pages
    // anyone at all.
    void recordSystemLog({
      businessId: body.businessId,
      source: "app",
      level: "info",
      event: "missed_callback_reminder_toggled",
      message: `Missed-callback reminder turned ${body.enabled ? "ON" : "OFF"} (window ${body.windowHours}h)`,
      payload: {
        missed_callback_reminder_enabled: body.enabled,
        missed_callback_reminder_window_hours: body.windowHours,
        by: user.email
      }
    });
    return successResponse({ ok: true });
  } catch (err) {
    return handleRouteError(err);
  }
}
