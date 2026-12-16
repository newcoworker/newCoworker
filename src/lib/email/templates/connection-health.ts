/**
 * Owner copy for a missing OAuth permission, and for a provider outage that
 * has lasted long enough to mention. The outage note does not ask the owner
 * to reconnect. The missing-permission note does, with the one-click path.
 */

import type { AppLocale } from "@/i18n/routing";
import { defaultLocale } from "@/i18n/routing";
import { emailMessagesForLocale, fmtEmail } from "@/lib/i18n/email-copy";
import { siteUrl } from "@/lib/marketing/site-url";

export type ConnectionHealthEmailKind = "missing_scope" | "outage";

export type ConnectionHealthEmailInput = {
  kind: ConnectionHealthEmailKind;
  provider: string;
  accountLabel: string;
  /** App-relative path. The SMS also carries the absolute URL. */
  ctaPath: string;
  locale?: AppLocale;
};

export type ConnectionHealthEmailCopy = {
  subject: string;
  heading: string;
  body: string;
  smsBody: string;
  ctaLabel: string;
  ctaPath: string;
  summaryLine: string;
};

export function buildConnectionHealthEmail(
  input: ConnectionHealthEmailInput
): ConnectionHealthEmailCopy {
  const locale = input.locale ?? defaultLocale;
  const copy = emailMessagesForLocale(locale).connectionHealth;
  const vars = { provider: input.provider, account: input.accountLabel };
  const absolute = siteUrl(input.ctaPath);
  if (input.kind === "outage") {
    return {
      subject: fmtEmail(copy.outageSubject, vars),
      heading: fmtEmail(copy.outageHeading, vars),
      body: [fmtEmail(copy.outageIntro, vars), fmtEmail(copy.outageAction, vars)].join("\n\n"),
      smsBody: `${fmtEmail(copy.outageSms, vars)} ${absolute}`,
      ctaLabel: fmtEmail(copy.outageCta, vars),
      ctaPath: input.ctaPath,
      summaryLine: fmtEmail(copy.outageSummary, vars)
    };
  }
  return {
    subject: fmtEmail(copy.missingSubject, vars),
    heading: fmtEmail(copy.missingHeading, vars),
    body: [fmtEmail(copy.missingIntro, vars), fmtEmail(copy.missingAction, vars)].join("\n\n"),
    smsBody: `${fmtEmail(copy.missingSms, vars)} ${absolute}`,
    ctaLabel: fmtEmail(copy.missingCta, vars),
    ctaPath: input.ctaPath,
    summaryLine: fmtEmail(copy.missingSummary, vars)
  };
}
