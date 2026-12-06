/**
 * The branded confirmation email for a public-page booking.
 *
 * Split from the booking flow so the flow reads as one story and this can be
 * tested on its own. Sent from the tenant's connected mailbox, because it
 * has to look like the business wrote it; tenants with no mailbox simply do
 * not get this (the booking is unaffected).
 */

import { buildBookingConfirmationEmail } from "@/lib/email/templates/booking-confirmation";
import {
  bookingClockLabel,
  bookingDateLabel,
  relativeDayLabel
} from "@/lib/booking-page/branding";
import { sendFromOwnerMailbox } from "@/lib/email/owner-mailbox";
import { recordOutboundAssistantEmail } from "@/lib/db/email-log";
import { logger } from "@/lib/logger";

export type BookingConfirmationSendInput = {
  businessId: string;
  businessName: string;
  /** The booking page's own logo, shown in the HTML header. */
  brandLogoUrl?: string | null;
  /** Hide the platform signature when the page has its own brand. */
  hidePlatformSignature?: boolean;
  /** Owner-written body with placeholders. Blank falls back to the hardcoded copy. */
  customBody?: string | null;
  /** Name shown on the mail, e.g. "Samantha from Fillrate". */
  senderDisplayName?: string | null;
  /** Where replies to the mail go. */
  replyToEmail?: string | null;
  businessTimeZone: string;
  startIso: string;
  durationMinutes: number;
  attendeeEmail: string;
  joinUrl: string | null;
  /** Relative manage path from the booking flow, or null. */
  manageLink: string | null;
  visitorTimeZone: string | null;
  /** Page locale; anything but "es" reads as English. */
  locale?: string | null;
};

export async function sendBookingConfirmationEmail(
  input: BookingConfirmationSendInput
): Promise<boolean> {
  const email = input.attendeeEmail.trim();
  if (!email) return false;

  // Same resolution the other transactional senders use.
  const siteUrl = (process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000").replace(/\/$/, "");
  const locale = input.locale === "es" ? "es" : "en";
  const manageUrl = input.manageLink ? `${siteUrl}${input.manageLink}` : null;
  const built = buildBookingConfirmationEmail({
    kind: "confirmation",
    businessName: input.businessName,
    brandLogoUrl: input.brandLogoUrl ?? null,
    hidePlatformSignature: input.hidePlatformSignature ?? false,
    customBody: input.customBody ?? null,
    copyVars: {
      date: bookingDateLabel(input.startIso, input.businessTimeZone, locale),
      time: bookingClockLabel(input.startIso, input.businessTimeZone, locale),
      timezone: input.businessTimeZone,
      relativeTime: relativeDayLabel(input.startIso, input.businessTimeZone, Date.now(), locale),
      meetingLink: input.joinUrl ?? "",
      rescheduleLink: manageUrl ?? ""
    },
    startIso: input.startIso,
    durationMinutes: input.durationMinutes,
    businessTimeZone: input.businessTimeZone,
    visitorTimeZone: input.visitorTimeZone,
    joinUrl: input.joinUrl,
    manageUrl,
    recipientEmail: email,
    siteUrl,
    locale
  });

  const sent = await sendFromOwnerMailbox(input.businessId, {
    toEmail: email,
    subject: built.subject,
    bodyText: built.text,
    ...(input.senderDisplayName?.trim()
      ? { fromDisplayName: input.senderDisplayName.trim() }
      : {}),
    ...(input.replyToEmail?.trim() ? { replyTo: input.replyToEmail.trim() } : {})
  });
  if (!sent.ok) {
    // No mailbox connected is the common case, not an error: the provider's
    // own invitation (or the on-screen confirmation) still covers the
    // visitor.
    logger.info("booking-page: confirmation email not sent", {
      businessId: input.businessId,
      detail: sent.detail
    });
    return false;
  }

  await recordOutboundAssistantEmail({
    businessId: input.businessId,
    toEmail: email,
    subject: built.subject,
    bodyText: built.text,
    source: "booking_reminder",
    fromEmail: sent.fromEmail,
    providerMessageId: sent.messageId
  });
  return true;
}
