/**
 * Operator email: a tenant subscription invoice payment failed.
 *
 * Signup, cancel, and VPS-deletion already page ops. A card decline that
 * auto-cancels the Stripe subscription (Scar Fairy, Sep 16 2026) did not,
 * so ops only found out from the Stripe dashboard. This fires on
 * `invoice.payment_failed` for a linked membership row.
 */

import { buildBrandedEmailHtml } from "@/lib/email/branded-html";
import { opsNotificationEmail } from "@/lib/email/templates/ops-vps-deletion";

export type OpsPaymentFailedInput = {
  businessId: string;
  businessName: string;
  ownerName: string | null;
  ownerEmail: string;
  tier: string;
  invoiceId: string;
  stripeSubscriptionId: string | null;
  failureDetail: string;
  dbStatus: string;
  /** True when we will dispatch autoCancelOnPaymentFailure after this mail. */
  willAutoCancel: boolean;
  failureCode?: string | null;
  declineCode?: string | null;
  adviceCode?: string | null;
  failureMessage?: string | null;
  /** "Visa ending 4242 (exp 08/2028)" when the charge named a card. */
  cardLine?: string | null;
  attemptCount?: number | null;
  /** Already formatted in the business timezone. */
  nextRetryLabel?: string | null;
  siteUrl: string;
};

export type OpsPaymentFailedEmail = {
  subject: string;
  text: string;
  html: string;
};

function labeled(label: string, value: string | number | null | undefined): string | null {
  if (value == null || value === "") return null;
  return `${label}: ${value}`;
}

export function buildOpsPaymentFailedEmail(input: OpsPaymentFailedInput): OpsPaymentFailedEmail {
  const who = input.ownerName?.trim() ? input.ownerName.trim() : input.ownerEmail;
  const business = input.businessName.trim() || "(unnamed)";
  const subject = `[ops] Payment failed, ${business} (${input.tier})`;
  const next = input.willAutoCancel
    ? "Next: autoCancelOnPaymentFailure will cancel the Stripe subscription and stamp cancel_reason=payment_failed."
    : input.dbStatus === "active"
      ? "Next: Stripe will retry this invoice. autoCancelOnPaymentFailure was not dispatched."
      : "Next: row is not active, so auto-cancel was not dispatched.";
  const detailLines = [
    `Business: ${business}`,
    `Business id: ${input.businessId}`,
    `Owner: ${who}`,
    `Owner email: ${input.ownerEmail}`,
    `Tier: ${input.tier}`,
    `DB status: ${input.dbStatus}`,
    `Invoice: ${input.invoiceId}`,
    `Stripe subscription: ${input.stripeSubscriptionId ?? "(none)"}`,
    `Failure: ${input.failureDetail}`,
    labeled("Failure code", input.failureCode),
    labeled("Decline code", input.declineCode),
    labeled("Decline reason", input.failureMessage),
    labeled("Advice", input.adviceCode),
    labeled("Card", input.cardLine),
    labeled("Attempt", input.attemptCount),
    labeled("Next retry", input.nextRetryLabel),
    next
  ].filter((line): line is string => line != null);
  const textLines = [
    `A subscription invoice payment failed for ${business}.`,
    detailLines.join("\n")
  ];
  const text = textLines.join("\n\n");
  const html = buildBrandedEmailHtml({
    platformSignature: false,
    siteUrl: input.siteUrl,
    documentTitle: subject,
    heading: "Payment failed",
    bodyBlocks: textLines.map((t) => ({ kind: "text" as const, text: t })),
    cta: {
      label: "Open admin panel",
      href: `${input.siteUrl}/admin/${input.businessId}`
    },
    recipientEmail: opsNotificationEmail()
  });
  return { subject, text, html };
}
