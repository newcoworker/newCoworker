/**
 * Admin "Retry payment & reinstate", and the invoice.paid twin.
 *
 * Scar Fairy, Oct 20 2026: invoice in_1USeuRFv205jOP2f185Iplds ($279
 * monthly Standard, Oct 20 through Nov 20) declined insufficient_funds.
 * autoCancelOnPaymentFailure canceled sub_1UHmb8Fv205jOP2fgiVIVR1e the
 * same morning, with grace through Nov 19. Stripe Smart Retries never
 * ran. This module is the operator path that charges the card on file
 * once, and the webhook path that runs when the owner pays the hosted
 * invoice instead.
 *
 * One click, one invoices.pay, one idempotency key. A decline changes
 * nothing. A paid invoice (including one that was already paid) either
 * clears failure stamps on a subscription that is still active or
 * past_due, or creates a new subscription on the same customer and price
 * with trial_end at the paid service period end so that period is not
 * billed twice. The service period is the subscription line's period.
 * Invoice-level period_start and period_end look back one cycle on a
 * subscription invoice, so they are only a fallback. A wiped workspace
 * is refused before any charge.
 */

import { logger } from "@/lib/logger";
import { getStripe, resolvePriceId } from "@/lib/stripe/client";
import { getBusiness, type BusinessRow } from "@/lib/db/businesses";
import {
  getSubscription,
  stripeSubscriptionPeriodCache,
  updateSubscription,
  type SubscriptionRow
} from "@/lib/db/subscriptions";
import { executeLifecyclePlan } from "@/lib/billing/lifecycle-executor";
import type { HostingerOp, LifecyclePlan } from "@/lib/billing/lifecycle";
import { contractTermNudgeRenewalClear } from "@/lib/billing/contract-term-nudge";
import {
  loadPaymentFailureSnapshot,
  type InvoiceLike,
  type InvoicePaymentFailureDetails
} from "@/lib/billing/payment-failed";
import {
  claimSpecificAvailableVps,
  getVpsInventoryByVmId,
  type VpsInventoryRow
} from "@/lib/db/vps-inventory";
import { sendOwnerEmail } from "@/lib/email/client";
import { recordBillingOwnerEmail } from "@/lib/db/email-log";
import { resolveOwnerUiLocaleForEmail } from "@/lib/i18n/owner-locale";
import { logAdminAction } from "@/lib/admin/audit";
import { buildPaymentReceivedEmail } from "@/lib/email/templates/payment-received";
import { buildOpsPaymentReinstatedEmail } from "@/lib/email/templates/ops-payment-reinstated";
import { tagOpsSubjectForTier } from "@/lib/email/ops-notify";
import { opsNotificationEmail } from "@/lib/email/templates/ops-vps-deletion";
import { providerUsesHostingerLifecycle, resolveVpsProvider } from "@/lib/vps/provider";
import type { BillingPeriod } from "@/lib/plans/tier";

const INVOICE_EXPAND = ["payments.data.payment.payment_intent"];
const LIVE_STRIPE_STATUSES = new Set([
  "active",
  "past_due",
  "trialing",
  "unpaid",
  "incomplete"
]);
const DROP_METADATA = new Set([
  "lifecycleAction",
  "checkoutKind",
  "subscriptionKind",
  "recontract",
  "previousSubscriptionId"
]);
const PRIORITY_SUPPORT_KIND = "priority_support";

const WIPED =
  "This workspace was already wiped. Service cannot be restored from here.";
const GRACE_ENDED =
  "The grace window for this cancellation has ended, so paying this invoice here would not restore service.";
const NOT_PAYMENT_FAILED =
  "This subscription was not canceled for a failed payment, so it was not recreated.";
const NO_INVOICE = "No open subscription invoice for this business.";
const WRONG_CUSTOMER = "That invoice does not belong to this business.";
const NO_CUSTOMER = "This business has no Stripe customer, so there is no card on file to charge.";
const NO_SUBSCRIPTION = "No subscription record for this business.";
const NOT_SUBSCRIPTION_INVOICE = "That invoice is not a subscription invoice.";
const UNREADABLE_SUBSCRIPTION =
  "Could not read the Stripe subscription, so the card was not charged.";
const ALREADY_LIVE =
  "This business already has a different live Stripe subscription, so this invoice was not charged.";
const NO_PRICE =
  "This subscription has no Stripe price to copy, so it was not recreated and the card was not charged.";
const PAID_NOT_RESTORED_WIPED =
  "The invoice is paid, but this workspace was wiped before service could be restored.";
const BOX_TAKEN = "The VPS is assigned to another business, so it was not restarted.";
const BOX_RETIRED = "The VPS record is retired, so it was not restarted.";
const BOX_UNCLAIMED =
  "The VPS was in the reuse pool and could not be claimed back, so it was not restarted.";
const NO_VM =
  "The subscription row says the VPS was stopped, but this business has no VPS id, so it was not restarted.";
const NOT_HOSTINGER = "This VPS provider is not restarted from here.";
const NEVER_RENEW = "Hostinger auto-renew stays off because this box is marked never renew.";

type LooseRecord = Record<string, unknown>;

type StripeRetryClient = {
  invoices: {
    list(params: { customer: string; status: "open"; limit: number }): Promise<{ data: unknown[] }>;
    retrieve(id: string, params?: { expand?: string[] }): Promise<unknown>;
    pay(
      id: string,
      params: Record<string, never>,
      options: { idempotencyKey: string }
    ): Promise<unknown>;
  };
  subscriptions: {
    retrieve(id: string): Promise<unknown>;
    create(params: Record<string, unknown>, options: { idempotencyKey: string }): Promise<unknown>;
    cancel(id: string, params?: { prorate?: boolean; invoice_now?: boolean }): Promise<unknown>;
  };
  paymentIntents: {
    retrieve(id: string, params?: { expand?: string[] }): Promise<unknown>;
  };
  charges: {
    retrieve(id: string): Promise<unknown>;
  };
};

type OpenInvoicePreview = {
  invoiceId: string;
  amountCents: number;
  currency: string;
  amountLabel: string;
  periodStart: string | null;
  periodEnd: string | null;
  status: string;
  hostedInvoiceUrl: string | null;
  declineCode: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  adviceCode: string | null;
  cardBrand: string | null;
  cardLast4: string | null;
  stripeSubscriptionId: string | null;
  stripeSubscriptionStatus: string | null;
  alreadyPaid: boolean;
  blocker: string | null;
};

type DeclineView = {
  invoiceId: string;
  declineCode: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  adviceCode: string | null;
  cardBrand: string | null;
  cardLast4: string | null;
  hostedInvoiceUrl: string | null;
};

type RetryPaymentFailure = { ok: false; status: number; message: string };

type PreviewResult =
  | { ok: true; preview: OpenInvoicePreview | null; emptyMessage: string | null }
  | RetryPaymentFailure;

type ConfirmResult =
  | { ok: true; outcome: "declined"; decline: DeclineView }
  | {
      ok: true;
      outcome: "reinstated";
      invoiceId: string;
      mode: "cleared" | "recreated" | "already";
      stripeSubscriptionId: string | null;
      vpsRestarted: boolean;
      vpsWarning: string | null;
      message: string;
    }
  | RetryPaymentFailure;

type ReinstateResult =
  | {
      ok: true;
      mode: "cleared" | "recreated" | "already";
      stripeSubscriptionId: string | null;
      vpsRestarted: boolean;
      vpsWarning: string | null;
      message: string;
    }
  | RetryPaymentFailure;

type Assessment =
  | { action: "clear" }
  | { action: "recreate" }
  | { action: "already" }
  | { action: "refuse"; message: string };

type RetryPaymentDeps = {
  stripe?: StripeRetryClient;
  readBusiness?: (id: string) => Promise<BusinessRow | null>;
  readSubscription?: (businessId: string) => Promise<SubscriptionRow | null>;
  writeSubscription?: typeof updateSubscription;
  runLifecycle?: typeof executeLifecyclePlan;
  readInventory?: (vmId: number) => Promise<VpsInventoryRow | null>;
  claimVm?: (vmId: number, businessId: string) => Promise<VpsInventoryRow | null>;
  sendEmail?: typeof sendOwnerEmail;
  recordEmail?: typeof recordBillingOwnerEmail;
  resolveLocale?: typeof resolveOwnerUiLocaleForEmail;
  audit?: typeof logAdminAction;
  priceIdFor?: typeof resolvePriceId;
  tagOpsSubject?: typeof tagOpsSubjectForTier;
  now?: Date;
  resendApiKey?: string | null;
  appUrl?: string;
};

type ResolvedDeps = {
  stripe: StripeRetryClient;
  readBusiness: (id: string) => Promise<BusinessRow | null>;
  readSubscription: (businessId: string) => Promise<SubscriptionRow | null>;
  writeSubscription: typeof updateSubscription;
  runLifecycle: typeof executeLifecyclePlan;
  readInventory: (vmId: number) => Promise<VpsInventoryRow | null>;
  claimVm: (vmId: number, businessId: string) => Promise<VpsInventoryRow | null>;
  sendEmail: typeof sendOwnerEmail;
  recordEmail: typeof recordBillingOwnerEmail;
  resolveLocale: typeof resolveOwnerUiLocaleForEmail;
  audit: typeof logAdminAction;
  priceIdFor: typeof resolvePriceId;
  tagOpsSubject: typeof tagOpsSubjectForTier;
  now: Date;
  resendApiKey: string | null;
  appUrl: string;
};

function asRecord(value: unknown): LooseRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as LooseRecord)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function asUnix(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function unixToIso(unix: number | null): string | null {
  if (unix == null) return null;
  return new Date(unix * 1000).toISOString();
}

function formatMoney(cents: number, currency: string | null): string {
  const amount = (cents / 100).toFixed(2);
  const code = (currency ?? "usd").toUpperCase();
  if (code === "USD") return `$${amount}`;
  return `${amount} ${code}`;
}

function invoiceCustomerId(invoice: unknown): string | null {
  const customer = asRecord(invoice)?.customer;
  if (typeof customer === "string") return asString(customer);
  return asString(asRecord(customer)?.id);
}

function invoiceSubscriptionId(invoice: unknown): string | null {
  const rec = asRecord(invoice);
  if (!rec) return null;
  const details = asRecord(asRecord(rec.parent)?.subscription_details);
  const parentSub = details?.subscription;
  if (typeof parentSub === "string") {
    const id = asString(parentSub);
    if (id) return id;
  }
  const parentId = asString(asRecord(parentSub)?.id);
  if (parentId) return parentId;
  if (typeof rec.subscription === "string") {
    const id = asString(rec.subscription);
    if (id) return id;
  }
  return asString(asRecord(rec.subscription)?.id);
}

function subscriptionKind(invoice: unknown): string | null {
  const details = asRecord(asRecord(asRecord(invoice)?.parent)?.subscription_details);
  return asString(asRecord(details?.metadata)?.subscriptionKind);
}

function isMembershipSubscriptionInvoice(invoice: unknown): boolean {
  if (subscriptionKind(invoice) === PRIORITY_SUPPORT_KIND) return false;
  if (!invoiceSubscriptionId(invoice)) return false;
  const reason = asString(asRecord(invoice)?.billing_reason);
  if (reason == null) return true;
  return reason.startsWith("subscription");
}

function invoiceAmountCents(invoice: unknown): number {
  const rec = asRecord(invoice);
  if (typeof rec?.amount_due === "number") return rec.amount_due;
  if (typeof rec?.amount_remaining === "number") return rec.amount_remaining;
  if (typeof rec?.amount_paid === "number") return rec.amount_paid;
  return 0;
}

function invoiceLines(invoice: unknown): unknown[] {
  const data = asRecord(asRecord(invoice)?.lines)?.data;
  return Array.isArray(data) ? data : [];
}

/**
 * Period covered by a non-proration subscription line.
 *
 * Stripe's invoice-level period_start / period_end are the usage window
 * during which items were added. On a subscription invoice that window
 * looks back one cycle, so a renewal's top-level period is the previous
 * one. The line's period is the service period just paid for. Prorations
 * share the subscription parent but their period starts mid-cycle, so
 * they are not the paid term. Legacy invoices still mark the line with
 * type "subscription" instead of parent.subscription_item_details.
 */
function subscriptionServicePeriod(line: unknown): { start: number; end: number } | null {
  const rec = asRecord(line);
  if (!rec) return null;
  const parent = asRecord(rec.parent);
  const details = asRecord(parent?.subscription_item_details);
  const modern = parent?.type === "subscription_item_details" || details != null;
  const legacy = rec.type === "subscription";
  if (!modern && !legacy) return null;
  if (details?.proration === true || rec.proration === true) return null;
  const period = asRecord(rec.period);
  const start = asUnix(period?.start);
  const end = asUnix(period?.end);
  if (start == null || end == null) return null;
  return { start, end };
}

function bestSubscriptionServicePeriod(invoice: unknown): { start: number; end: number } | null {
  let best: { start: number; end: number } | null = null;
  for (const line of invoiceLines(invoice)) {
    const period = subscriptionServicePeriod(line);
    if (!period) continue;
    if (!best || period.end > best.end) best = period;
  }
  return best;
}

function invoicePeriodUnix(invoice: unknown): { start: number | null; end: number | null } {
  const service = bestSubscriptionServicePeriod(invoice);
  if (service) return service;
  const rec = asRecord(invoice);
  const start = asUnix(rec?.period_start);
  const end = asUnix(rec?.period_end);
  if (start != null && end != null) return { start, end };
  const period = asRecord(asRecord(invoiceLines(invoice)[0])?.period);
  return { start: asUnix(period?.start), end: asUnix(period?.end) };
}

function stripeStatusOf(sub: unknown): string | null {
  return asString(asRecord(sub)?.status);
}

function alreadyMovedOn(row: SubscriptionRow, invoiceSubId: string | null): boolean {
  return (
    row.status === "active" &&
    row.cancel_reason == null &&
    Boolean(row.stripe_subscription_id) &&
    Boolean(invoiceSubId) &&
    row.stripe_subscription_id !== invoiceSubId
  );
}

function assessReinstate(args: {
  row: SubscriptionRow;
  business: BusinessRow | null;
  stripeStatus: string | null;
  invoiceSubId: string | null;
  now: Date;
}): Assessment {
  if (args.business?.status === "wiped" || args.row.wiped_at) {
    return { action: "refuse", message: WIPED };
  }
  if (alreadyMovedOn(args.row, args.invoiceSubId)) return { action: "already" };
  if (!args.stripeStatus) return { action: "refuse", message: UNREADABLE_SUBSCRIPTION };
  if (LIVE_STRIPE_STATUSES.has(args.stripeStatus)) return { action: "clear" };
  if (args.row.cancel_reason !== "payment_failed") {
    return { action: "refuse", message: NOT_PAYMENT_FAILED };
  }
  if (args.row.grace_ends_at) {
    const graceMs = Date.parse(args.row.grace_ends_at);
    if (!Number.isFinite(graceMs) || graceMs <= args.now.getTime()) {
      return { action: "refuse", message: GRACE_ENDED };
    }
  }
  return { action: "recreate" };
}

function payIdempotencyKey(invoiceId: string, attemptId: string): string {
  return `retry-pay_${invoiceId}_${attemptId}`;
}

function createIdempotencyKey(businessId: string, invoiceId: string): string {
  return `reinstate-sub_${businessId}_${invoiceId}`;
}

function recreationItems(
  stripeSub: unknown,
  row: SubscriptionRow,
  priceIdFor: typeof resolvePriceId
): { price: string; quantity: number }[] | null {
  const copied = subscriptionPriceItems(stripeSub);
  if (copied.length > 0) return copied;
  const tier = row.tier === "starter" || row.tier === "standard" ? row.tier : null;
  const period = row.billing_period;
  if (!tier || (period !== "monthly" && period !== "annual" && period !== "biennial")) return null;
  return [{ price: priceIdFor(tier, period as BillingPeriod), quantity: 1 }];
}

function subscriptionPriceItems(sub: unknown): { price: string; quantity: number }[] {
  const data = asRecord(asRecord(sub)?.items)?.data;
  if (!Array.isArray(data)) return [];
  const items: { price: string; quantity: number }[] = [];
  for (const row of data) {
    const item = asRecord(row);
    if (!item) continue;
    const price = item.price;
    const priceId = typeof price === "string" ? asString(price) : asString(asRecord(price)?.id);
    if (!priceId) continue;
    const quantity = typeof item.quantity === "number" && item.quantity > 0 ? item.quantity : 1;
    items.push({ price: priceId, quantity });
  }
  return items;
}

function carriedMetadata(sub: unknown, row: SubscriptionRow): Record<string, string> {
  const raw = asRecord(asRecord(sub)?.metadata) ?? {};
  const metadata: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (DROP_METADATA.has(key)) continue;
    if (typeof value === "string" && value.trim()) metadata[key] = value.trim();
  }
  metadata.businessId = row.business_id;
  metadata.tier = row.tier;
  if (row.billing_period) metadata.billingPeriod = row.billing_period;
  if (row.commitment_months != null) metadata.commitmentMonths = String(row.commitment_months);
  return metadata;
}

function trialEndForPaidPeriod(periodEndUnix: number | null, now: Date): number | undefined {
  if (periodEndUnix == null) return undefined;
  const min = Math.floor(now.getTime() / 1000) + 60;
  if (periodEndUnix <= min) return undefined;
  return periodEndUnix;
}

function parseVmId(raw: string | null | undefined): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function declineFromPayError(err: unknown): Omit<DeclineView, "invoiceId" | "hostedInvoiceUrl"> {
  const rec = asRecord(err);
  const raw = asRecord(rec?.raw);
  const merged = raw ? { ...rec, ...raw } : (rec ?? {});
  const intent = asRecord(merged.payment_intent);
  const last = asRecord(intent?.last_payment_error) ?? merged;
  const card = asRecord(asRecord(last.payment_method)?.card);
  return {
    declineCode: asString(last.decline_code) ?? asString(merged.decline_code),
    failureCode: asString(last.code) ?? asString(merged.code),
    failureMessage: asString(last.message) ?? asString(merged.message),
    adviceCode: asString(last.advice_code) ?? asString(merged.advice_code),
    cardBrand: asString(card?.brand),
    cardLast4: asString(card?.last4)
  };
}

function withPaidPeriod(paid: unknown, original: unknown): unknown {
  // A pay() payload can keep the invoice-level period (the previous cycle)
  // and drop lines. That top-level pair is not the service period, so copy
  // the original invoice's lines and resolved period unless the paid
  // payload already has a subscription service line.
  if (bestSubscriptionServicePeriod(paid)) return paid;
  const originalPeriod = invoicePeriodUnix(original);
  if (originalPeriod.end == null) return paid;
  const paidRec = asRecord(paid) ?? {};
  // original has a period, so it is a non-array object. asRecord's null
  // branch cannot be reached here.
  const originalRec = original as LooseRecord;
  return {
    ...paidRec,
    id: asString(paidRec.id) ?? asString(originalRec.id),
    period_start: originalPeriod.start,
    period_end: originalPeriod.end,
    lines: originalRec.lines ?? paidRec.lines,
    status: asString(paidRec.status) ?? asString(originalRec.status)
  };
}

function previewFrom(args: {
  invoice: unknown;
  snapshot: InvoicePaymentFailureDetails;
  stripeStatus: string | null;
  blocker: string | null;
}): OpenInvoicePreview {
  const rec = asRecord(args.invoice);
  const period = invoicePeriodUnix(args.invoice);
  const currency = asString(rec?.currency);
  const amountCents = invoiceAmountCents(args.invoice);
  const status = String(rec?.status);
  return {
    invoiceId: asString(rec?.id) ?? args.snapshot.invoiceId,
    amountCents,
    currency: currency ?? "usd",
    amountLabel: formatMoney(amountCents, currency),
    periodStart: unixToIso(period.start),
    periodEnd: unixToIso(period.end),
    status,
    hostedInvoiceUrl: asString(rec?.hosted_invoice_url),
    declineCode: args.snapshot.declineCode,
    failureCode: args.snapshot.failureCode,
    failureMessage: args.snapshot.failureMessage,
    adviceCode: args.snapshot.adviceCode,
    cardBrand: args.snapshot.cardBrand,
    cardLast4: args.snapshot.cardLast4,
    stripeSubscriptionId: invoiceSubscriptionId(args.invoice),
    stripeSubscriptionStatus: args.stripeStatus,
    alreadyPaid: status === "paid",
    blocker: args.blocker
  };
}

function failureSnapshotLookup(stripe: StripeRetryClient) {
  return {
    retrievePaymentIntent: (id: string) =>
      stripe.paymentIntents.retrieve(id, { expand: ["latest_charge"] }),
    retrieveCharge: (id: string) => stripe.charges.retrieve(id)
  };
}

function emptyPlan(hostingerOps: HostingerOp[]): LifecyclePlan {
  return {
    stripeOps: [],
    hostingerOps,
    sshOps: [],
    telnyxOps: [],
    dbUpdates: [],
    emailsToSend: []
  };
}

/* c8 ignore start -- production wiring; unit tests pass every dep, route tests omit them */
function resolveDeps(deps: RetryPaymentDeps): ResolvedDeps {
  return {
    stripe: deps.stripe ?? (getStripe() as unknown as StripeRetryClient),
    readBusiness: deps.readBusiness ?? getBusiness,
    readSubscription: deps.readSubscription ?? getSubscription,
    writeSubscription: deps.writeSubscription ?? updateSubscription,
    runLifecycle: deps.runLifecycle ?? executeLifecyclePlan,
    readInventory: deps.readInventory ?? getVpsInventoryByVmId,
    claimVm: deps.claimVm ?? claimSpecificAvailableVps,
    sendEmail: deps.sendEmail ?? sendOwnerEmail,
    recordEmail: deps.recordEmail ?? recordBillingOwnerEmail,
    resolveLocale: deps.resolveLocale ?? resolveOwnerUiLocaleForEmail,
    audit: deps.audit ?? logAdminAction,
    priceIdFor:
      deps.priceIdFor ??
      ((tier, period) => resolvePriceId(tier, period)),
    tagOpsSubject: deps.tagOpsSubject ?? tagOpsSubjectForTier,
    now: deps.now ?? new Date(),
    resendApiKey:
      deps.resendApiKey !== undefined ? deps.resendApiKey : (process.env.RESEND_API_KEY ?? null),
    appUrl: (deps.appUrl ?? process.env.NEXT_PUBLIC_APP_URL ?? "http://127.0.0.1:3000").replace(
      /\/$/,
      ""
    )
  };
}
/* c8 ignore stop */

async function loadContext(
  businessId: string,
  deps: ResolvedDeps
): Promise<{ business: BusinessRow; row: SubscriptionRow } | RetryPaymentFailure> {
  const business = await deps.readBusiness(businessId);
  if (!business) return { ok: false, status: 404, message: "Business not found." };
  const row = await deps.readSubscription(businessId);
  if (!row) return { ok: false, status: 404, message: NO_SUBSCRIPTION };
  if (!row.stripe_customer_id) return { ok: false, status: 409, message: NO_CUSTOMER };
  return { business, row };
}

async function readStripeSubscription(
  stripe: StripeRetryClient,
  subscriptionId: string | null
): Promise<unknown | null> {
  if (!subscriptionId) return null;
  try {
    return await stripe.subscriptions.retrieve(subscriptionId);
  } catch (err) {
    logger.warn("retry payment: Stripe subscription retrieve failed", {
      subscriptionId,
      error: errorText(err)
    });
    return null;
  }
}

async function resolveTargetInvoice(
  stripe: StripeRetryClient,
  customerId: string,
  invoiceId: string | undefined
): Promise<{ invoice: unknown } | RetryPaymentFailure> {
  if (invoiceId) {
    if (!/^in_[A-Za-z0-9]+$/.test(invoiceId)) {
      return { ok: false, status: 400, message: "Invoice id is not a Stripe invoice id." };
    }
    let invoice: unknown;
    try {
      invoice = await stripe.invoices.retrieve(invoiceId, { expand: INVOICE_EXPAND });
    } catch (err) {
      return { ok: false, status: 502, message: errorText(err) };
    }
    if (invoiceCustomerId(invoice) !== customerId) {
      return { ok: false, status: 409, message: WRONG_CUSTOMER };
    }
    if (!isMembershipSubscriptionInvoice(invoice)) {
      return { ok: false, status: 409, message: NOT_SUBSCRIPTION_INVOICE };
    }
    const status = asString(asRecord(invoice)?.status);
    if (status !== "open" && status !== "paid") {
      return {
        ok: false,
        status: 409,
        message: `Invoice ${invoiceId} is ${status ?? "unknown"}, so it cannot be paid here.`
      };
    }
    return { invoice };
  }

  let listed: { data: unknown[] };
  try {
    listed = await stripe.invoices.list({ customer: customerId, status: "open", limit: 20 });
  } catch (err) {
    return { ok: false, status: 502, message: errorText(err) };
  }
  const match = listed.data.find((row) => isMembershipSubscriptionInvoice(row));
  if (!match) return { ok: false, status: 404, message: NO_INVOICE };
  const id = asString(asRecord(match)?.id);
  if (!id) return { ok: false, status: 404, message: NO_INVOICE };
  try {
    const invoice = await stripe.invoices.retrieve(id, { expand: INVOICE_EXPAND });
    return { invoice };
  } catch (err) {
    return { ok: false, status: 502, message: errorText(err) };
  }
}

async function snapshotFor(
  stripe: StripeRetryClient,
  invoice: unknown
): Promise<InvoicePaymentFailureDetails> {
  return loadPaymentFailureSnapshot(invoice as InvoiceLike, failureSnapshotLookup(stripe));
}

export async function loadRetryPaymentPreview(
  input: { businessId: string; invoiceId?: string },
  deps: RetryPaymentDeps = {}
): Promise<PreviewResult> {
  const resolved = resolveDeps(deps);
  const ctx = await loadContext(input.businessId, resolved);
  if ("ok" in ctx) return ctx;
  const found = await resolveTargetInvoice(
    resolved.stripe,
    ctx.row.stripe_customer_id as string,
    input.invoiceId
  );
  if ("ok" in found) {
    if (found.status === 404 && found.message === NO_INVOICE) {
      return { ok: true, preview: null, emptyMessage: NO_INVOICE };
    }
    return found;
  }
  const invoiceSubId = invoiceSubscriptionId(found.invoice);
  const stripeSub = await readStripeSubscription(resolved.stripe, invoiceSubId);
  const assessment = assessReinstate({
    row: ctx.row,
    business: ctx.business,
    stripeStatus: stripeStatusOf(stripeSub),
    invoiceSubId,
    now: resolved.now
  });
  const blocker =
    assessment.action === "refuse"
      ? assessment.message
      : assessment.action === "already" && asString(asRecord(found.invoice)?.status) !== "paid"
        ? ALREADY_LIVE
        : null;
  const snapshot = await snapshotFor(resolved.stripe, found.invoice);
  return {
    ok: true,
    preview: previewFrom({
      invoice: found.invoice,
      snapshot,
      stripeStatus: stripeStatusOf(stripeSub),
      blocker
    }),
    emptyMessage: null
  };
}

async function restartStoppedVps(args: {
  row: SubscriptionRow;
  business: BusinessRow;
  deps: ResolvedDeps;
}): Promise<{ started: boolean; warning: string | null }> {
  if (!args.row.vps_stopped_at) return { started: false, warning: null };
  const provider = resolveVpsProvider(args.business.vps_provider);
  if (!providerUsesHostingerLifecycle(provider)) {
    return { started: false, warning: NOT_HOSTINGER };
  }
  const vmId = parseVmId(args.business.hostinger_vps_id);
  if (vmId == null) return { started: false, warning: NO_VM };

  let inventory: VpsInventoryRow | null = null;
  try {
    inventory = await args.deps.readInventory(vmId);
  } catch (err) {
    return { started: false, warning: errorText(err) };
  }
  if (inventory?.state === "retired") return { started: false, warning: BOX_RETIRED };
  if (
    inventory?.state === "assigned" &&
    inventory.assigned_business_id &&
    inventory.assigned_business_id !== args.row.business_id
  ) {
    return { started: false, warning: BOX_TAKEN };
  }
  if (inventory?.state === "available") {
    let claimed: VpsInventoryRow | null = null;
    try {
      claimed = await args.deps.claimVm(vmId, args.row.business_id);
    } catch (err) {
      return { started: false, warning: errorText(err) };
    }
    if (!claimed) return { started: false, warning: BOX_UNCLAIMED };
  }

  const ops: HostingerOp[] = [{ type: "start_vm", virtualMachineId: vmId }];
  const billingId = args.row.hostinger_billing_subscription_id;
  let warning: string | null = null;
  if (billingId && inventory?.never_renew !== true) {
    ops.push({ type: "enable_billing_auto_renewal", hostingerBillingSubscriptionId: billingId });
  } else if (inventory?.never_renew === true) {
    warning = NEVER_RENEW;
  }
  try {
    await args.deps.runLifecycle(
      emptyPlan(ops),
      { businessId: args.row.business_id, vpsHost: null }
    );
  } catch (err) {
    return { started: false, warning: `${errorText(err)} The subscription was still restored.` };
  }
  return { started: true, warning };
}

async function notifyPaid(args: {
  row: SubscriptionRow;
  business: BusinessRow | null;
  invoice: unknown;
  mode: "cleared" | "recreated" | "already" | "refused";
  stripeSubscriptionId: string | null;
  source: "admin" | "webhook";
  note: string | null;
  deps: ResolvedDeps;
  sendOwner: boolean;
}): Promise<void> {
  const invoiceId = asString(asRecord(args.invoice)?.id) ?? "";
  const period = invoicePeriodUnix(args.invoice);
  const ownerEmail = args.business?.owner_email?.trim() ?? "";
  const siteUrl = args.deps.appUrl;
  if (args.deps.resendApiKey && args.sendOwner && ownerEmail) {
    const locale = await args.deps.resolveLocale(ownerEmail);
    const built = buildPaymentReceivedEmail({
      recipientEmail: ownerEmail,
      siteUrl,
      periodStart: unixToIso(period.start),
      periodEnd: unixToIso(period.end),
      timeZone: args.business?.timezone ?? undefined,
      locale
    });
    try {
      const providerMessageId = await args.deps.sendEmail(
        args.deps.resendApiKey,
        ownerEmail,
        built.subject,
        { text: built.text, html: built.html }
      );
      await args.deps.recordEmail({
        businessId: args.row.business_id,
        toEmail: ownerEmail,
        template: "payment-received",
        subject: built.subject,
        bodyText: built.text,
        providerMessageId: providerMessageId ?? null,
        status: "sent"
      });
    } catch (err) {
      const errorMessage = errorText(err);
      await args.deps.recordEmail({
        businessId: args.row.business_id,
        toEmail: ownerEmail,
        template: "payment-received",
        subject: built.subject,
        bodyText: built.text,
        providerMessageId: null,
        status: "failed",
        errorMessage
      });
      logger.warn("owner payment-received email failed", {
        businessId: args.row.business_id,
        error: errorMessage
      });
    }
  } else if (!args.deps.resendApiKey && args.sendOwner) {
    logger.warn("owner payment-received skipped: RESEND_API_KEY missing", {
      businessId: args.row.business_id
    });
  }

  if (!args.deps.resendApiKey) {
    logger.warn("ops payment-reinstated skipped: RESEND_API_KEY missing", {
      businessId: args.row.business_id
    });
    return;
  }
  try {
    const built = buildOpsPaymentReinstatedEmail({
      businessId: args.row.business_id,
      businessName: args.business?.name ?? "",
      ownerName: args.business?.owner_name ?? null,
      ownerEmail: ownerEmail || "(none on file)",
      tier: args.row.tier,
      invoiceId,
      previousSubscriptionId: invoiceSubscriptionId(args.invoice),
      stripeSubscriptionId: args.stripeSubscriptionId,
      mode: args.mode,
      source: args.source,
      note: args.note,
      siteUrl
    });
    const subject = await args.deps.tagOpsSubject(built.subject, args.row.business_id);
    await args.deps.sendEmail(args.deps.resendApiKey, opsNotificationEmail(), subject, {
      text: built.text,
      html: built.html
    });
  } catch (err) {
    logger.warn("ops payment-reinstated email failed", {
      businessId: args.row.business_id,
      error: errorText(err)
    });
  }
}

async function reinstatePaidInvoice(args: {
  row: SubscriptionRow;
  business: BusinessRow | null;
  invoice: unknown;
  stripeSubscription: unknown | null;
  source: "admin" | "webhook";
  deps: ResolvedDeps;
}): Promise<ReinstateResult> {
  const invoiceId = asString(asRecord(args.invoice)?.id) ?? "";
  const invoiceSubId = invoiceSubscriptionId(args.invoice);
  const fresh = (await args.deps.readSubscription(args.row.business_id)) ?? args.row;
  const business = args.business ?? (await args.deps.readBusiness(args.row.business_id));
  const stripeSub =
    args.stripeSubscription ?? (await readStripeSubscription(args.deps.stripe, invoiceSubId));
  const assessment = assessReinstate({
    row: fresh,
    business,
    stripeStatus: stripeStatusOf(stripeSub),
    invoiceSubId,
    now: args.deps.now
  });

  if (assessment.action === "refuse") {
    await notifyPaid({
      row: fresh,
      business,
      invoice: args.invoice,
      mode: "refused",
      stripeSubscriptionId: fresh.stripe_subscription_id,
      source: args.source,
      note: assessment.message,
      deps: args.deps,
      sendOwner: false
    });
    return { ok: false, status: 409, message: assessment.message };
  } else if (assessment.action === "already") {
    const restart = await restartStoppedVps({
      row: fresh,
      business: business as BusinessRow,
      deps: args.deps
    });
    if (restart.started) {
      await args.deps.writeSubscription(fresh.id, { vps_stopped_at: null });
    }
    return {
      ok: true,
      mode: "already",
      stripeSubscriptionId: fresh.stripe_subscription_id,
      vpsRestarted: restart.started,
      vpsWarning: restart.warning,
      message: "This subscription was already reinstated."
    };
  }

  let stripeSubscriptionId = fresh.stripe_subscription_id;
  let createdSub: unknown = stripeSub;
  if (assessment.action === "recreate") {
    const customerId = fresh.stripe_customer_id;
    if (!customerId) return { ok: false, status: 409, message: NO_CUSTOMER };
    const items = recreationItems(stripeSub, fresh, args.deps.priceIdFor);
    if (!items) return { ok: false, status: 409, message: NO_PRICE };
    const periodEnd = invoicePeriodUnix(args.invoice).end;
    const trialEnd = trialEndForPaidPeriod(periodEnd, args.deps.now);
    const params: Record<string, unknown> = {
      customer: customerId,
      items,
      proration_behavior: "none",
      metadata: carriedMetadata(stripeSub, fresh)
    };
    if (trialEnd != null) params.trial_end = trialEnd;
    try {
      createdSub = await args.deps.stripe.subscriptions.create(params, {
        idempotencyKey: createIdempotencyKey(fresh.business_id, invoiceId)
      });
    } catch (err) {
      return { ok: false, status: 502, message: errorText(err) };
    }
    stripeSubscriptionId = asString(asRecord(createdSub)?.id);
    if (!stripeSubscriptionId) {
      return { ok: false, status: 502, message: "Stripe did not return a subscription id." };
    }
    const raced = await args.deps.readSubscription(fresh.business_id);
    if (raced?.wiped_at || business?.status === "wiped") {
      try {
        await args.deps.stripe.subscriptions.cancel(stripeSubscriptionId, {
          prorate: false,
          invoice_now: false
        });
      } catch (err) {
        logger.error("retry payment: failed to cancel the new subscription after a wipe", {
          businessId: fresh.business_id,
          stripeSubscriptionId,
          error: errorText(err)
        });
      }
      await notifyPaid({
        row: fresh,
        business,
        invoice: args.invoice,
        mode: "refused",
        stripeSubscriptionId,
        source: args.source,
        note: PAID_NOT_RESTORED_WIPED,
        deps: args.deps,
        sendOwner: false
      });
      return { ok: false, status: 409, message: PAID_NOT_RESTORED_WIPED };
    }
  }

  const restart = business
    ? await restartStoppedVps({
        row: fresh,
        business,
        deps: args.deps
      })
    : { started: false, warning: null };

  const periodCache = stripeSubscriptionPeriodCache(createdSub);
  const invoicePeriod = invoicePeriodUnix(args.invoice);
  const periodPatch =
    "stripe_current_period_end" in periodCache
      ? periodCache
      : invoicePeriod.start != null && invoicePeriod.end != null
        ? {
            stripe_current_period_start: unixToIso(invoicePeriod.start),
            stripe_current_period_end: unixToIso(invoicePeriod.end),
            stripe_subscription_cached_at: args.deps.now.toISOString()
          }
        : {};

  const patch: Parameters<typeof updateSubscription>[1] = {
    status: "active",
    ...periodPatch,
    ...contractTermNudgeRenewalClear(fresh, periodPatch)
  };
  if (assessment.action === "recreate") {
    patch.stripe_subscription_id = stripeSubscriptionId;
    patch.cancel_reason = null;
    patch.canceled_at = null;
    patch.grace_ends_at = null;
    patch.cancel_at_period_end = false;
  } else if (fresh.cancel_reason === "payment_failed") {
    patch.cancel_reason = null;
    patch.canceled_at = null;
    patch.grace_ends_at = null;
  }
  if (restart.started) patch.vps_stopped_at = null;
  await args.deps.writeSubscription(fresh.id, patch);

  const mode = assessment.action === "recreate" ? "recreated" : "cleared";
  await notifyPaid({
    row: fresh,
    business,
    invoice: args.invoice,
    mode,
    stripeSubscriptionId,
    source: args.source,
    note: restart.warning,
    deps: args.deps,
    sendOwner: true
  });
  const message =
    mode === "recreated"
      ? "Payment received. A new subscription is active through the paid period, and service was restored."
      : "Payment received. The subscription was still live, so failure state was cleared.";
  return {
    ok: true,
    mode,
    stripeSubscriptionId,
    vpsRestarted: restart.started,
    vpsWarning: restart.warning,
    message
  };
}

async function auditConfirm(
  deps: ResolvedDeps,
  input: { adminEmail: string; businessId: string; invoiceId: string; attemptId: string },
  detail: Record<string, unknown>
): Promise<void> {
  await deps.audit({
    adminEmail: input.adminEmail,
    action: "retry_payment_reinstate",
    businessId: input.businessId,
    detail: { invoiceId: input.invoiceId, attemptId: input.attemptId, ...detail }
  });
}

export async function confirmRetryPayment(
  input: { businessId: string; invoiceId: string; attemptId: string; adminEmail: string },
  deps: RetryPaymentDeps = {}
): Promise<ConfirmResult> {
  const resolved = resolveDeps(deps);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.attemptId)) {
    return { ok: false, status: 400, message: "attemptId must be a uuid." };
  }
  const ctx = await loadContext(input.businessId, resolved);
  if ("ok" in ctx) return ctx;
  const found = await resolveTargetInvoice(
    resolved.stripe,
    ctx.row.stripe_customer_id as string,
    input.invoiceId
  );
  if ("ok" in found) {
    await auditConfirm(resolved, input, { outcome: "refused", message: found.message });
    return found;
  }

  const invoiceSubId = invoiceSubscriptionId(found.invoice);
  const stripeSub = await readStripeSubscription(resolved.stripe, invoiceSubId);
  const assessment = assessReinstate({
    row: ctx.row,
    business: ctx.business,
    stripeStatus: stripeStatusOf(stripeSub),
    invoiceSubId,
    now: resolved.now
  });
  const status = asString(asRecord(found.invoice)?.status);
  if (assessment.action === "refuse" && status !== "paid") {
    await auditConfirm(resolved, input, { outcome: "refused", message: assessment.message });
    return { ok: false, status: 409, message: assessment.message };
  }
  if (assessment.action === "already" && status !== "paid") {
    await auditConfirm(resolved, input, { outcome: "refused", message: ALREADY_LIVE });
    return { ok: false, status: 409, message: ALREADY_LIVE };
  }
  if (
    assessment.action === "recreate" &&
    status !== "paid" &&
    !recreationItems(stripeSub, ctx.row, resolved.priceIdFor)
  ) {
    await auditConfirm(resolved, input, { outcome: "refused", message: NO_PRICE });
    return { ok: false, status: 409, message: NO_PRICE };
  }

  let paidInvoice = found.invoice;
  if (status !== "paid") {
    try {
      paidInvoice = withPaidPeriod(
        await resolved.stripe.invoices.pay(
          input.invoiceId,
          {},
          { idempotencyKey: payIdempotencyKey(input.invoiceId, input.attemptId) }
        ),
        found.invoice
      );
    } catch (err) {
      let fresh: unknown = null;
      try {
        fresh = await resolved.stripe.invoices.retrieve(input.invoiceId, { expand: INVOICE_EXPAND });
      } catch (retrieveErr) {
        const message = errorText(err);
        await auditConfirm(resolved, input, {
          outcome: "error",
          message,
          retrieveError: errorText(retrieveErr)
        });
        return { ok: false, status: 502, message };
      }
      if (asString(asRecord(fresh)?.status) === "paid") {
        paidInvoice = withPaidPeriod(fresh, found.invoice);
      } else {
        const fromError = declineFromPayError(err);
        const snapshot = await snapshotFor(resolved.stripe, fresh);
        const decline: DeclineView = {
          invoiceId: input.invoiceId,
          declineCode: fromError.declineCode ?? snapshot.declineCode,
          failureCode: fromError.failureCode ?? snapshot.failureCode,
          failureMessage: fromError.failureMessage ?? snapshot.failureMessage,
          adviceCode: fromError.adviceCode ?? snapshot.adviceCode,
          cardBrand: fromError.cardBrand ?? snapshot.cardBrand,
          cardLast4: fromError.cardLast4 ?? snapshot.cardLast4,
          hostedInvoiceUrl: asString(asRecord(fresh)?.hosted_invoice_url)
        };
        await auditConfirm(resolved, input, { outcome: "declined", ...decline });
        return { ok: true, outcome: "declined", decline };
      }
    }
  }

  if (asString(asRecord(paidInvoice)?.status) !== "paid") {
    const snapshot = await snapshotFor(resolved.stripe, paidInvoice);
    const decline: DeclineView = {
      invoiceId: input.invoiceId,
      declineCode: snapshot.declineCode,
      failureCode: snapshot.failureCode,
      failureMessage: snapshot.failureMessage ?? "The invoice was not paid.",
      adviceCode: snapshot.adviceCode,
      cardBrand: snapshot.cardBrand,
      cardLast4: snapshot.cardLast4,
      hostedInvoiceUrl: asString(asRecord(paidInvoice)?.hosted_invoice_url)
    };
    await auditConfirm(resolved, input, { outcome: "declined", ...decline });
    return { ok: true, outcome: "declined", decline };
  }

  const reinstated = await reinstatePaidInvoice({
    row: ctx.row,
    business: ctx.business,
    invoice: paidInvoice,
    stripeSubscription: stripeSub,
    source: "admin",
    deps: resolved
  });
  if (!reinstated.ok) {
    await auditConfirm(resolved, input, { outcome: "paid_not_reinstated", message: reinstated.message });
    return reinstated;
  }
  await auditConfirm(resolved, input, {
    outcome: "reinstated",
    mode: reinstated.mode,
    stripeSubscriptionId: reinstated.stripeSubscriptionId,
    vpsRestarted: reinstated.vpsRestarted,
    vpsWarning: reinstated.vpsWarning
  });
  return {
    ok: true,
    outcome: "reinstated",
    invoiceId: input.invoiceId,
    mode: reinstated.mode,
    stripeSubscriptionId: reinstated.stripeSubscriptionId,
    vpsRestarted: reinstated.vpsRestarted,
    vpsWarning: reinstated.vpsWarning,
    message: reinstated.message
  };
}

/**
 * invoice.paid hook. A normal renewal returns skip flags that leave the
 * existing writer alone. A payment-failed row in grace is reinstated here
 * so an owner who pays the hosted link does not stay canceled.
 */
export async function applyInvoicePaidReinstate(
  input: {
    existing: SubscriptionRow;
    invoice: unknown;
    stripeSubscription: unknown | null;
    eventId: string;
  },
  deps: RetryPaymentDeps = {}
): Promise<{ skipDefaultWrite: boolean; skipBookkeeping: boolean }> {
  const noop = { skipDefaultWrite: false, skipBookkeeping: false };
  const status = asString(asRecord(input.invoice)?.status);
  if (status && status !== "paid") return noop;

  const invoiceSubId = invoiceSubscriptionId(input.invoice);
  const stripeStatus = stripeStatusOf(input.stripeSubscription);
  if (
    stripeStatus === "canceled" &&
    input.existing.status === "active" &&
    input.existing.stripe_subscription_id &&
    invoiceSubId &&
    input.existing.stripe_subscription_id !== invoiceSubId
  ) {
    logger.info("invoice.paid for a canceled subscription after the row moved on", {
      eventId: input.eventId,
      businessId: input.existing.business_id,
      invoiceSubscriptionId: invoiceSubId,
      rowSubscriptionId: input.existing.stripe_subscription_id
    });
    return { skipDefaultWrite: true, skipBookkeeping: false };
  }
  if (input.existing.cancel_reason !== "payment_failed") return noop;
  if (input.existing.wiped_at) {
    logger.error("invoice.paid for a wiped payment-failed subscription; not reinstating", {
      eventId: input.eventId,
      businessId: input.existing.business_id,
      invoiceId: asString(asRecord(input.invoice)?.id)
    });
    return { skipDefaultWrite: true, skipBookkeeping: true };
  }

  const resolved = resolveDeps(deps);
  const business = await resolved.readBusiness(input.existing.business_id);
  const result = await reinstatePaidInvoice({
    row: input.existing,
    business,
    invoice: input.invoice,
    stripeSubscription: input.stripeSubscription,
    source: "webhook",
    deps: resolved
  });
  if (!result.ok) {
    logger.error("invoice.paid did not reinstate the payment-failed subscription", {
      eventId: input.eventId,
      businessId: input.existing.business_id,
      message: result.message
    });
    return { skipDefaultWrite: true, skipBookkeeping: true };
  }
  return { skipDefaultWrite: true, skipBookkeeping: false };
}
