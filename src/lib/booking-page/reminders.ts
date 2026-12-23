/**
 * Booking reminders: the email a day out and the text a couple of hours
 * out, for appointments made on the public page.
 *
 * Why both channels: email carries the video link and the manage link a
 * text cannot fit, and a text is what actually gets read on the day. Owners
 * set the lead times per page (0 turns off just that channel).
 *
 * Idempotence is the whole game here. Every send is stamped on the booking
 * row BEFORE it goes out, so an overlapping tick, a retry, or a redeploy
 * mid-sweep can never text the same person twice: an owner would rather a
 * reminder be missed than doubled.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { getBusiness } from "@/lib/db/businesses";
import {
  BOOKING_PAGE_SOURCE,
  DASHBOARD_BOOKING_SOURCE,
  bookingPageDisplayName,
  getBookingPageById,
  getBookingPageForBusiness,
  type BookingPageRow
} from "@/lib/booking-page/db";
import { buildBookingConfirmationEmail } from "@/lib/email/templates/booking-confirmation";
import {
  bookingClockLabel,
  bookingDateLabel,
  relativeDayLabel,
  renderBookingCopy
} from "@/lib/booking-page/branding";
import { sendFromOwnerMailbox } from "@/lib/email/owner-mailbox";
import { recordOutboundAssistantEmail } from "@/lib/db/email-log";
import { getTelnyxMessagingForBusiness, sendTelnyxSms } from "@/lib/telnyx/messaging";
import { checkSmsOptOut } from "@/lib/sms/opt-outs";
import { checkDoNotContactByEmail, checkDoNotContactByPhone } from "@/lib/do-not-contact/guard";
import { getZoomJoinUrl } from "@/lib/zoom/meetings";
import { bookingTimeLabel } from "@/lib/email/templates/booking-confirmation";
import { getContactLanguage } from "@/lib/db/contact-language";
import { fmtEmail } from "@/lib/i18n/email-copy";
import type { AppLocale } from "@/i18n/routing";
import { logger } from "@/lib/logger";
import {
  bookingReminderGuardDecision,
  notifyBookingReminderHeld
} from "@/lib/booking-page/reminder-reschedule-guard";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export type ReminderChannel = "email" | "sms";

export type BookingReminderResult = {
  scanned: number;
  emailsSent: number;
  textsSent: number;
  skipped: number;
};

/** How far ahead the sweep looks. Wider than the largest lead time. */
export const REMINDER_SCAN_HOURS = 7 * 24 + 2;

/** Per-pass ceiling, so one busy tenant cannot starve the rest. */
export const REMINDER_BATCH_LIMIT = 200;

type ReminderRow = {
  id: string;
  business_id: string;
  attendee_key: string;
  attendee_email: string | null;
  attendee_name: string | null;
  start_at: string;
  duration_minutes: number | null;
  zoom_meeting_id: string | null;
  meet_join_url: string | null;
  manage_token: string | null;
  event_id: string | null;
  created_at: string;
  /** The page the booking was made on; null on rows written before it was stamped. */
  booking_page_id?: string | null;
  reminders_sent: Record<string, unknown> | null;
};

const COLUMNS =
  "id,business_id,attendee_key,attendee_email,attendee_name,start_at," +
  "duration_minutes,zoom_meeting_id,meet_join_url,manage_token,booking_page_id,reminders_sent,event_id,created_at";

/** SMS reminder copy. Kept beside the email catalog entry it mirrors. */
function reminderSmsCopy(locale: AppLocale): { body: string; change: string } {
  return locale === "es"
    ? {
        body: "Recordatorio: tu cita con {business} es {when}.",
        change: "Cámbiala aquí: {url}"
      }
    : {
        body: "Reminder: your appointment with {business} is {when}.",
        change: "Change it here: {url}"
      };
}

/**
 * Language for one booking's reminders: the contact's stored preference
 * when there is one, else English. Phone-keyed lookups only, which is what
 * the contacts table is keyed on.
 */
async function contactLocale(row: ReminderRow, db: SupabaseClient): Promise<AppLocale> {
  const phone = attendeePhoneFromKey(row.attendee_key);
  if (!phone) return "en";
  try {
    const language = await getContactLanguage(row.business_id, phone, db);
    return language.preferred_language === "es" ? "es" : "en";
  } catch {
    return "en";
  }
}

/** Phone from the ledger's attendee key, when it is phone-keyed. */
export function attendeePhoneFromKey(attendeeKey: string): string | null {
  return attendeeKey.startsWith("phone:") ? attendeeKey.slice("phone:".length) : null;
}

/**
 * Is this channel's reminder due for a booking starting at `startMs`?
 * Due means "inside the lead window and not yet past the appointment": a
 * sweep that missed its exact moment (outage, cold start) still sends,
 * because a late reminder beats none.
 */
export function reminderDue(
  startMs: number,
  leadHours: number,
  nowMs: number
): boolean {
  if (leadHours <= 0) return false;
  if (startMs <= nowMs) return false;
  return startMs - nowMs <= leadHours * 60 * 60 * 1000;
}

/** Rows whose appointment is inside the scan window, soonest first. */
async function upcomingBookings(db: SupabaseClient, nowMs: number): Promise<ReminderRow[]> {
  const { data, error } = await db
    .from("calendar_booking_dedupe")
    .select(COLUMNS)
    .not("event_id", "is", null)
    .is("cancelled_at", null)
    // Page bookings and owner-created dashboard bookings. Both go through
    // the same submit path, so the attendee gets the same reminders. AI,
    // voice, and synced provider appointments stay out: those attendees
    // never opted in. Keyed on the provenance stamp rather than the manage
    // token, so a booking whose manage-link stamp failed still gets reminded.
    .in("booking_source", [BOOKING_PAGE_SOURCE, DASHBOARD_BOOKING_SOURCE])
    .gte("start_at", new Date(nowMs).toISOString())
    .lt("start_at", new Date(nowMs + REMINDER_SCAN_HOURS * 60 * 60 * 1000).toISOString())
    .order("start_at", { ascending: true })
    .limit(REMINDER_BATCH_LIMIT);
  if (error) throw new Error(`upcomingBookings: ${error.message}`);
  return (data ?? []) as unknown as ReminderRow[];
}

/**
 * Claim one channel's reminder for one booking. Conditional on the stamp
 * still being absent, so two overlapping passes cannot both send: the
 * loser's update matches no row.
 */
async function claimReminder(
  db: SupabaseClient,
  row: ReminderRow,
  // "reschedule_guard" is the notify-once stamp for a held reminder: the
  // same atomic jsonb claim, under a key no channel reader consults.
  channel: ReminderChannel | "reschedule_guard"
): Promise<boolean> {
  // Server-side jsonb concat, not a read-modify-write: spreading the scan
  // row's stamps here would let the second channel's write drop the first
  // channel's stamp (which a later pass would then re-send), and the
  // WHERE clause inside the function is what makes the claim atomic.
  const { data, error } = await db.rpc("claim_booking_reminder", {
    p_booking_id: row.id,
    p_channel: channel
  });
  if (error) throw new Error(`claimReminder: ${error.message}`);
  return data === true;
}

/**
 * The video join link for a booking. Zoom first, matching the booking
 * core's precedence. Only Zoom needs the round trip (its live URL carries
 * a `?pwd=` the id cannot reproduce); a Meet link was stored outright at
 * booking time, so a Meet booking costs this sweep no provider call at all.
 */
async function joinUrlForRow(row: ReminderRow): Promise<string | null> {
  return row.zoom_meeting_id
    ? await getZoomJoinUrl(row.business_id, row.zoom_meeting_id)
    : row.meet_join_url;
}

/** Placeholder values for a page's custom reminder text. */
function reminderCopyVars(
  row: ReminderRow,
  businessTimeZone: string,
  siteUrl: string,
  joinUrl: string | null,
  locale: AppLocale
) {
  const manageUrl = row.manage_token ? `${siteUrl}/book/manage/${row.manage_token}` : null;
  return {
    date: bookingDateLabel(row.start_at, businessTimeZone, locale),
    time: bookingClockLabel(row.start_at, businessTimeZone, locale),
    timezone: businessTimeZone,
    relativeTime: relativeDayLabel(row.start_at, businessTimeZone, Date.now(), locale),
    meetingLink: joinUrl ?? "",
    rescheduleLink: manageUrl ?? ""
  };
}

async function sendEmailReminder(
  row: ReminderRow,
  businessName: string,
  brandLogoUrl: string | null,
  hidePlatformSignature: boolean,
  businessTimeZone: string,
  siteUrl: string,
  locale: AppLocale,
  customBody?: string | null,
  senderDisplayName?: string | null,
  replyToEmail?: string | null,
  db?: SupabaseClient
): Promise<boolean> {
  /* c8 ignore next -- callers gate on attendee_email before claiming */
  if (!row.attendee_email) return false;
  // Do-not-contact flag OR DNC tag, fail closed like the SMS gate below:
  // a flagged contact or a tagged one gets no reminder email either.
  const dnc = await checkDoNotContactByEmail(row.business_id, row.attendee_email, db);
  if (!dnc.ok || dnc.blocked) return false;
  // The booking's phone (when the key is phone-keyed) is the same person:
  // a flag or DNC tag stored on their phone contact blocks the email too.
  const keyedPhone = attendeePhoneFromKey(row.attendee_key);
  if (keyedPhone) {
    const dncByPhone = await checkDoNotContactByPhone(row.business_id, keyedPhone, db);
    if (!dncByPhone.ok || dncByPhone.blocked) return false;
  }
  const joinUrl = await joinUrlForRow(row);
  const manageUrl = row.manage_token ? `${siteUrl}/book/manage/${row.manage_token}` : null;
  const email = buildBookingConfirmationEmail({
    kind: "reminder",
    businessName,
    brandLogoUrl,
    hidePlatformSignature,
    customBody: customBody ?? null,
    copyVars: reminderCopyVars(row, businessTimeZone, siteUrl, joinUrl, locale),
    startIso: row.start_at,
    durationMinutes: row.duration_minutes ?? 30,
    businessTimeZone,
    joinUrl,
    manageUrl,
    recipientEmail: row.attendee_email,
    siteUrl,
    locale
  });
  const sent = await sendFromOwnerMailbox(row.business_id, {
    toEmail: row.attendee_email,
    subject: email.subject,
    bodyText: email.text,
    ...(senderDisplayName?.trim() ? { fromDisplayName: senderDisplayName.trim() } : {}),
    ...(replyToEmail?.trim() ? { replyTo: replyToEmail.trim() } : {})
  });
  if (!sent.ok) return false;
  await recordOutboundAssistantEmail({
    businessId: row.business_id,
    toEmail: row.attendee_email,
    subject: email.subject,
    bodyText: email.text,
    source: "booking_reminder",
    fromEmail: sent.fromEmail,
    providerMessageId: sent.messageId
  });
  // Deliberately NOT claiming the thread for the email coworker: nobody
  // asked it a question, so a reply here belongs to a person.
  return true;
}

async function sendSmsReminder(
  row: ReminderRow,
  businessName: string,
  businessTimeZone: string,
  siteUrl: string,
  locale: AppLocale,
  customBody?: string | null,
  db?: SupabaseClient
): Promise<boolean> {
  const phone = attendeePhoneFromKey(row.attendee_key);
  /* c8 ignore next -- callers gate on a phone-keyed booking before claiming */
  if (!phone) return false;
  // STOP-list gate, fail closed like every other customer-facing send.
  const optOut = await checkSmsOptOut(row.business_id, phone);
  if (!optOut.ok || optOut.optedOut) return false;
  // Do-not-contact flag OR DNC tag, same fail-closed posture.
  const dnc = await checkDoNotContactByPhone(row.business_id, phone, db);
  if (!dnc.ok || dnc.blocked) return false;
  // The booking's email is the same person: a flag or DNC tag stored on
  // their email contact blocks the text too.
  if (row.attendee_email) {
    const dncByEmail = await checkDoNotContactByEmail(row.business_id, row.attendee_email, db);
    if (!dncByEmail.ok || dncByEmail.blocked) return false;
  }

  const manageUrl = row.manage_token ? `${siteUrl}/book/manage/${row.manage_token}` : null;
  // Owner-written copy replaces the hardcoded SMS wholesale: the
  // placeholders carry the date, time, and links. Blank reads as today.
  const trimmedCustom = customBody?.trim();
  const body = trimmedCustom
    ? renderBookingCopy(
        trimmedCustom,
        reminderCopyVars(
          row,
          businessTimeZone,
          siteUrl,
          await joinUrlForRow(row),
          locale
        )
      )
    : [
        fmtEmail(reminderSmsCopy(locale).body, {
          business: businessName,
          when: bookingTimeLabel(row.start_at, businessTimeZone, locale)
        }),
        ...(manageUrl ? [fmtEmail(reminderSmsCopy(locale).change, { url: manageUrl })] : [])
      ].join(" ");

  const config = await getTelnyxMessagingForBusiness(row.business_id, undefined, {
    resolveRcs: true
  });
  await sendTelnyxSms(config, phone, body, { meterBusinessId: row.business_id });
  return true;
}

/**
 * One reminder pass. Per-booking failures are isolated: a dead mailbox on
 * one tenant must not stop the rest of the fleet's reminders.
 */
export async function sweepBookingReminders(
  siteUrl: string,
  client?: SupabaseClient,
  nowMs = Date.now()
): Promise<BookingReminderResult> {
  const db = client ?? (await createSupabaseServiceClient());
  const result: BookingReminderResult = { scanned: 0, emailsSent: 0, textsSent: 0, skipped: 0 };

  const rows = await upcomingBookings(db, nowMs);
  result.scanned = rows.length;
  if (rows.length === 0) return result;

  // Page + business are per-tenant, and one tenant usually owns several of
  // the rows in a pass.
  const pageCache = new Map<string, BookingPageRow | null>();
  const stampedPageCache = new Map<string, BookingPageRow | null>();
  const businessCache = new Map<string, { name: string; timezone: string } | null>();

  for (const row of rows) {
    try {
      if (!pageCache.has(row.business_id)) {
        pageCache.set(row.business_id, await getBookingPageForBusiness(row.business_id));
      }
      const primaryPage = pageCache.get(row.business_id) ?? null;
      if (!businessCache.has(row.business_id)) {
        const business = await getBusiness(row.business_id);
        businessCache.set(
          row.business_id,
          business
            ? { name: business.name, timezone: business.timezone || "UTC" }
            : null
        );
      }
      const business = businessCache.get(row.business_id) ?? null;
      if (!business) {
        result.skipped += 1;
        continue;
      }

      // The page the booking was made on owns its reminders: its lead
      // times, its brand, its logo. A row written before the stamp existed
      // (or whose page was deleted since) reads as the primary page.
      let page = primaryPage;
      if (row.booking_page_id) {
        if (!stampedPageCache.has(row.booking_page_id)) {
          stampedPageCache.set(
            row.booking_page_id,
            await getBookingPageById(row.booking_page_id, row.business_id)
          );
        }
        page = stampedPageCache.get(row.booking_page_id) ?? primaryPage;
      }
      if (!page || !page.reminders_enabled) {
        result.skipped += 1;
        continue;
      }
      const displayName = bookingPageDisplayName(page, business.name);

      const startMs = Date.parse(row.start_at);
      const stamps = row.reminders_sent ?? {};
      // The contact's own language, the same source SMS and waitlist offers
      // use, so a Spanish-speaking visitor is not reminded in English.
      const locale = await contactLocale(row, db);

      // Reachability BEFORE the claim: claiming a channel we cannot use
      // would stamp it and stop every later pass from trying.
      const canEmail = Boolean(row.attendee_email);
      const canText = attendeePhoneFromKey(row.attendee_key) !== null;
      const emailDue =
        canEmail && !stamps.email && reminderDue(startMs, page.reminder_email_hours, nowMs);
      const smsDue =
        canText && !stamps.sms && reminderDue(startMs, page.reminder_sms_hours, nowMs);

      // Reminder reschedule guard (NCPO-132), before claim/send: a human
      // already sent this booking's manage link asking to move, or said
      // the business is moving it, after the booking was made. The
      // reminder is skipped without claiming either channel (a later
      // human confirmation can still let the remaining channel send)
      // and the owner is notified once, under an atomic stamp. Lookup
      // trouble fails OPEN: the reminder sends as normal.
      if (emailDue || smsDue) {
        const guardRow = {
          id: row.id,
          business_id: row.business_id,
          attendee_email: row.attendee_email,
          attendee_name: row.attendee_name,
          start_at: row.start_at,
          created_at: row.created_at,
          event_id: row.event_id,
          manage_token: row.manage_token,
          phone: attendeePhoneFromKey(row.attendee_key)
        };
        let held: Awaited<ReturnType<typeof bookingReminderGuardDecision>> | null = null;
        try {
          const decision = await bookingReminderGuardDecision(db, guardRow, nowMs);
          if (decision.action === "skip") held = decision;
        } catch (err) {
          logger.warn("booking-reminders: reschedule guard lookup failed, sending as normal", {
            businessId: row.business_id,
            bookingId: row.id,
            error: err instanceof Error ? err.message : String(err)
          });
        }
        if (held !== null) {
          if (await claimReminder(db, row, "reschedule_guard")) {
            await notifyBookingReminderHeld(guardRow, held);
          }
          result.skipped += 1;
          continue;
        }
      }

      if (emailDue) {
        // Claimed BEFORE sending: a crash after this point costs one
        // reminder, while claiming after would risk sending twice.
        if (await claimReminder(db, row, "email")) {
          if (
            await sendEmailReminder(
              row,
              displayName,
              page.logo_url?.trim() || null,
              page.hide_powered_by ?? false,
              business.timezone,
              siteUrl,
              locale,
              page.reminder_text ?? null,
              page.sender_display_name ?? null,
              page.reply_to_email ?? null,
              db
            )
          ) {
            result.emailsSent += 1;
          }
        }
      }

      if (smsDue) {
        if (await claimReminder(db, row, "sms")) {
          if (
            await sendSmsReminder(
              row,
              displayName,
              business.timezone,
              siteUrl,
              locale,
              page.reminder_text ?? null,
              db
            )
          ) {
            result.textsSent += 1;
          }
        }
      }
    } catch (err) {
      result.skipped += 1;
      logger.warn("booking-reminders: booking skipped", {
        businessId: row.business_id,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  return result;
}
