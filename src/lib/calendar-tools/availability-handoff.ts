/**
 * Team alert when a lead accepted a time and the chosen calendar could not
 * confirm it. Uses the business's normal urgent-alert channels. Best-effort:
 * a notify failure must not change the reply the lead already receives.
 *
 * Unit tests set VITEST, so the default caller does not page a real owner.
 * `deliverAvailabilityHandoff` is the part those tests call directly.
 */
import { logger } from "@/lib/logger";

const SUMMARY =
  "A lead accepted a time and the calendar check could not confirm it. Please follow up.";

export function availabilityAlertsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.VITEST !== "true" && env.VITEST !== "1";
}

export async function deliverAvailabilityHandoff(businessId: string, reason: string): Promise<void> {
  try {
    const { dispatchUrgentNotification } = await import("@/lib/notifications/dispatch");
    await dispatchUrgentNotification({
      businessId,
      kind: "urgent_alert",
      summary: SUMMARY,
      emailSubject: "Calendar check needs a person",
      smsBody: SUMMARY,
      payload: { source: "availability_confirmation", reason }
    });
  } catch (err) {
    logger.warn("availability handoff notify failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

export async function notifyAvailabilityHandoff(
  businessId: string,
  reason: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  if (!availabilityAlertsEnabled(env)) return;
  await deliverAvailabilityHandoff(businessId, reason);
}
