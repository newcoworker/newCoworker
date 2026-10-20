/**
 * Operator email: a payment-failure subscription was charged and restored,
 * or a paid invoice could not be restored (wiped, grace over).
 */

import { buildBrandedEmailHtml } from "@/lib/email/branded-html";
import { opsNotificationEmail } from "@/lib/email/templates/ops-vps-deletion";

export type OpsPaymentReinstatedInput = {
  businessId: string;
  businessName: string;
  ownerName: string | null;
  ownerEmail: string;
  tier: string;
  invoiceId: string;
  previousSubscriptionId: string | null;
  stripeSubscriptionId: string | null;
  /** cleared: the Stripe subscription was still live. recreated: a new one. refused: paid, not restored. */
  mode: "cleared" | "recreated" | "already" | "refused";
  source: "admin" | "webhook";
  note: string | null;
  siteUrl: string;
};

export type OpsPaymentReinstatedEmail = {
  subject: string;
  text: string;
  html: string;
};

export function buildOpsPaymentReinstatedEmail(
  input: OpsPaymentReinstatedInput
): OpsPaymentReinstatedEmail {
  const who = input.ownerName?.trim() ? input.ownerName.trim() : input.ownerEmail;
  const business = input.businessName.trim() || "(unnamed)";
  const restored = input.mode !== "refused";
  const subject = restored
    ? `[ops] Payment received, ${business} (${input.tier})`
    : `[ops] Payment received, ${business} was not restored`;
  const lead = restored
    ? `Subscription payment is in for ${business}. Service was restored.`
    : `Subscription payment is in for ${business}, but service was not restored.`;
  const lines = [
    `Business: ${business}`,
    `Business id: ${input.businessId}`,
    `Owner: ${who || "(none on file)"}`,
    `Owner email: ${input.ownerEmail || "(none on file)"}`,
    `Tier: ${input.tier}`,
    `Invoice: ${input.invoiceId}`,
    `Previous Stripe subscription: ${input.previousSubscriptionId ?? "(none)"}`,
    `Stripe subscription now: ${input.stripeSubscriptionId ?? "(unchanged)"}`,
    `Mode: ${input.mode}`,
    `Source: ${input.source === "webhook" ? "invoice.paid" : "admin retry"}`,
    input.note
  ].filter((line): line is string => Boolean(line));
  const text = [lead, lines.join("\n")].join("\n\n");
  const html = buildBrandedEmailHtml({
    platformSignature: false,
    siteUrl: input.siteUrl,
    documentTitle: subject,
    heading: restored ? "Payment received" : "Payment received, not restored",
    bodyBlocks: [lead, lines.join("\n")].map((t) => ({ kind: "text" as const, text: t })),
    cta: {
      label: "Open admin panel",
      href: `${input.siteUrl}/admin/${input.businessId}`
    },
    recipientEmail: opsNotificationEmail()
  });
  return { subject, text, html };
}
