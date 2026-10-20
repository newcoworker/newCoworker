/**
 * Payment-failure cancel helpers.
 *
 * Scar Fairy (Sep 16 2026): `invoice.payment_failed` dispatched
 * `autoCancelOnPaymentFailure`, which called Stripe
 * `subscriptions.cancel` BEFORE writing `cancel_reason=payment_failed`.
 * Stripe then emitted `customer.subscription.updated` / `.deleted` with
 * `cancellation_details.reason = cancellation_requested` (that is what an
 * API cancel looks like, not a customer clicking Cancel). Those handlers
 * raced the still-active row and the deleted fallback PATCHed
 * `cancel_reason: existing.cancel_reason` while `existing` was still
 * null. Result: status=canceled, cancel_reason NULL, grace +30d.
 *
 * Stamp `cancel_reason=payment_failed` first, and never PATCH cancel_reason to null.
 *
 * Scar Fairy (Oct 20 2026): invoice in_1USeuRFv205jOP2f185Iplds, $279
 * monthly Standard, subscription_cycle, declined card_declined /
 * insufficient_funds, advice try_again_later. The webhook canceled
 * sub_1UHmb8Fv205jOP2fgiVIVR1e within a second, so Stripe Smart Retries
 * never ran (attempt_count stayed 1, next_payment_attempt became null
 * because the subscription was gone).
 *
 * Decision table for `decidePaymentFailureAction` and the subscription
 * status check below:
 *
 * | Situation | Action |
 * | Invoice status uncollectible, or the marked_uncollectible event | Cancel and start the grace window |
 * | Hard decline, even when Stripe still shows a next attempt | Cancel and start grace |
 * | attempt_count > 1 and next_payment_attempt is null | Cancel and start grace (retries exhausted) |
 * | Soft or unknown decline on the first attempt, including when next_payment_attempt is null | Do not cancel. Stripe still owns retries. |
 * | next_payment_attempt is set and the decline is not hard | Do not cancel |
 * | Subscription status past_due | Do not cancel. That is the retrying state. |
 * | Subscription status unpaid or paused | Cancel and start grace |
 * | Stripe deletes or cancels the subscription after dunning | The existing externalStripeCancel path starts grace |
 *
 * Hard codes are stolen, lost, pickup, fraudulent, restricted, expired,
 * incorrect number or cvc, invalid account, card not supported, merchant
 * blacklist, authorization revoked, stop payment, and advice
 * do_not_try_again. Everything else is soft, including insufficient_funds,
 * generic_decline, do_not_honor, processing_error, and try_again_later.
 * do_not_honor is hard for unattended auto-reload pack charges and soft
 * here, because Smart Retries retries that issuer response.
 *
 * `paused` in this table is the Stripe subscription status after collection
 * stops. An admin pause_collection comp stays status active and is not a
 * cancel.
 */

import { logger } from "@/lib/logger";
import { GRACE_WINDOW_MS } from "@/lib/billing/lifecycle";
import {
  updateSubscription,
  type CancelReason,
  type SubscriptionRow
} from "@/lib/db/subscriptions";
import type { AppLocale } from "@/i18n/routing";

/** Phoenix is MST all year. Used when the business has no IANA timezone. */
export const PAYMENT_FAILURE_FALLBACK_TIME_ZONE = "America/Phoenix";

/**
 * Declines that will not succeed on a retry of the same card. Stripe may
 * still schedule a next_payment_attempt for some of these; we cancel anyway.
 */
const HARD_DECLINE_CODES = new Set([
  "stolen_card",
  "lost_card",
  "pickup_card",
  "fraudulent",
  "restricted_card",
  "merchant_blacklist",
  "security_violation",
  "service_not_allowed",
  "transaction_not_allowed",
  "expired_card",
  "incorrect_number",
  "incorrect_cvc",
  "invalid_cvc",
  "invalid_expiry_month",
  "invalid_expiry_year",
  "invalid_account",
  "card_not_supported",
  "do_not_try_again",
  "revocation_of_authorization",
  "revocation_of_all_authorizations",
  "stop_payment_order"
]);

/** Stripe statuses that mean collection has stopped, not "retrying". */
const TERMINAL_DUNNING_SUBSCRIPTION_STATUSES = new Set(["unpaid", "paused"]);

export type InvoicePaymentFailureDetails = {
  invoiceId: string;
  amountCents: number | null;
  currency: string | null;
  cardBrand: string | null;
  cardLast4: string | null;
  cardExpMonth: number | null;
  cardExpYear: number | null;
  declineCode: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  adviceCode: string | null;
  attemptCount: number | null;
  /** Unix seconds. Null when Stripe has not scheduled another attempt. */
  nextPaymentAttemptUnix: number | null;
  invoiceStatus: string | null;
};

export type PaymentFailureDecision =
  | { action: "retry"; reason: "retries_scheduled" | "first_soft_or_unknown" }
  | { action: "cancel"; reason: "hard_decline" | "retries_exhausted" | "uncollectible" };

export type InvoiceLike = {
  id?: string | null;
  amount_due?: number | null;
  amount_remaining?: number | null;
  currency?: string | null;
  status?: string | null;
  attempt_count?: number | null;
  next_payment_attempt?: number | null;
  charge?: unknown;
  payment_intent?: unknown;
  last_finalization_error?: {
    code?: string | null;
    decline_code?: string | null;
    message?: string | null;
    advice_code?: string | null;
  } | null;
  payments?: { data?: unknown[] } | null;
};

export type PaymentFailureLookup = {
  retrieveInvoice?: (id: string) => Promise<unknown>;
  retrievePaymentIntent?: (id: string) => Promise<unknown>;
  retrieveCharge?: (id: string) => Promise<unknown>;
};

type LooseRecord = Record<string, unknown>;

type CardFacts = {
  cardBrand: string | null;
  cardLast4: string | null;
  cardExpMonth: number | null;
  cardExpYear: number | null;
  declineCode: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  adviceCode: string | null;
};

function asRecord(value: unknown): LooseRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as LooseRecord)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

function asUnix(value: unknown): number | null {
  const n = asFiniteNumber(value);
  return n != null && n > 0 ? n : null;
}

function idOf(value: unknown): string | null {
  if (typeof value === "string") return asString(value);
  return asString(asRecord(value)?.id);
}

function cardFromCharge(charge: LooseRecord | null): CardFacts {
  const details = asRecord(charge?.payment_method_details);
  const card = asRecord(details?.card);
  const outcome = asRecord(charge?.outcome);
  return {
    cardBrand: asString(card?.brand),
    cardLast4: asString(card?.last4),
    cardExpMonth: asInt(card?.exp_month),
    cardExpYear: asInt(card?.exp_year),
    declineCode: asString(outcome?.reason) ?? asString(charge?.failure_code),
    failureCode: asString(charge?.failure_code),
    failureMessage: asString(charge?.failure_message),
    adviceCode: asString(outcome?.advice_code)
  };
}

function errorFromIntent(intent: LooseRecord | null): CardFacts {
  const err = asRecord(intent?.last_payment_error);
  const card = asRecord(asRecord(err?.payment_method)?.card);
  return {
    cardBrand: asString(card?.brand),
    cardLast4: asString(card?.last4),
    cardExpMonth: asInt(card?.exp_month),
    cardExpYear: asInt(card?.exp_year),
    declineCode: asString(err?.decline_code),
    failureCode: asString(err?.code),
    failureMessage: asString(err?.message),
    adviceCode: asString(err?.advice_code)
  };
}

function prefer<T>(primary: T | null | undefined, fallback: T | null | undefined): T | null {
  if (primary != null) return primary;
  if (fallback != null) return fallback;
  return null;
}

/**
 * Pull the human-useful decline facts off a Stripe Invoice without
 * requiring expansions. Accepts the live Invoice shape and the thinner
 * objects webhook tests pass.
 */
export function invoicePaymentFailureDetails(invoice: InvoiceLike): InvoicePaymentFailureDetails {
  const charge = asRecord(invoice.charge);
  const fromCharge = cardFromCharge(charge);

  let fromIntent = errorFromIntent(null);
  const payments = invoice.payments?.data ?? [];
  for (const row of payments) {
    const rec = asRecord(row);
    const payment = asRecord(rec?.payment);
    const intent = asRecord(payment?.payment_intent) ?? asRecord(rec?.payment_intent);
    const parsed = errorFromIntent(intent);
    if (
      parsed.failureCode ||
      parsed.declineCode ||
      parsed.failureMessage ||
      parsed.adviceCode ||
      parsed.cardLast4
    ) {
      fromIntent = parsed;
      break;
    }
  }

  const finalization = invoice.last_finalization_error;
  const amount =
    typeof invoice.amount_due === "number"
      ? invoice.amount_due
      : typeof invoice.amount_remaining === "number"
        ? invoice.amount_remaining
        : null;

  return {
    invoiceId: asString(invoice.id) ?? "",
    amountCents: amount,
    currency: asString(invoice.currency),
    cardBrand: prefer(fromCharge.cardBrand, fromIntent.cardBrand),
    cardLast4: prefer(fromCharge.cardLast4, fromIntent.cardLast4),
    cardExpMonth: prefer(fromCharge.cardExpMonth, fromIntent.cardExpMonth),
    cardExpYear: prefer(fromCharge.cardExpYear, fromIntent.cardExpYear),
    declineCode: prefer(
      prefer(fromIntent.declineCode, fromCharge.declineCode),
      asString(finalization?.decline_code) ?? asString(finalization?.code)
    ),
    failureCode: prefer(
      prefer(fromIntent.failureCode, fromCharge.failureCode),
      asString(finalization?.code)
    ),
    failureMessage: prefer(
      prefer(fromIntent.failureMessage, fromCharge.failureMessage),
      asString(finalization?.message)
    ),
    adviceCode: prefer(
      prefer(fromIntent.adviceCode, fromCharge.adviceCode),
      asString(finalization?.advice_code)
    ),
    attemptCount: asFiniteNumber(invoice.attempt_count),
    nextPaymentAttemptUnix: asUnix(invoice.next_payment_attempt),
    invoiceStatus: asString(invoice.status)
  };
}

function hasDeclineSignal(details: InvoicePaymentFailureDetails): boolean {
  return Boolean(details.declineCode || details.failureCode || details.adviceCode);
}

function needsLookup(details: InvoicePaymentFailureDetails): boolean {
  return !hasDeclineSignal(details) || !details.cardLast4;
}

function fillMissing(
  base: InvoicePaymentFailureDetails,
  extra: InvoicePaymentFailureDetails
): InvoicePaymentFailureDetails {
  return {
    invoiceId: base.invoiceId || extra.invoiceId,
    amountCents: prefer(base.amountCents, extra.amountCents),
    currency: prefer(base.currency, extra.currency),
    cardBrand: prefer(base.cardBrand, extra.cardBrand),
    cardLast4: prefer(base.cardLast4, extra.cardLast4),
    cardExpMonth: prefer(base.cardExpMonth, extra.cardExpMonth),
    cardExpYear: prefer(base.cardExpYear, extra.cardExpYear),
    declineCode: prefer(base.declineCode, extra.declineCode),
    failureCode: prefer(base.failureCode, extra.failureCode),
    failureMessage: prefer(base.failureMessage, extra.failureMessage),
    adviceCode: prefer(base.adviceCode, extra.adviceCode),
    attemptCount: prefer(base.attemptCount, extra.attemptCount),
    nextPaymentAttemptUnix: prefer(base.nextPaymentAttemptUnix, extra.nextPaymentAttemptUnix),
    invoiceStatus: prefer(base.invoiceStatus, extra.invoiceStatus)
  };
}

function paymentIds(invoice: InvoiceLike): { paymentIntentId: string | null; chargeId: string | null } {
  const rec = asRecord(invoice) ?? {};
  let paymentIntentId = idOf(rec.payment_intent);
  let chargeId = idOf(rec.charge);
  const payments = asRecord(rec.payments);
  const data = Array.isArray(payments?.data) ? payments.data : [];
  for (const row of data) {
    const rowRec = asRecord(row);
    if (!rowRec) continue;
    const payment = asRecord(rowRec.payment);
    const pi = idOf(payment?.payment_intent) ?? idOf(rowRec.payment_intent);
    const charge = idOf(payment?.charge) ?? idOf(rowRec.charge);
    if (pi && !paymentIntentId) paymentIntentId = pi;
    if (charge && !chargeId) chargeId = charge;
  }
  return { paymentIntentId, chargeId };
}

async function lookupOnce(step: string, run: () => Promise<unknown>): Promise<unknown | null> {
  try {
    const value = await run();
    return value ?? null;
  } catch (err) {
    logger.warn("payment failure detail lookup failed", {
      step,
      error: err instanceof Error ? err.message : String(err)
    });
    return null;
  }
}

/**
 * Webhook invoices often carry only ids. Retrieve the PaymentIntent and
 * the latest charge (or the invoice with the PaymentIntent expanded) so
 * alerts can name the decline instead of "the charge was declined".
 */
export async function loadPaymentFailureSnapshot(
  invoice: InvoiceLike,
  lookup?: PaymentFailureLookup
): Promise<InvoicePaymentFailureDetails> {
  let details = invoicePaymentFailureDetails(invoice);
  if (!needsLookup(details) || !lookup) return details;

  const ids = paymentIds(invoice);
  const retrievePaymentIntent = lookup.retrievePaymentIntent;
  const retrieveCharge = lookup.retrieveCharge;

  if (ids.paymentIntentId && retrievePaymentIntent) {
    const pi = await lookupOnce("payment_intent", () => retrievePaymentIntent(ids.paymentIntentId as string));
    const piRec = asRecord(pi);
    if (piRec) {
      details = fillMissing(
        details,
        invoicePaymentFailureDetails({
          payments: { data: [{ payment: { payment_intent: piRec } }] }
        })
      );
      const latest = piRec.latest_charge;
      if (asRecord(latest)) {
        details = fillMissing(details, invoicePaymentFailureDetails({ charge: latest }));
      } else if (!details.cardLast4 && retrieveCharge) {
        const chargeId = idOf(latest) ?? ids.chargeId;
        if (chargeId) {
          const charge = await lookupOnce("charge", () => retrieveCharge(chargeId));
          if (charge) {
            details = fillMissing(details, invoicePaymentFailureDetails({ charge }));
          }
        }
      }
    }
  } else if (ids.chargeId && retrieveCharge) {
    const charge = await lookupOnce("charge", () => retrieveCharge(ids.chargeId as string));
    if (charge) {
      details = fillMissing(details, invoicePaymentFailureDetails({ charge }));
    }
  }

  const retrieveInvoice = lookup.retrieveInvoice;
  if (needsLookup(details) && details.invoiceId && retrieveInvoice) {
    const full = await lookupOnce("invoice", () => retrieveInvoice(details.invoiceId));
    if (asRecord(full)) {
      const nested = await loadPaymentFailureSnapshot(full as InvoiceLike, {
        retrievePaymentIntent,
        retrieveCharge
      });
      details = fillMissing(details, nested);
    }
  }

  return details;
}

function isHardDecline(details: InvoicePaymentFailureDetails): boolean {
  const codes = [details.declineCode, details.failureCode, details.adviceCode];
  return codes.some((code) => code != null && HARD_DECLINE_CODES.has(code));
}

/**
 * Cancel now, or leave the subscription for Stripe Smart Retries.
 * See the module comment for the full table.
 */
export function decidePaymentFailureAction(
  details: InvoicePaymentFailureDetails
): PaymentFailureDecision {
  if (details.invoiceStatus === "uncollectible") {
    return { action: "cancel", reason: "uncollectible" };
  }
  if (isHardDecline(details)) {
    return { action: "cancel", reason: "hard_decline" };
  }
  const attempts = details.attemptCount ?? 1;
  if (details.nextPaymentAttemptUnix == null && attempts > 1) {
    return { action: "cancel", reason: "retries_exhausted" };
  }
  if (details.nextPaymentAttemptUnix != null) {
    return { action: "retry", reason: "retries_scheduled" };
  }
  return { action: "retry", reason: "first_soft_or_unknown" };
}

/** unpaid and paused end dunning. past_due does not: Stripe is still retrying. */
export function subscriptionStatusRequiresPaymentFailureCancel(status: string): boolean {
  return TERMINAL_DUNNING_SUBSCRIPTION_STATUSES.has(status);
}

/** "Visa ending 4242 (exp 08/2028)", or null when the invoice had no card. */
export function formatPaymentCardLine(
  details: Pick<
    InvoicePaymentFailureDetails,
    "cardBrand" | "cardLast4" | "cardExpMonth" | "cardExpYear"
  >
): string | null {
  const exp =
    typeof details.cardExpMonth === "number" && typeof details.cardExpYear === "number"
      ? ` (exp ${String(details.cardExpMonth).padStart(2, "0")}/${details.cardExpYear})`
      : "";
  if (details.cardLast4 && details.cardBrand) {
    return `${capitalizeBrand(details.cardBrand)} ending ${details.cardLast4}${exp}`;
  }
  if (details.cardLast4) return `card ending ${details.cardLast4}${exp}`;
  if (details.cardBrand) return `${capitalizeBrand(details.cardBrand)}${exp}`;
  return null;
}

/** One-line owner/ops summary, e.g. "Amex ending 3042, declined (do_not_honor)". */
export function formatPaymentFailureDetail(details: InvoicePaymentFailureDetails): string {
  const card = formatPaymentCardLine(details);
  const codes = [details.failureCode, details.declineCode, details.adviceCode]
    .filter((c, i, all): c is string => Boolean(c) && all.indexOf(c) === i)
    .join(" / ");
  const parts = [card, codes ? `declined (${codes})` : details.failureMessage].filter(
    (p): p is string => Boolean(p)
  );
  return parts.length > 0 ? parts.join(", ") : "the charge was declined";
}

/** "October 22, 2026, 9:25 AM MST" in the business timezone. */
export function formatRetryInstant(unixSeconds: number, timeZone: string, locale: AppLocale = "en"): string {
  return new Date(unixSeconds * 1000).toLocaleString(locale === "es" ? "es-US" : "en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone,
    timeZoneName: "short"
  });
}

function capitalizeBrand(brand: string): string {
  if (brand.toLowerCase() === "amex") return "Amex";
  if (brand.toLowerCase() === "mastercard") return "Mastercard";
  return brand.charAt(0).toUpperCase() + brand.slice(1);
}

type PaymentFailedReasonPatch = {
  cancel_reason: "payment_failed";
};

/**
 * Reason-only stamp written BEFORE Stripe cancel.
 * Deliberately leaves `status` active: if Stripe cancel then fails, the
 * next `invoice.payment_failed` can still dispatch (planner requires
 * active). Flipping status here is how a failed Stripe cancel would
 * leave DB canceled and Stripe still billing.
 */
function paymentFailedReasonPatch(): PaymentFailedReasonPatch {
  return { cancel_reason: "payment_failed" };
}

export async function stampPaymentFailedCancel(
  row: Pick<SubscriptionRow, "id">,
  update: typeof updateSubscription = updateSubscription
): Promise<void> {
  await update(row.id, paymentFailedReasonPatch());
}

export type CanceledMirrorExisting = {
  cancel_reason: CancelReason | null;
  canceled_at: string | null;
  grace_ends_at: string | null;
  wiped_at: string | null;
};

/**
 * Fallback PATCH for `customer.subscription.deleted`.
 * Deliberately omits `cancel_reason` when the loaded row has null, so a
 * concurrent `payment_failed` stamp is not overwritten to null.
 */
export function canceledMirrorPatch(args: {
  now: Date;
  existing: CanceledMirrorExisting;
}): {
  status: "canceled";
  stripe_current_period_start: null;
  stripe_current_period_end: null;
  stripe_subscription_cached_at: string;
  grace_ends_at: string | null;
  canceled_at: string;
  cancel_at_period_end: false;
  cancel_reason?: CancelReason;
} {
  const { now, existing } = args;
  const graceEndsAt =
    existing.grace_ends_at ??
    (existing.wiped_at ? null : new Date(now.getTime() + GRACE_WINDOW_MS).toISOString());
  return {
    status: "canceled",
    stripe_current_period_start: null,
    stripe_current_period_end: null,
    stripe_subscription_cached_at: now.toISOString(),
    grace_ends_at: graceEndsAt,
    canceled_at: existing.canceled_at ?? now.toISOString(),
    cancel_at_period_end: false,
    ...(existing.cancel_reason != null ? { cancel_reason: existing.cancel_reason } : {})
  };
}
