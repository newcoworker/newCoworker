/**
 * Team alert when a lead accepted a time and the chosen calendar could not
 * confirm it. Uses the business's normal urgent-alert channels. Best-effort:
 * a notify failure must not change the reply the lead already receives.
 *
 * Unit tests set VITEST, so the default caller does not page a real owner.
 * Tests pass a production-like env to exercise the send and the failure log.
 */
import { logger } from "@/lib/logger";

const SUMMARY =
  "A lead accepted a time and the calendar check could not confirm it. Please follow up.";

function availabilityAlertsEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.VITEST !== "true" && env.VITEST !== "1";
}

async function deliverAvailabilityHandoff(businessId: string, reason: string): Promise<void> {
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

export type AvailabilityQuestionHandoff = {
  businessId: string;
  reason: string;
  leadLabel?: string | null;
  customerPhone?: string | null;
  windowLabel: string;
  inboundPreview: string;
  alertSinceIso?: string | null;
};

/**
 * The one owner alert for an availability question with no open slot in
 * the asked window. Only this handoff's own alert (urgent_alert stamped
 * payload source "availability_question") since the job arrived dedupes
 * a retry; an unrelated alert about the same lead never suppresses it
 * (Bugbot, PR #2590). The worker suppresses reasoning escalation for a
 * handled question, so this is the only remaining alert path.
 */
export async function notifyAvailabilityQuestionHandoff(
  input: AvailabilityQuestionHandoff,
  env: NodeJS.ProcessEnv = process.env
): Promise<boolean> {
  if (!availabilityAlertsEnabled(env)) return false;
  const phone = input.customerPhone?.trim() || null;
  if (phone) {
    try {
      const sinceMs = Date.parse(input.alertSinceIso ?? "");
      const windowMs = Number.isFinite(sinceMs)
        ? Math.min(Math.max(Date.now() - sinceMs + 60_000, 5 * 60_000), 24 * 60 * 60_000)
        : 30 * 60_000;
      const { listRecentAlertsAbout } = await import("@/lib/db/notifications");
      const recent = await listRecentAlertsAbout(
        input.businessId,
        "urgent_alert",
        phone,
        windowMs,
        undefined,
        "availability_question"
      );
      if (recent.events > 0) return false;
    } catch (err) {
      logger.warn("availability question alert dedupe read failed, sending anyway", {
        businessId: input.businessId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }
  const label = input.leadLabel?.trim() || phone || "A lead";
  const who = phone && label !== phone ? `${label} (${phone})` : label;
  const summary =
    `Availability question needs a person: ${who} asked about ${input.windowLabel}. ` +
    "No open time was found in that window. Please reach out.";
  try {
    const { dispatchUrgentNotification } = await import("@/lib/notifications/dispatch");
    const { results } = await dispatchUrgentNotification({
      businessId: input.businessId,
      kind: "urgent_alert",
      contactE164: phone,
      leadLabel: input.leadLabel?.trim() || null,
      summary,
      emailSubject: `Availability question from ${label}`,
      emailBody:
        `${summary}\n\nThey asked: "${input.inboundPreview.slice(0, 300)}"`,
      smsBody: summary,
      payload: {
        source: "availability_question",
        reason: input.reason,
        windowLabel: input.windowLabel,
        inboundPreview: input.inboundPreview.slice(0, 300)
      }
    });
    return results.some((result) => result.status === "sent");
  } catch (err) {
    logger.warn("availability question handoff notify failed", {
      businessId: input.businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return false;
  }
}
