/**
 * What the owner is told when a contact asks not to be contacted again.
 *
 * Names the person, quotes the words that opted them out, and lists the
 * follow-ups that were stopped. Undo lives on the contact page: it clears
 * the flag so later flows can include them, and it does not restart the
 * runs that were already canceled.
 */

import type { AppLocale } from "@/i18n/routing";
import { defaultLocale } from "@/i18n/routing";
import { emailMessagesForLocale, fmtEmail } from "@/lib/i18n/email-copy";

function formatPhone(e164: string): string {
  const match = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164.trim());
  return match ? `(${match[1]}) ${match[2]}-${match[3]}` : e164;
}

export type DoNotContactAlertInput = {
  contactName: string;
  phone: string;
  quote: string;
  stoppedFlowNames: string[];
  locale?: AppLocale;
};

export type DoNotContactAlertCopy = {
  subject: string;
  heading: string;
  body: string;
  smsBody: string;
  ctaLabel: string;
  ctaPath: string;
  summaryLine: string;
};

export function buildDoNotContactAlert(input: DoNotContactAlertInput): DoNotContactAlertCopy {
  const locale = input.locale ?? defaultLocale;
  const copy = emailMessagesForLocale(locale).doNotContactAlert;
  const phone = formatPhone(input.phone);
  const flows = input.stoppedFlowNames.map((name) => name.trim()).filter((name) => name.length > 0);
  const vars = {
    name: input.contactName.trim() || phone,
    phone,
    quote: input.quote.trim(),
    flows: flows.join(", ")
  };
  const flowsLine = flows.length > 0 ? fmtEmail(copy.flowsLine, vars) : copy.noFlows;
  const smsBody =
    flows.length > 0 ? fmtEmail(copy.smsWithFlows, vars) : fmtEmail(copy.sms, vars);

  return {
    subject: fmtEmail(copy.subject, vars),
    heading: fmtEmail(copy.heading, vars),
    body: [
      fmtEmail(copy.intro, vars),
      fmtEmail(copy.quoteLine, vars),
      flowsLine,
      copy.undoNote,
      copy.stillAnswers
    ].join("\n\n"),
    smsBody,
    ctaLabel: copy.cta,
    ctaPath: `/dashboard/customers/${encodeURIComponent(input.phone.trim())}`,
    summaryLine: fmtEmail(copy.summary, vars)
  };
}
