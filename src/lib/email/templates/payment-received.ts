/**
 * Transactional email: a subscription invoice was paid and service is back.
 *
 * Sent when an admin retry charges the card on file, and when the owner
 * pays the hosted invoice after a payment-failure cancel. Keep this file
 * input-pure.
 */

import { buildBrandedEmailHtml } from "@/lib/email/branded-html";
import type { AppLocale } from "@/i18n/routing";
import { defaultLocale } from "@/i18n/routing";
import { emailDate, emailMessagesForLocale, fmtEmail } from "@/lib/i18n/email-copy";

export type PaymentReceivedInput = {
  recipientEmail: string;
  siteUrl: string;
  periodStart?: string | null;
  periodEnd?: string | null;
  timeZone?: string;
  locale?: AppLocale;
};

export type PaymentReceivedEmail = {
  subject: string;
  text: string;
  html: string;
};

export function buildPaymentReceivedEmail(input: PaymentReceivedInput): PaymentReceivedEmail {
  const locale = input.locale ?? defaultLocale;
  const copy = emailMessagesForLocale(locale);
  const c = copy.paymentReceived;
  const normalizedSite = input.siteUrl.replace(/\/$/, "");
  const billingUrl = `${normalizedSite}/dashboard/billing`;
  const periodLine =
    input.periodStart && input.periodEnd
      ? fmtEmail(c.period, {
          start: emailDate(new Date(input.periodStart), locale, input.timeZone),
          end: emailDate(new Date(input.periodEnd), locale, input.timeZone)
        })
      : null;
  const textLines = [c.lead, periodLine, c.next].filter((line): line is string => Boolean(line));
  const text = [...textLines, copy.ncSignoff].join("\n\n");
  const html = buildBrandedEmailHtml({
    siteUrl: normalizedSite,
    documentTitle: c.subject,
    heading: c.subject,
    bodyBlocks: textLines.map((t) => ({ kind: "text" as const, text: t })),
    cta: { label: copy.openBilling, href: billingUrl },
    includeFallbackLink: true,
    recipientEmail: input.recipientEmail
  });
  return { subject: c.subject, text, html };
}
