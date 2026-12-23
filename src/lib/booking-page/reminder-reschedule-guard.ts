/**
 * Booking-page reminder reschedule guard (NCPO-132): the same shared
 * guard the ai-flow-worker applies to calendar event_start reminders,
 * applied to public booking-page reminders before claim/send.
 *
 * Signals A and C only: the booking row itself is the anchor
 * (created_at) and carries the manage token for signal A, and the
 * sweep already scans live rows only, so there is no cancelled-row
 * signal B here. The confirmation email always carries the manage
 * link under source booking_reminder, which the shared guard never
 * counts; a human-sent manage link or move statement after the
 * booking was made holds the reminder, the owner is notified once
 * (the caller stamps the claim), and the booking is skipped without
 * claiming either reminder channel, so a later human confirmation can
 * still let the remaining channel send.
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { isVpsReadMode, readMovedRows } from "@/lib/residency/read";
import { dispatchUrgentNotification } from "@/lib/notifications/dispatch";
import { recordSystemLog } from "@/lib/db/system-logs";
import { logger } from "@/lib/logger";
import {
  evaluateReminderRescheduleGuard,
  reminderHeldOwnerMessage,
  smsShortLinkCodes,
  REMINDER_HELD_LOG_EVENT,
  type ReminderGuardDecision,
  type ReminderGuardLookups,
  type ReminderGuardMessage
} from "../../../supabase/functions/_shared/ai_flows/reminder_reschedule_guard";
import { emailIlikePattern } from "../../../supabase/functions/_shared/contact_key";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export type BookingReminderGuardRow = {
  id: string;
  business_id: string;
  attendee_email: string | null;
  attendee_name: string | null;
  start_at: string;
  created_at: string;
  event_id: string | null;
  manage_token: string | null;
  /** E.164 phone from the attendee key, when phone-keyed. */
  phone: string | null;
};

/** Bounded message read per channel; newest first, the guard re-sorts. */
const MESSAGE_LIMIT = 200;

/**
 * Decide whether this booking's reminder is held. Lookup errors
 * propagate; the caller fails open (send, warn log).
 */
export async function bookingReminderGuardDecision(
  db: SupabaseClient,
  row: BookingReminderGuardRow,
  nowMs: number
): Promise<ReminderGuardDecision> {
  const phone = row.phone;
  const email = row.attendee_email?.trim().toLowerCase() || null;
  const attendeeKeys: string[] = [];
  if (phone !== null) attendeeKeys.push(`phone:${phone}`);
  if (email !== null) attendeeKeys.push(`email:${email}`);

  const loadMessages: ReminderGuardLookups["loadMessages"] = async (windowStartIso) => {
    const messages: ReminderGuardMessage[] = [];
    const vps = await isVpsReadMode(row.business_id, db);
    if (phone !== null) {
      type SmsRow = {
        id?: string;
        body?: string | null;
        source?: string | null;
        created_at?: string | null;
        to_e164?: string | null;
      };
      let rows: SmsRow[];
      if (vps) {
        rows = await readMovedRows<SmsRow>(row.business_id, {
          table: "sms_outbound_log",
          columns: ["id", "body", "source", "created_at", "to_e164"],
          filters: [
            { column: "business_id", op: "eq", value: row.business_id },
            { column: "to_e164", op: "eq", value: phone },
            { column: "deleted_at", op: "is", value: null },
            { column: "created_at", op: "gte", value: windowStartIso }
          ],
          order: [{ column: "created_at", ascending: false }],
          limit: MESSAGE_LIMIT
        });
      } else {
        const { data, error } = await db
          .from("sms_outbound_log")
          .select("id,body,source,created_at,to_e164")
          .eq("business_id", row.business_id)
          .eq("to_e164", phone)
          .is("deleted_at", null)
          .gte("created_at", windowStartIso)
          .order("created_at", { ascending: false })
          .limit(MESSAGE_LIMIT);
        if (error) throw new Error(`booking reminder guard sms lookup: ${error.message}`);
        rows = (data ?? []) as SmsRow[];
      }
      const codes = [...new Set(rows.flatMap((r) => smsShortLinkCodes(r.body ?? "")))];
      const resolved = new Map<string, string>();
      if (codes.length > 0) {
        const { data, error } = await db
          .from("sms_links")
          .select("short_code,original_url")
          .eq("business_id", row.business_id)
          .in("short_code", codes)
          .limit(codes.length);
        if (error) throw new Error(`booking reminder guard short link lookup: ${error.message}`);
        for (const link of (data ?? []) as Array<Record<string, unknown>>) {
          if (typeof link.short_code === "string" && typeof link.original_url === "string") {
            resolved.set(link.short_code, link.original_url);
          }
        }
      }
      for (const r of rows) {
        messages.push({
          id: r.id ?? "",
          channel: "sms",
          source: r.source ?? "",
          body: r.body ?? "",
          createdAt: r.created_at ?? "",
          toPhone: r.to_e164 ?? phone,
          resolvedUrls: smsShortLinkCodes(r.body ?? "")
            .map((code) => resolved.get(code))
            .filter((url): url is string => url !== undefined)
        });
      }
    }
    if (email !== null) {
      type EmailRow = {
        id?: string;
        subject?: string | null;
        body_preview?: string | null;
        body_full?: string | null;
        source?: string | null;
        created_at?: string | null;
        to_email?: string | null;
      };
      let rows: EmailRow[];
      if (vps) {
        rows = await readMovedRows<EmailRow>(row.business_id, {
          table: "email_log",
          columns: ["id", "subject", "body_preview", "body_full", "source", "created_at", "to_email"],
          filters: [
            { column: "business_id", op: "eq", value: row.business_id },
            { column: "direction", op: "eq", value: "outbound" },
            { column: "to_email", op: "ilike", value: emailIlikePattern(email) },
            { column: "deleted_at", op: "is", value: null },
            { column: "created_at", op: "gte", value: windowStartIso }
          ],
          order: [{ column: "created_at", ascending: false }],
          limit: MESSAGE_LIMIT
        });
      } else {
        const { data, error } = await db
          .from("email_log")
          .select("id,subject,body_preview,body_full,source,created_at,to_email")
          .eq("business_id", row.business_id)
          .eq("direction", "outbound")
          .ilike("to_email", emailIlikePattern(email))
          .is("deleted_at", null)
          .gte("created_at", windowStartIso)
          .order("created_at", { ascending: false })
          .limit(MESSAGE_LIMIT);
        if (error) throw new Error(`booking reminder guard email lookup: ${error.message}`);
        rows = (data ?? []) as EmailRow[];
      }
      for (const r of rows) {
        messages.push({
          id: r.id ?? "",
          channel: "email",
          source: r.source ?? "",
          body: [r.subject ?? "", r.body_full ?? r.body_preview ?? ""]
            .filter((part) => part.length > 0)
            .join("\n"),
          createdAt: r.created_at ?? "",
          toEmail: r.to_email ?? email
        });
      }
    }
    return messages;
  };

  const loadLaterBookings: ReminderGuardLookups["loadLaterBookings"] = async (windowStartIso) => {
    const rows = new Map<string, Record<string, unknown>>();
    const collect = async (
      query: PromiseLike<{ data: unknown; error: { message: string } | null }>
    ): Promise<void> => {
      const { data, error } = await query;
      if (error) throw new Error(`booking reminder guard later booking lookup: ${error.message}`);
      for (const r of (data ?? []) as Array<Record<string, unknown>>) {
        if (typeof r.id === "string") rows.set(r.id, r);
      }
    };
    const columns = "id,event_id,created_at,start_at";
    if (attendeeKeys.length > 0) {
      await collect(
        db
          .from("calendar_booking_dedupe")
          .select(columns)
          .eq("business_id", row.business_id)
          .in("attendee_key", attendeeKeys)
          .gt("created_at", windowStartIso)
          .is("cancelled_at", null)
          .order("created_at", { ascending: true })
          .limit(50)
      );
    }
    if (email !== null) {
      await collect(
        db
          .from("calendar_booking_dedupe")
          .select(columns)
          .eq("business_id", row.business_id)
          .ilike("attendee_email", emailIlikePattern(email))
          .gt("created_at", windowStartIso)
          .is("cancelled_at", null)
          .order("created_at", { ascending: true })
          .limit(50)
      );
    }
    return [...rows.values()].map((r) => ({
      id: r.id as string,
      eventId: typeof r.event_id === "string" ? r.event_id : null,
      createdAt: typeof r.created_at === "string" ? r.created_at : "",
      startAt: typeof r.start_at === "string" ? r.start_at : null
    }));
  };

  return evaluateReminderRescheduleGuard(
    {
      windowText: "",
      manageToken: row.manage_token,
      eventId: row.event_id,
      startsAt: row.start_at,
      nowIso: new Date(nowMs).toISOString(),
      inviteePhone: phone,
      inviteeEmail: email
    },
    {
      loadAnchor: async () => ({ anchorIso: row.created_at }),
      loadMessages,
      loadLaterBookings
    }
  );
}

/**
 * Owner notice plus system log for a held booking-page reminder. The
 * caller claims the notify-once stamp first, so this runs once per
 * booking. A dispatch failure is logged, never thrown into the sweep:
 * the reminder stays held either way.
 */
export async function notifyBookingReminderHeld(
  row: BookingReminderGuardRow,
  decision: Extract<ReminderGuardDecision, { action: "skip" }>
): Promise<void> {
  const who = row.attendee_name?.trim() || row.attendee_email || row.phone || "the attendee";
  const message = reminderHeldOwnerMessage({ who, kind: decision.kind });
  await recordSystemLog({
    businessId: row.business_id,
    source: "booking",
    level: "info",
    event: REMINDER_HELD_LOG_EVENT,
    message:
      decision.kind === "cancelled"
        ? "Booking-page reminder held: the booking was cancelled, so the reminder was not sent"
        : "Booking-page reminder held: a reschedule was already requested for this booking, so the reminder was not sent",
    payload: {
      booking_id: row.id,
      event_id: row.event_id,
      signal: decision.signal,
      kind: decision.kind,
      matched_id: decision.matchedId,
      matched_at: decision.matchedAt,
      starts_at: row.start_at
    }
  });
  try {
    await dispatchUrgentNotification({
      businessId: row.business_id,
      summary: message,
      kind: "booking_reminder_held",
      payload: {
        booking_id: row.id,
        event_id: row.event_id,
        signal: decision.signal,
        kind: decision.kind
      },
      contactE164: row.phone
    });
  } catch (err) {
    logger.warn("booking-reminders: owner notice for held reminder failed", {
      businessId: row.business_id,
      bookingId: row.id,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}
