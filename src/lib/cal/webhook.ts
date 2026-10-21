/**
 * Inbound Cal.com booking webhooks. The URL token is defense in depth.
 * The HMAC over the raw body, keyed by the secret we registered, is the
 * real check. A delivery we understand always answers success so Cal.com
 * does not disable the subscription.
 */
import { fireBookingGoalsForIdentities } from "@/lib/ai-flows/booking-goal-fire";
import { processWebhookFlowEvent } from "@/lib/ai-flows/webhook-events";
import { calBookingPhone, verifyCalWebhookSignature } from "@/lib/cal/client";
import { syncWrittenCalendarsForEvent } from "@/lib/calendar-tools/written-calendar-sync";
import { logger } from "@/lib/logger";
import { createSupabaseServiceClient } from "@/lib/supabase/server";

const CAL_WEBHOOK_TRIGGERS = [
  "BOOKING_CREATED",
  "BOOKING_CANCELLED",
  "BOOKING_RESCHEDULED"
] as const;

type CalWebhookPayload = {
  triggerEvent: string;
  bookingUid: string | null;
  title: string | null;
  startTime: string | null;
  endTime: string | null;
  attendeeName: string | null;
  attendeeEmail: string | null;
  attendeePhone: string | null;
};

function parseCalWebhookPayload(rawBody: string): CalWebhookPayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const root = parsed as Record<string, unknown>;
  const trigger = typeof root.triggerEvent === "string" ? root.triggerEvent : "";
  if (!trigger) return null;
  const payload = root.payload && typeof root.payload === "object" ? (root.payload as Record<string, unknown>) : root;
  const uid = payload.uid ?? payload.bookingId;
  const attendees = Array.isArray(payload.attendees) ? payload.attendees : [];
  const first = attendees[0] && typeof attendees[0] === "object" ? (attendees[0] as Record<string, unknown>) : {};
  return {
    triggerEvent: trigger,
    bookingUid: typeof uid === "string" || typeof uid === "number" ? String(uid) : null,
    title: typeof payload.title === "string" ? payload.title : null,
    startTime: typeof payload.startTime === "string" ? payload.startTime : null,
    endTime: typeof payload.endTime === "string" ? payload.endTime : null,
    attendeeName: typeof first.name === "string" ? first.name : null,
    attendeeEmail: typeof first.email === "string" ? first.email : null,
    attendeePhone: calBookingPhone(payload)
  };
}

function calWebhookAccepted(payload: CalWebhookPayload): boolean {
  return (CAL_WEBHOOK_TRIGGERS as readonly string[]).includes(payload.triggerEvent);
}

/** Move or delete copies when Cal.com changes a booking we also wrote. */
async function syncCalBookingCopies(businessId: string, payload: CalWebhookPayload): Promise<void> {
  try {
    if (!payload.bookingUid) return;
    if (payload.triggerEvent === "BOOKING_CANCELLED") {
      await syncWrittenCalendarsForEvent(businessId, payload.bookingUid, { kind: "cancel" });
      return;
    }
    if (payload.triggerEvent !== "BOOKING_RESCHEDULED") return;
    if (payload.startTime && payload.endTime) {
      await syncWrittenCalendarsForEvent(businessId, payload.bookingUid, {
        kind: "reschedule",
        startIso: payload.startTime,
        endIso: payload.endTime
      });
      return;
    }
    logger.warn("cal webhook: reschedule has no window, copies stay", {
      businessId,
      bookingUid: payload.bookingUid
    });
  } catch (err) {
    // A recognized delivery must still answer success. A throw here would
    // fail the HTTP response, and repeated failures make Cal.com disable
    // the subscription.
    logger.warn("cal webhook: copy sync failed", {
      businessId,
      bookingUid: payload.bookingUid,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

export async function processCalWebhook(
  businessId: string,
  rawBody: string,
  signatureHeader: string | null,
  secret: string | null
): Promise<{ ok: true; ignored?: string } | { ok: false; reason: string }> {
  if (!secret || !verifyCalWebhookSignature(rawBody, signatureHeader, secret)) {
    return { ok: false, reason: "bad_signature" };
  }
  const payload = parseCalWebhookPayload(rawBody);
  if (!payload) return { ok: true, ignored: "unparsed" };
  if (!calWebhookAccepted(payload)) return { ok: true, ignored: payload.triggerEvent };
  await processWebhookFlowEvent(businessId, {
    source: "cal_com",
    eventId: payload.bookingUid ?? undefined,
    data: {
      trigger: payload.triggerEvent,
      booking_uid: payload.bookingUid,
      title: payload.title,
      start: payload.startTime,
      name: payload.attendeeName,
      email: payload.attendeeEmail
    }
  });
  // A page booking (the link Quinn texts) never passes through our book
  // tool, so the appointment_booked goal has to come from this webhook.
  // Cancel does not restart outreach. A reschedule is still a booking.
  if (
    payload.triggerEvent === "BOOKING_CREATED" ||
    payload.triggerEvent === "BOOKING_RESCHEDULED"
  ) {
    const email = payload.attendeeEmail?.trim() || null;
    const phone = payload.attendeePhone?.trim() || null;
    const name = payload.attendeeName?.trim() || null;
    if (email || phone || name) {
      try {
        const db = await createSupabaseServiceClient();
        await fireBookingGoalsForIdentities(db, businessId, [{ email, phone, name }]);
      } catch (err) {
        logger.warn("cal webhook: booking goal firing failed", {
          businessId,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }
  }
  await syncCalBookingCopies(businessId, payload);
  return { ok: true };
}
