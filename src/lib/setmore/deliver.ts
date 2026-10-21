/**
 * Apply one Setmore webhook event.
 *
 * The busy block is the part the scheduler needs within seconds. AiFlow
 * webhook triggers, the appointment_booked goal, and calendar triggers are
 * best-effort beside it: one of them failing must not drop the block.
 * A dashboard test writes the block and then deletes it, and skips the
 * flow side effects so a sample event never texts a lead.
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { processWebhookFlowEvent } from "@/lib/ai-flows/webhook-events";
import { fireBookingGoalsForIdentities } from "@/lib/ai-flows/booking-goal-fire";
import { fireCalendarTriggersForPushedEvent } from "@/lib/ai-flows/calendar-poll";
import type { CalendarEventInput } from "@/lib/ai-flows/trigger-eval";
import {
  cancelSetmoreBusyBlock,
  deleteSetmoreBusyBlock,
  ensureSetmoreSettings,
  touchSetmoreWebhook,
  upsertSetmoreBusyBlock
} from "@/lib/setmore/db";
import { rateLimit } from "@/lib/rate-limit";
import type { ParsedSetmoreWebhook } from "@/lib/setmore/webhook-parse";
import {
  syncWrittenCalendarsForEvent,
  type WrittenCalendarChange
} from "@/lib/calendar-tools/written-calendar-sync";
import { logger } from "@/lib/logger";

const SETMORE_WEBHOOK_RATE = { interval: 60 * 1000, maxRequests: 120 };

export function consumeSetmoreWebhookRate(businessId: string): { allowed: boolean } {
  const result = rateLimit(`setmore-webhook:${businessId}`, SETMORE_WEBHOOK_RATE);
  return { allowed: result.success };
}

type SetmoreDeliveryResult =
  | {
      ok: true;
      stored: boolean;
      action: ParsedSetmoreWebhook["action"];
      externalId: string;
      flowsEnqueued: number;
      goalsFired: number;
      triggerRuns: number;
    }
  | { ok: false; detail: "missing_times" };

function toCalendarEvent(event: ParsedSetmoreWebhook, nowIso: string): CalendarEventInput {
  const cancelled = event.action === "cancelled";
  return {
    id: `setmore:${event.externalId}`,
    title: event.title || event.serviceName || "Setmore appointment",
    description: [event.customerName, event.customerEmail, event.customerPhone]
      .filter((part): part is string => Boolean(part))
      .join("\n"),
    attendees: event.customerEmail ? [event.customerEmail] : [],
    startIso: event.startsAt ?? undefined,
    endIso: event.endsAt ?? undefined,
    createdIso: cancelled ? undefined : nowIso,
    updatedIso: cancelled ? nowIso : undefined,
    cancelled,
    calendar: "primary"
  };
}

export async function deliverSetmoreWebhook(
  businessId: string,
  event: ParsedSetmoreWebhook,
  opts: { effects?: boolean } = {}
): Promise<SetmoreDeliveryResult> {
  const effects = opts.effects !== false;
  const startsAt = event.startsAt;
  const endsAt = event.endsAt;

  let stored = false;
  let copyChange: WrittenCalendarChange | null = null;
  if (!startsAt || !endsAt) {
    if (event.action !== "cancelled") return { ok: false, detail: "missing_times" };
    stored = await cancelSetmoreBusyBlock(businessId, "zapier", event.externalId);
    copyChange = { kind: "cancel" };
  } else {
    await upsertSetmoreBusyBlock(businessId, {
      source: "zapier",
      externalId: event.externalId,
      status: event.action === "cancelled" ? "cancelled" : "active",
      startsAt,
      endsAt,
      title: event.title,
      customerName: event.customerName,
      customerEmail: event.customerEmail,
      customerPhone: event.customerPhone,
      serviceName: event.serviceName,
      staffName: event.staffName
    });
    stored = true;
    if (event.action === "cancelled") copyChange = { kind: "cancel" };
    else if (event.action === "rescheduled") {
      copyChange = { kind: "reschedule", startIso: startsAt, endIso: endsAt };
    }
  }
  await touchSetmoreWebhook(businessId);

  let flowsEnqueued = 0;
  let goalsFired = 0;
  let triggerRuns = 0;
  if (!effects) {
    return {
      ok: true,
      stored,
      action: event.action,
      externalId: event.externalId,
      flowsEnqueued,
      goalsFired,
      triggerRuns
    };
  }

  if (copyChange) {
    await syncWrittenCalendarsForEvent(businessId, event.externalId, copyChange);
  }

  try {
    const flow = await processWebhookFlowEvent(businessId, {
      source: "setmore",
      eventId: `setmore:${event.externalId}:${event.action}:${event.startsAt ?? ""}`,
      data: {
        action: event.action,
        id: event.externalId,
        start: event.startsAt,
        end: event.endsAt,
        customer_name: event.customerName,
        customer_email: event.customerEmail,
        customer_phone: event.customerPhone,
        service: event.serviceName,
        staff: event.staffName
      }
    });
    flowsEnqueued = flow.enqueued;
  } catch (err) {
    logger.warn("setmore webhook: flow event failed", {
      businessId,
      externalId: event.externalId,
      error: err instanceof Error ? err.message : String(err)
    });
  }

  if (event.action === "created" && (event.customerPhone || event.customerEmail)) {
    try {
      const db = await createSupabaseServiceClient();
      const fired = await fireBookingGoalsForIdentities(db, businessId, [
        { phone: event.customerPhone, email: event.customerEmail }
      ]);
      goalsFired = fired.goalsFired;
    } catch (err) {
      logger.warn("setmore webhook: booking goal failed", {
        businessId,
        externalId: event.externalId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  if (event.action === "created" || event.action === "cancelled") {
    try {
      const db = await createSupabaseServiceClient();
      const nowIso = new Date().toISOString();
      triggerRuns = await fireCalendarTriggersForPushedEvent(
        db,
        businessId,
        toCalendarEvent(event, nowIso),
        Date.now()
      );
    } catch (err) {
      logger.warn("setmore webhook: calendar trigger failed", {
        businessId,
        externalId: event.externalId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  return {
    ok: true,
    stored,
    action: event.action,
    externalId: event.externalId,
    flowsEnqueued,
    goalsFired,
    triggerRuns
  };
}

/** Sample cancellation the dashboard test button runs, then removes. */
export async function runSetmoreWebhookTest(
  businessId: string
): Promise<{ ok: true; externalId: string }> {
  await ensureSetmoreSettings(businessId);
  const externalId = `dashboard-test-${Date.now()}`;
  const startsAt = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const endsAt = new Date(Date.now() - 24 * 60 * 60 * 1000 + 60 * 1000).toISOString();
  await deliverSetmoreWebhook(
    businessId,
    {
      action: "cancelled",
      externalId,
      startsAt,
      endsAt,
      title: "Setmore test",
      customerName: null,
      customerEmail: null,
      customerPhone: null,
      serviceName: null,
      staffName: null
    },
    { effects: false }
  );
  await deleteSetmoreBusyBlock(businessId, "zapier", externalId);
  return { ok: true, externalId };
}
