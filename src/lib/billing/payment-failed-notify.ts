/**
 * Owner + ops mail for a membership invoice payment failure.
 *
 * Independent of auto-cancel: Scar Fairy's cancel confirmation never went
 * out because the webhook race skipped the lifecycle emails. This notify
 * runs on `invoice.payment_failed` itself.
 *
 * Grace is computed here when we are about to cancel and the row has no
 * `grace_ends_at` yet. The cancel itself runs in `after()`, so a re-read
 * of the row would still be null. When Stripe is retrying, the mail names
 * the next attempt instead of saying the workspace is paused.
 */

import { logger } from "@/lib/logger";
import { sendOwnerEmail } from "@/lib/email/client";
import { sendOpsPaymentFailedEmail } from "@/lib/email/ops-notify";
import { buildPaymentDeclinedEmail } from "@/lib/email/templates/payment-declined";
import { resolveOwnerUiLocaleForEmail } from "@/lib/i18n/owner-locale";
import { getBusiness, type BusinessRow } from "@/lib/db/businesses";
import { recordBillingOwnerEmail } from "@/lib/db/email-log";
import { isCanceledInGrace, type SubscriptionRow } from "@/lib/db/subscriptions";
import { GRACE_WINDOW_MS } from "@/lib/billing/lifecycle";
import { defaultLocale, type AppLocale } from "@/i18n/routing";
import {
  formatPaymentCardLine,
  formatPaymentFailureDetail,
  formatRetryInstant,
  invoicePaymentFailureDetails,
  PAYMENT_FAILURE_FALLBACK_TIME_ZONE,
  type InvoicePaymentFailureDetails
} from "@/lib/billing/payment-failed";

export type NotifyInvoicePaymentFailedInput = {
  existing: SubscriptionRow;
  invoice: Parameters<typeof invoicePaymentFailureDetails>[0];
  stripeSubscriptionId: string | null;
  willAutoCancel: boolean;
  /** Precomputed by the webhook after a PaymentIntent / charge lookup. */
  snapshot?: InvoicePaymentFailureDetails;
};

export type NotifyInvoicePaymentFailedDeps = {
  getBusinessRow?: typeof getBusiness;
  sendOwner?: typeof sendOwnerEmail;
  sendOps?: typeof sendOpsPaymentFailedEmail;
  resolveLocale?: typeof resolveOwnerUiLocaleForEmail;
  recordBillingEmail?: typeof recordBillingOwnerEmail;
  resendApiKey?: string | undefined;
  appUrl?: string;
  now?: Date;
};

export async function notifyInvoicePaymentFailed(
  input: NotifyInvoicePaymentFailedInput,
  deps: NotifyInvoicePaymentFailedDeps = {}
): Promise<void> {
  /* c8 ignore start -- production defaults; unit tests inject every dep */
  const readBusiness = deps.getBusinessRow ?? getBusiness;
  const sendOwner = deps.sendOwner ?? sendOwnerEmail;
  const sendOps = deps.sendOps ?? sendOpsPaymentFailedEmail;
  const resolveLocale = deps.resolveLocale ?? resolveOwnerUiLocaleForEmail;
  const recordBilling = deps.recordBillingEmail ?? recordBillingOwnerEmail;
  const now = deps.now ?? new Date();
  const apiKey = deps.resendApiKey ?? process.env.RESEND_API_KEY;
  const siteUrl = (deps.appUrl ?? process.env.NEXT_PUBLIC_APP_URL ?? "http://127.0.0.1:3000").replace(
    /\/$/,
    ""
  );
  /* c8 ignore stop */

  const details: InvoicePaymentFailureDetails =
    input.snapshot ?? invoicePaymentFailureDetails(input.invoice);
  const failureDetail = formatPaymentFailureDetail(details);
  const business: BusinessRow | null = await readBusiness(input.existing.business_id);
  const ownerEmail = business?.owner_email ?? "";
  const inGrace = isCanceledInGrace(input.existing);
  const shouldEmailOwner =
    input.existing.status === "active" || inGrace || input.willAutoCancel;
  const retrying = !input.willAutoCancel && input.existing.status === "active";
  const timeZone = business?.timezone || PAYMENT_FAILURE_FALLBACK_TIME_ZONE;
  const locale: AppLocale = ownerEmail ? await resolveLocale(ownerEmail) : defaultLocale;
  const graceEndsAt = input.willAutoCancel
    ? (input.existing.grace_ends_at ?? new Date(now.getTime() + GRACE_WINDOW_MS).toISOString())
    : input.existing.grace_ends_at;
  const nextRetryLabel =
    details.nextPaymentAttemptUnix != null
      ? formatRetryInstant(details.nextPaymentAttemptUnix, timeZone, locale)
      : null;

  if (apiKey && ownerEmail && shouldEmailOwner) {
    const { subject, text, html } = buildPaymentDeclinedEmail({
      recipientEmail: ownerEmail,
      siteUrl,
      failureDetail,
      graceEndsAt: retrying ? null : graceEndsAt,
      retrying,
      nextRetryLabel,
      locale,
      timeZone
    });
    try {
      const providerMessageId = await sendOwner(apiKey, ownerEmail, subject, { text, html });
      await recordBilling({
        businessId: input.existing.business_id,
        toEmail: ownerEmail,
        template: "payment-declined",
        subject,
        bodyText: text,
        providerMessageId: providerMessageId ?? null,
        status: "sent"
      });
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      await recordBilling({
        businessId: input.existing.business_id,
        toEmail: ownerEmail,
        template: "payment-declined",
        subject,
        bodyText: text,
        providerMessageId: null,
        status: "failed",
        errorMessage
      });
      logger.warn("owner payment-declined email failed", {
        businessId: input.existing.business_id,
        error: errorMessage
      });
    }
  } else if (!apiKey) {
    logger.warn("owner payment-declined skipped: RESEND_API_KEY missing", {
      businessId: input.existing.business_id
    });
  }

  await sendOps({
    businessId: input.existing.business_id,
    businessName: business?.name ?? "",
    ownerName: business?.owner_name ?? null,
    ownerEmail: ownerEmail || "(none on file)",
    tier: input.existing.tier,
    invoiceId: details.invoiceId,
    stripeSubscriptionId: input.stripeSubscriptionId,
    failureDetail,
    dbStatus: input.existing.status,
    willAutoCancel: input.willAutoCancel,
    failureCode: details.failureCode,
    declineCode: details.declineCode,
    adviceCode: details.adviceCode,
    failureMessage: details.failureMessage,
    cardLine: formatPaymentCardLine(details),
    attemptCount: details.attemptCount,
    nextRetryLabel
  });
}
