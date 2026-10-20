import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BusinessRow } from "@/lib/db/businesses";
import type { SubscriptionRow } from "@/lib/db/subscriptions";
import {
  applyInvoicePaidReinstate,
  confirmRetryPayment,
  loadRetryPaymentPreview
} from "@/lib/billing/retry-payment-reinstate";

type RetryPaymentDeps = NonNullable<Parameters<typeof confirmRetryPayment>[1]>;
import { buildPaymentReceivedEmail } from "@/lib/email/templates/payment-received";
import { buildOpsPaymentReinstatedEmail } from "@/lib/email/templates/ops-payment-reinstated";

const BUSINESS_ID = "6cc2d7ba-a007-49d4-93a4-586967e147f1";
const INVOICE_ID = "in_1USeuRFv205jOP2f185Iplds";
const OLD_SUB = "sub_1UHmb8Fv205jOP2fgiVIVR1e";
const CUSTOMER = "cus_scar";
const ATTEMPT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ADMIN = "ops@example.com";
const PERIOD_START = Math.floor(Date.parse("2026-10-20T00:00:00.000Z") / 1000);
const PERIOD_END = Math.floor(Date.parse("2026-11-20T00:00:00.000Z") / 1000);
const NOW = new Date("2026-10-20T18:00:00.000Z");
const HOSTED = "https://invoice.stripe.com/i/acct_test/test_secret";

function openInvoice(overrides: Record<string, unknown> = {}) {
  return {
    id: INVOICE_ID,
    customer: CUSTOMER,
    status: "open",
    amount_due: 27900,
    currency: "usd",
    billing_reason: "subscription_cycle",
    period_start: PERIOD_START,
    period_end: PERIOD_END,
    hosted_invoice_url: HOSTED,
    parent: {
      subscription_details: {
        subscription: OLD_SUB,
        metadata: {}
      }
    },
    payments: {
      data: [
        {
          payment: {
            payment_intent: {
              last_payment_error: {
                code: "card_declined",
                decline_code: "insufficient_funds",
                message: "Your card has insufficient funds.",
                advice_code: "try_again_later",
                payment_method: { card: { brand: "visa", last4: "4242" } }
              }
            }
          }
        }
      ]
    },
    ...overrides
  };
}

function canceledStripeSub(overrides: Record<string, unknown> = {}) {
  return {
    id: OLD_SUB,
    status: "canceled",
    metadata: {
      businessId: "other-business",
      tier: "starter",
      billingPeriod: "annual",
      promotionId: "promo_1",
      promotionCode: "SCAR",
      promotionCouponId: "coupon_1",
      customerProfileId: "prof_1",
      lifecycleAction: "cancel",
      checkoutKind: "signup",
      subscriptionKind: "membership",
      recontract: "1",
      previousSubscriptionId: "sub_prev",
      blank: "  ",
      seats: 3
    },
    items: {
      data: [{ price: { id: "price_standard_monthly" }, quantity: 1 }]
    },
    ...overrides
  };
}

function scarRow(overrides: Partial<SubscriptionRow> = {}): SubscriptionRow {
  return {
    id: "local-sub",
    business_id: BUSINESS_ID,
    stripe_customer_id: CUSTOMER,
    stripe_subscription_id: OLD_SUB,
    tier: "standard",
    status: "canceled",
    billing_period: "monthly",
    renewal_at: null,
    commitment_months: 12,
    stripe_current_period_start: null,
    stripe_current_period_end: null,
    stripe_subscription_cached_at: null,
    membership_pack_addons: null,
    customer_profile_id: null,
    canceled_at: "2026-10-20T16:26:00.000Z",
    cancel_reason: "payment_failed",
    grace_ends_at: "2026-11-19T16:26:00.000Z",
    wiped_at: null,
    vps_stopped_at: "2026-10-20T16:26:00.000Z",
    hostinger_billing_subscription_id: "hbs_scar",
    cancel_at_period_end: true,
    stripe_refund_id: null,
    refund_amount_cents: null,
    contract_auto_renew: false,
    billing_paused: false,
    billing_pause_resumes_at: null,
    billing_paused_at: null,
    discount_coupon_id: null,
    discount_name: null,
    discount_percent_off: null,
    discount_amount_off_cents: null,
    discount_duration: null,
    discount_duration_in_months: null,
    discount_started_at: null,
    discount_ends_at: null,
    monthly_intro_nudge_sent_at: null,
    monthly_intro_ends_at: null,
    contract_term_nudge_sent_at: null,
    created_at: "2026-09-01T00:00:00.000Z",
    ...overrides
  };
}

function scarBusiness(overrides: Partial<BusinessRow> = {}): BusinessRow {
  return {
    id: BUSINESS_ID,
    name: "Scar Fairy",
    owner_email: "owner@scarfairy.example",
    owner_name: "Scar Owner",
    tier: "standard",
    status: "offline",
    hostinger_vps_id: "12345",
    vps_provider: "hostinger",
    timezone: "America/Phoenix",
    created_at: "2026-09-01T00:00:00.000Z",
    ...overrides
  } as BusinessRow;
}

function harness(options?: {
  invoice?: Record<string, unknown>;
  list?: unknown[];
  sub?: unknown;
  created?: unknown;
  row?: SubscriptionRow;
  business?: BusinessRow | null;
  now?: Date;
  resendApiKey?: string | null;
  inventory?: unknown;
}) {
  const invoice = options?.invoice ?? openInvoice();
  const stripe = {
    invoices: {
      list: vi.fn().mockResolvedValue({ data: options?.list ?? [invoice] }),
      retrieve: vi.fn().mockResolvedValue(invoice),
      pay: vi.fn().mockResolvedValue({ ...invoice, status: "paid" })
    },
    subscriptions: {
      retrieve: vi.fn().mockResolvedValue(options?.sub ?? canceledStripeSub()),
      create: vi.fn().mockResolvedValue(
        options?.created ?? {
          id: "sub_new",
          status: "trialing",
          current_period_start: PERIOD_START,
          current_period_end: PERIOD_END
        }
      ),
      cancel: vi.fn().mockResolvedValue({ id: "sub_new", status: "canceled" })
    },
    paymentIntents: { retrieve: vi.fn().mockResolvedValue(null) },
    charges: { retrieve: vi.fn().mockResolvedValue(null) }
  };
  const readSubscription = vi.fn().mockResolvedValue(options?.row ?? scarRow());
  const readBusiness = vi.fn().mockResolvedValue(
    options && "business" in options ? options.business : scarBusiness()
  );
  const writeSubscription = vi.fn().mockResolvedValue(undefined);
  const runLifecycle = vi.fn().mockResolvedValue(undefined);
  const readInventory = vi.fn().mockResolvedValue(
    options && "inventory" in options
      ? options.inventory
      : {
          vm_id: 12345,
          state: "assigned",
          assigned_business_id: BUSINESS_ID,
          never_renew: false
        }
  );
  const claimVm = vi.fn().mockResolvedValue({ vm_id: 12345, state: "assigned" });
  const sendEmail = vi.fn().mockResolvedValue("msg_1");
  const recordEmail = vi.fn().mockResolvedValue(undefined);
  const resolveLocale = vi.fn().mockResolvedValue("en");
  const audit = vi.fn().mockResolvedValue(undefined);
  const priceIdFor = vi.fn().mockReturnValue("price_resolved");
  const tagOpsSubject = vi.fn(async (subject: string) => subject);
  const deps: RetryPaymentDeps = {
    stripe,
    readBusiness,
    readSubscription,
    writeSubscription,
    runLifecycle,
    readInventory,
    claimVm,
    sendEmail,
    recordEmail,
    resolveLocale,
    audit,
    priceIdFor,
    tagOpsSubject,
    now: options?.now ?? NOW,
    resendApiKey: options && "resendApiKey" in options ? options.resendApiKey : "re_test",
    appUrl: "https://app.example.com/"
  };
  return {
    stripe,
    deps,
    readSubscription,
    readBusiness,
    writeSubscription,
    runLifecycle,
    readInventory,
    claimVm,
    sendEmail,
    recordEmail,
    resolveLocale,
    audit,
    priceIdFor
  };
}

function confirmInput(invoiceId = INVOICE_ID) {
  return {
    businessId: BUSINESS_ID,
    invoiceId,
    attemptId: ATTEMPT,
    adminEmail: ADMIN
  };
}

describe("loadRetryPaymentPreview", () => {
  it("shows the Scar Fairy open invoice: $279, Oct 20 through Nov 20, insufficient_funds", async () => {
    const h = harness();
    const result = await loadRetryPaymentPreview({ businessId: BUSINESS_ID }, h.deps);
    expect(result).toMatchObject({
      ok: true,
      emptyMessage: null,
      preview: {
        invoiceId: INVOICE_ID,
        amountCents: 27900,
        amountLabel: "$279.00",
        currency: "usd",
        periodStart: "2026-10-20T00:00:00.000Z",
        periodEnd: "2026-11-20T00:00:00.000Z",
        status: "open",
        hostedInvoiceUrl: HOSTED,
        declineCode: "insufficient_funds",
        failureCode: "card_declined",
        adviceCode: "try_again_later",
        cardBrand: "visa",
        cardLast4: "4242",
        stripeSubscriptionId: OLD_SUB,
        stripeSubscriptionStatus: "canceled",
        alreadyPaid: false,
        blocker: null
      }
    });
    expect(h.stripe.invoices.list).toHaveBeenCalledWith({
      customer: CUSTOMER,
      status: "open",
      limit: 20
    });
    expect(h.stripe.invoices.retrieve).toHaveBeenCalledWith(INVOICE_ID, {
      expand: ["payments.data.payment.payment_intent"]
    });
    expect(h.audit).not.toHaveBeenCalled();
  });

  it("skips manual and priority-support invoices and keeps the membership one", async () => {
    const membership = openInvoice();
    const h = harness({
      list: [
        [],
        { billing_reason: "manual", id: "in_manual" },
        {
          id: "in_priority",
          billing_reason: "subscription_cycle",
          parent: {
            subscription_details: {
              subscription: "sub_priority",
              metadata: { subscriptionKind: "priority_support" }
            }
          }
        },
        membership
      ]
    });
    const result = await loadRetryPaymentPreview({ businessId: BUSINESS_ID }, h.deps);
    expect(result.ok && result.preview?.invoiceId).toBe(INVOICE_ID);
  });

  it("accepts an explicit invoice id, including one the owner already paid", async () => {
    const h = harness({ invoice: openInvoice({ status: "paid", amount_paid: 27900 }) });
    const result = await loadRetryPaymentPreview(
      { businessId: BUSINESS_ID, invoiceId: INVOICE_ID },
      h.deps
    );
    expect(h.stripe.invoices.list).not.toHaveBeenCalled();
    expect(result.ok && result.preview).toMatchObject({
      alreadyPaid: true,
      status: "paid",
      blocker: null
    });
  });

  it("reads a thin invoice through the payment intent and the charge", async () => {
    const h = harness({
      invoice: openInvoice({
        payments: { data: [null, { payment: { payment_intent: "pi_thin", charge: "ch_thin" } }] }
      })
    });
    h.stripe.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_thin",
      latest_charge: "ch_thin",
      last_payment_error: {
        code: "card_declined",
        decline_code: "insufficient_funds",
        message: "Your card has insufficient funds.",
        advice_code: "try_again_later"
      }
    });
    h.stripe.charges.retrieve.mockResolvedValue({
      payment_method_details: { card: { brand: "visa", last4: "4242" } },
      outcome: { reason: "insufficient_funds" }
    });
    const result = await loadRetryPaymentPreview(
      { businessId: BUSINESS_ID, invoiceId: INVOICE_ID },
      h.deps
    );
    expect(h.stripe.paymentIntents.retrieve).toHaveBeenCalledWith("pi_thin", {
      expand: ["latest_charge"]
    });
    expect(h.stripe.charges.retrieve).toHaveBeenCalledWith("ch_thin");
    expect(result.ok && result.preview).toMatchObject({
      declineCode: "insufficient_funds",
      cardBrand: "visa",
      cardLast4: "4242"
    });
  });

  it("labels non-USD amounts and falls through amount fields and line periods", async () => {
    const cad = harness({
      invoice: openInvoice({ currency: "cad", amount_due: undefined, amount_remaining: 27900 })
    });
    const cadResult = await loadRetryPaymentPreview(
      { businessId: BUSINESS_ID, invoiceId: INVOICE_ID },
      cad.deps
    );
    expect(cadResult.ok && cadResult.preview?.amountLabel).toBe("279.00 CAD");

    const paidOnly = harness({
      invoice: openInvoice({
        amount_due: undefined,
        amount_remaining: undefined,
        amount_paid: 500,
        currency: null,
        period_start: 0,
        period_end: Number.NaN,
        lines: { data: [{ period: { start: PERIOD_START, end: PERIOD_END } }] }
      })
    });
    const paidResult = await loadRetryPaymentPreview(
      { businessId: BUSINESS_ID, invoiceId: INVOICE_ID },
      paidOnly.deps
    );
    expect(paidResult.ok && paidResult.preview).toMatchObject({
      amountLabel: "$5.00",
      periodStart: "2026-10-20T00:00:00.000Z",
      periodEnd: "2026-11-20T00:00:00.000Z"
    });

    const empty = harness({
      invoice: openInvoice({
        amount_due: undefined,
        amount_remaining: undefined,
        amount_paid: undefined,
        id: undefined,
        period_start: undefined,
        period_end: undefined
      })
    });
    const emptyResult = await loadRetryPaymentPreview(
      { businessId: BUSINESS_ID, invoiceId: INVOICE_ID },
      empty.deps
    );
    expect(emptyResult.ok && emptyResult.preview?.amountCents).toBe(0);
    expect(emptyResult.ok && emptyResult.preview?.periodStart).toBeNull();
  });

  it("resolves subscription ids from parent objects and the legacy field", async () => {
    const fromObject = harness({
      invoice: openInvoice({
        customer: { id: CUSTOMER },
        parent: { subscription_details: { subscription: { id: OLD_SUB } } }
      })
    });
    const objectResult = await loadRetryPaymentPreview(
      { businessId: BUSINESS_ID, invoiceId: INVOICE_ID },
      fromObject.deps
    );
    expect(objectResult.ok && objectResult.preview?.stripeSubscriptionId).toBe(OLD_SUB);

    const legacy = harness({
      invoice: openInvoice({
        parent: { subscription_details: { subscription: "  " } },
        subscription: OLD_SUB
      })
    });
    const legacyResult = await loadRetryPaymentPreview(
      { businessId: BUSINESS_ID, invoiceId: INVOICE_ID },
      legacy.deps
    );
    expect(legacyResult.ok && legacyResult.preview?.stripeSubscriptionId).toBe(OLD_SUB);

    const legacyObject = harness({
      invoice: openInvoice({
        parent: { subscription_details: { subscription: { id: "" } } },
        subscription: { id: "sub_legacy_obj" }
      }),
      sub: canceledStripeSub({ id: "sub_legacy_obj" })
    });
    const legacyObjectResult = await loadRetryPaymentPreview(
      { businessId: BUSINESS_ID, invoiceId: INVOICE_ID },
      legacyObject.deps
    );
    expect(legacyObjectResult.ok && legacyObjectResult.preview?.stripeSubscriptionId).toBe(
      "sub_legacy_obj"
    );

    const blank = harness({
      invoice: openInvoice({
        billing_reason: undefined,
        parent: { subscription_details: { subscription: { id: "" } } },
        subscription: "   "
      })
    });
    const blankResult = await loadRetryPaymentPreview(
      { businessId: BUSINESS_ID, invoiceId: INVOICE_ID },
      blank.deps
    );
    expect(blankResult).toMatchObject({
      ok: false,
      message: "That invoice is not a subscription invoice."
    });

    const noReason = harness({ invoice: openInvoice({ billing_reason: undefined }) });
    const noReasonResult = await loadRetryPaymentPreview(
      { businessId: BUSINESS_ID, invoiceId: INVOICE_ID },
      noReason.deps
    );
    expect(noReasonResult.ok && noReasonResult.preview?.invoiceId).toBe(INVOICE_ID);
  });

  it("rejects an invoice that is not this customer's open subscription invoice", async () => {
    const wrong = harness({ invoice: openInvoice({ customer: { id: "cus_other" } }) });
    const wrongResult = await loadRetryPaymentPreview(
      { businessId: BUSINESS_ID, invoiceId: INVOICE_ID },
      wrong.deps
    );
    expect(wrongResult).toMatchObject({
      ok: false,
      status: 409,
      message: "That invoice does not belong to this business."
    });

    const badId = harness();
    const badIdResult = await loadRetryPaymentPreview(
      { businessId: BUSINESS_ID, invoiceId: "not-an-invoice" },
      badId.deps
    );
    expect(badIdResult).toMatchObject({ ok: false, status: 400 });

    const manual = harness({ invoice: openInvoice({ billing_reason: "manual", parent: {} }) });
    const manualResult = await loadRetryPaymentPreview(
      { businessId: BUSINESS_ID, invoiceId: INVOICE_ID },
      manual.deps
    );
    expect(manualResult).toMatchObject({
      ok: false,
      message: "That invoice is not a subscription invoice."
    });

    const priority = harness({
      invoice: openInvoice({
        parent: {
          subscription_details: {
            subscription: OLD_SUB,
            metadata: { subscriptionKind: "priority_support" }
          }
        }
      })
    });
    const priorityResult = await loadRetryPaymentPreview(
      { businessId: BUSINESS_ID, invoiceId: INVOICE_ID },
      priority.deps
    );
    expect(priorityResult).toMatchObject({
      ok: false,
      message: "That invoice is not a subscription invoice."
    });

    const voided = harness({ invoice: openInvoice({ status: "void" }) });
    const voidedResult = await loadRetryPaymentPreview(
      { businessId: BUSINESS_ID, invoiceId: INVOICE_ID },
      voided.deps
    );
    expect(voidedResult).toMatchObject({
      ok: false,
      status: 409,
      message: expect.stringContaining("void")
    });

    const missing = harness({ invoice: openInvoice({ status: undefined }) });
    const missingResult = await loadRetryPaymentPreview(
      { businessId: BUSINESS_ID, invoiceId: INVOICE_ID },
      missing.deps
    );
    expect(missingResult).toMatchObject({
      ok: false,
      message: expect.stringContaining("unknown")
    });
  });

  it("turns Stripe read failures and an empty open list into preview results", async () => {
    const retrieveDown = harness();
    retrieveDown.stripe.invoices.retrieve.mockRejectedValue(new Error("stripe down"));
    const retrieveResult = await loadRetryPaymentPreview(
      { businessId: BUSINESS_ID, invoiceId: INVOICE_ID },
      retrieveDown.deps
    );
    expect(retrieveResult).toMatchObject({ ok: false, status: 502, message: "stripe down" });

    const listDown = harness();
    listDown.stripe.invoices.list.mockRejectedValue("list down");
    const listResult = await loadRetryPaymentPreview({ businessId: BUSINESS_ID }, listDown.deps);
    expect(listResult).toMatchObject({ ok: false, status: 502, message: "list down" });

    const empty = harness({ list: [] });
    const emptyResult = await loadRetryPaymentPreview({ businessId: BUSINESS_ID }, empty.deps);
    expect(emptyResult).toEqual({
      ok: true,
      preview: null,
      emptyMessage: "No open subscription invoice for this business."
    });

    const noId = harness({
      list: [
        {
          billing_reason: "subscription_update",
          parent: { subscription_details: { subscription: OLD_SUB } }
        }
      ]
    });
    const noIdResult = await loadRetryPaymentPreview({ businessId: BUSINESS_ID }, noId.deps);
    expect(noIdResult).toMatchObject({ ok: true, preview: null });

    const expandDown = harness();
    expandDown.stripe.invoices.retrieve.mockRejectedValueOnce(new Error("expand failed"));
    const expandResult = await loadRetryPaymentPreview(
      { businessId: BUSINESS_ID },
      expandDown.deps
    );
    expect(expandResult).toMatchObject({ ok: false, status: 502, message: "expand failed" });
  });

  it("surfaces a blocker and does not hide a subscription we could not read", async () => {
    const wiped = harness({ business: scarBusiness({ status: "wiped" }) });
    const wipedResult = await loadRetryPaymentPreview({ businessId: BUSINESS_ID }, wiped.deps);
    expect(wipedResult.ok && wipedResult.preview?.blocker).toMatch(/wiped/);

    const grace = harness({ now: new Date("2026-11-20T00:00:00.000Z") });
    const graceResult = await loadRetryPaymentPreview({ businessId: BUSINESS_ID }, grace.deps);
    expect(graceResult.ok && graceResult.preview?.blocker).toMatch(/grace window/);

    const otherReason = harness({
      row: scarRow({ cancel_reason: "user_period_end" })
    });
    const otherResult = await loadRetryPaymentPreview(
      { businessId: BUSINESS_ID },
      otherReason.deps
    );
    expect(otherResult.ok && otherResult.preview?.blocker).toMatch(/not canceled for a failed payment/);

    const unreadable = harness();
    unreadable.stripe.subscriptions.retrieve.mockRejectedValue("no such subscription");
    const unreadableResult = await loadRetryPaymentPreview(
      { businessId: BUSINESS_ID },
      unreadable.deps
    );
    expect(unreadableResult.ok && unreadableResult.preview?.blocker).toMatch(/Could not read/);

    const moved = harness({
      row: scarRow({
        status: "active",
        cancel_reason: null,
        stripe_subscription_id: "sub_live_other",
        canceled_at: null,
        grace_ends_at: null
      })
    });
    const movedResult = await loadRetryPaymentPreview({ businessId: BUSINESS_ID }, moved.deps);
    expect(movedResult.ok && movedResult.preview?.blocker).toMatch(/different live Stripe subscription/);

    const movedPaid = harness({
      invoice: openInvoice({ status: "paid" }),
      row: scarRow({
        status: "active",
        cancel_reason: null,
        stripe_subscription_id: "sub_live_other"
      })
    });
    const movedPaidResult = await loadRetryPaymentPreview(
      { businessId: BUSINESS_ID, invoiceId: INVOICE_ID },
      movedPaid.deps
    );
    expect(movedPaidResult.ok && movedPaidResult.preview?.blocker).toBeNull();
  });

  it("404s without a business, a subscription, or a Stripe customer", async () => {
    const noBiz = harness({ business: null });
    expect(await loadRetryPaymentPreview({ businessId: BUSINESS_ID }, noBiz.deps)).toMatchObject({
      ok: false,
      status: 404,
      message: "Business not found."
    });

    const noRow = harness();
    noRow.readSubscription.mockResolvedValue(null);
    expect(await loadRetryPaymentPreview({ businessId: BUSINESS_ID }, noRow.deps)).toMatchObject({
      ok: false,
      status: 404
    });

    const noCustomer = harness({ row: scarRow({ stripe_customer_id: null }) });
    expect(
      await loadRetryPaymentPreview({ businessId: BUSINESS_ID }, noCustomer.deps)
    ).toMatchObject({ ok: false, status: 409, message: expect.stringContaining("no Stripe customer") });
  });
});

describe("confirmRetryPayment", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("charges the card once and recreates the canceled Scar Fairy subscription through Nov 20", async () => {
    const h = harness();
    const result = await confirmRetryPayment(confirmInput(), h.deps);
    expect(h.stripe.invoices.pay).toHaveBeenCalledTimes(1);
    expect(h.stripe.invoices.pay).toHaveBeenCalledWith(
      INVOICE_ID,
      {},
      { idempotencyKey: `retry-pay_${INVOICE_ID}_${ATTEMPT}` }
    );
    expect(h.stripe.subscriptions.create).toHaveBeenCalledWith(
      {
        customer: CUSTOMER,
        items: [{ price: "price_standard_monthly", quantity: 1 }],
        proration_behavior: "none",
        trial_end: PERIOD_END,
        metadata: {
          businessId: BUSINESS_ID,
          tier: "standard",
          billingPeriod: "monthly",
          commitmentMonths: "12",
          promotionId: "promo_1",
          promotionCode: "SCAR",
          promotionCouponId: "coupon_1",
          customerProfileId: "prof_1"
        }
      },
      { idempotencyKey: `reinstate-sub_${BUSINESS_ID}_${INVOICE_ID}` }
    );
    expect(h.writeSubscription).toHaveBeenCalledWith(
      "local-sub",
      expect.objectContaining({
        status: "active",
        stripe_subscription_id: "sub_new",
        cancel_reason: null,
        canceled_at: null,
        grace_ends_at: null,
        cancel_at_period_end: false,
        vps_stopped_at: null,
        stripe_current_period_start: "2026-10-20T00:00:00.000Z",
        stripe_current_period_end: "2026-11-20T00:00:00.000Z"
      })
    );
    expect(h.runLifecycle).toHaveBeenCalledWith(
      expect.objectContaining({
        hostingerOps: [
          { type: "start_vm", virtualMachineId: 12345 },
          { type: "enable_billing_auto_renewal", hostingerBillingSubscriptionId: "hbs_scar" }
        ]
      }),
      { businessId: BUSINESS_ID, vpsHost: null }
    );
    expect(result).toMatchObject({
      ok: true,
      outcome: "reinstated",
      mode: "recreated",
      stripeSubscriptionId: "sub_new",
      vpsRestarted: true
    });
    expect(h.sendEmail).toHaveBeenCalledWith(
      "re_test",
      "owner@scarfairy.example",
      "Payment received, you're all set",
      expect.objectContaining({ text: expect.stringContaining("We received your subscription payment.") })
    );
    expect(h.recordEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BUSINESS_ID,
        template: "payment-received",
        status: "sent",
        providerMessageId: "msg_1"
      })
    );
    expect(h.sendEmail).toHaveBeenCalledWith(
      "re_test",
      expect.any(String),
      expect.stringContaining("Scar Fairy"),
      expect.objectContaining({ text: expect.stringContaining("admin retry") })
    );
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        adminEmail: ADMIN,
        action: "retry_payment_reinstate",
        businessId: BUSINESS_ID,
        detail: expect.objectContaining({ outcome: "reinstated", mode: "recreated", invoiceId: INVOICE_ID })
      })
    );
    expect(h.priceIdFor).not.toHaveBeenCalled();
  });

  it("copies every price item, drops junk rows, and keeps a trial only while the period is still ahead", async () => {
    const h = harness({
      sub: canceledStripeSub({
        items: {
          data: [
            null,
            "nope",
            { price: { id: "  " } },
            { price: { id: "price_standard_monthly" }, quantity: 0 },
            { price: "price_extra", quantity: 2 }
          ]
        }
      })
    });
    await confirmRetryPayment(confirmInput(), h.deps);
    expect(h.stripe.subscriptions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        items: [
          { price: "price_standard_monthly", quantity: 1 },
          { price: "price_extra", quantity: 2 }
        ]
      }),
      expect.any(Object)
    );

    const past = harness({
      now: new Date((PERIOD_END + 120) * 1000),
      row: scarRow({ grace_ends_at: null }),
      invoice: openInvoice({ status: "paid" })
    });
    await confirmRetryPayment(confirmInput(), past.deps);
    const params = past.stripe.subscriptions.create.mock.calls[0][0] as Record<string, unknown>;
    expect(params.trial_end).toBeUndefined();
    expect(past.stripe.invoices.pay).not.toHaveBeenCalled();
  });

  it("prices starter, standard, annual, and biennial from the catalog when the old subscription has no items", async () => {
    const h = harness({
      sub: canceledStripeSub({ items: { data: [] } }),
      row: scarRow({ tier: "starter", billing_period: "annual", commitment_months: null })
    });
    await confirmRetryPayment(confirmInput(), h.deps);
    expect(h.priceIdFor).toHaveBeenCalledWith("starter", "annual");
    expect(h.stripe.subscriptions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        items: [{ price: "price_resolved", quantity: 1 }],
        metadata: expect.not.objectContaining({ commitmentMonths: expect.anything() })
      }),
      expect.any(Object)
    );

    const biennial = harness({
      sub: canceledStripeSub({ items: undefined, metadata: null }),
      row: scarRow({ billing_period: "biennial" })
    });
    await confirmRetryPayment(confirmInput(), biennial.deps);
    expect(biennial.priceIdFor).toHaveBeenCalledWith("standard", "biennial");

    const noBillingPeriod = harness({
      invoice: openInvoice({ status: "paid" }),
      sub: canceledStripeSub({ metadata: { promotionId: "promo_1" } }),
      row: scarRow({ billing_period: null, vps_stopped_at: null })
    });
    await confirmRetryPayment(confirmInput(), noBillingPeriod.deps);
    const meta = noBillingPeriod.stripe.subscriptions.create.mock.calls[0][0].metadata as Record<
      string,
      string
    >;
    expect(meta.billingPeriod).toBeUndefined();
    expect(meta.businessId).toBe(BUSINESS_ID);
  });

  it("does not charge when there is no price to copy", async () => {
    const h = harness({
      sub: canceledStripeSub({ items: { data: [] } }),
      row: scarRow({ tier: "enterprise" })
    });
    const result = await confirmRetryPayment(confirmInput(), h.deps);
    expect(result).toMatchObject({ ok: false, status: 409 });
    expect(String((result as { message?: string }).message)).toMatch(/no Stripe price/);
    expect(h.stripe.invoices.pay).not.toHaveBeenCalled();
    expect(h.stripe.subscriptions.create).not.toHaveBeenCalled();
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({ detail: expect.objectContaining({ outcome: "refused" }) })
    );

    const noPeriod = harness({
      sub: canceledStripeSub({ items: { data: [] } }),
      row: scarRow({ billing_period: null })
    });
    expect(await confirmRetryPayment(confirmInput(), noPeriod.deps)).toMatchObject({
      ok: false,
      status: 409
    });
    expect(noPeriod.stripe.invoices.pay).not.toHaveBeenCalled();
  });

  it("does not charge a wiped workspace, a closed grace window, or a second live subscription", async () => {
    const wiped = harness({ row: scarRow({ wiped_at: "2026-10-20T17:00:00.000Z" }) });
    const wipedResult = await confirmRetryPayment(confirmInput(), wiped.deps);
    expect(wipedResult).toMatchObject({ ok: false, status: 409 });
    expect(wiped.stripe.invoices.pay).not.toHaveBeenCalled();

    const grace = harness({
      now: new Date("2026-11-19T16:26:00.000Z"),
      row: scarRow({ grace_ends_at: "not-a-date" })
    });
    expect(await confirmRetryPayment(confirmInput(), grace.deps)).toMatchObject({
      ok: false,
      message: expect.stringContaining("grace window")
    });

    const ended = harness({ now: new Date("2026-11-19T16:26:00.000Z") });
    expect(await confirmRetryPayment(confirmInput(), ended.deps)).toMatchObject({
      ok: false,
      message: expect.stringContaining("grace window")
    });

    const live = harness({
      row: scarRow({
        status: "active",
        cancel_reason: null,
        stripe_subscription_id: "sub_live_other"
      })
    });
    const liveResult = await confirmRetryPayment(confirmInput(), live.deps);
    expect(liveResult).toMatchObject({
      ok: false,
      message: expect.stringContaining("different live Stripe subscription")
    });
    expect(live.stripe.invoices.pay).not.toHaveBeenCalled();
    expect(live.writeSubscription).not.toHaveBeenCalled();
  });

  it("clears failure stamps when Stripe is still live and leaves a scheduled cancel alone", async () => {
    for (const status of ["active", "past_due", "trialing", "unpaid", "incomplete"] as const) {
      const h = harness({
        invoice: openInvoice({ status: "paid" }),
        sub: { id: OLD_SUB, status, current_period_start: PERIOD_START, current_period_end: PERIOD_END },
        row: scarRow({ status: "active", vps_stopped_at: null })
      });
      const result = await confirmRetryPayment(confirmInput(), h.deps);
      expect(result).toMatchObject({ ok: true, outcome: "reinstated", mode: "cleared" });
      expect(h.stripe.subscriptions.create).not.toHaveBeenCalled();
      expect(h.stripe.invoices.pay).not.toHaveBeenCalled();
      expect(h.writeSubscription).toHaveBeenCalledWith(
        "local-sub",
        expect.objectContaining({
          status: "active",
          cancel_reason: null,
          canceled_at: null,
          grace_ends_at: null
        })
      );
    }

    const scheduled = harness({
      invoice: openInvoice({ status: "paid" }),
      sub: { id: OLD_SUB, status: "active" },
      row: scarRow({
        status: "active",
        cancel_reason: "user_period_end",
        vps_stopped_at: null,
        grace_ends_at: null
      })
    });
    await confirmRetryPayment(confirmInput(), scheduled.deps);
    const patch = scheduled.writeSubscription.mock.calls[0][1] as Record<string, unknown>;
    expect(patch.status).toBe("active");
    expect(patch.cancel_reason).toBeUndefined();
    expect(patch.stripe_current_period_start).toBe("2026-10-20T00:00:00.000Z");
    expect(scheduled.stripe.subscriptions.create).not.toHaveBeenCalled();
  });

  it("uses the invoice period when the live subscription has no period fields", async () => {
    const h = harness({
      invoice: openInvoice({ status: "paid" }),
      sub: { id: OLD_SUB, status: "past_due" },
      row: scarRow({ vps_stopped_at: null })
    });
    await confirmRetryPayment(confirmInput(), h.deps);
    expect(h.writeSubscription).toHaveBeenCalledWith(
      "local-sub",
      expect.objectContaining({
        stripe_current_period_start: "2026-10-20T00:00:00.000Z",
        stripe_current_period_end: "2026-11-20T00:00:00.000Z",
        stripe_subscription_cached_at: NOW.toISOString()
      })
    );
  });

  it("reports a decline and changes nothing else", async () => {
    const h = harness();
    h.stripe.invoices.pay.mockRejectedValue({
      message: "outer",
      raw: {
        message: "raw message",
        payment_intent: {
          last_payment_error: {
            code: "card_declined",
            decline_code: "insufficient_funds",
            message: "Your card has insufficient funds.",
            advice_code: "try_again_later",
            payment_method: { card: { brand: "visa", last4: "4242" } }
          }
        }
      }
    });
    const result = await confirmRetryPayment(confirmInput(), h.deps);
    expect(h.stripe.invoices.pay).toHaveBeenCalledTimes(1);
    expect(h.writeSubscription).not.toHaveBeenCalled();
    expect(h.stripe.subscriptions.create).not.toHaveBeenCalled();
    expect(h.sendEmail).not.toHaveBeenCalled();
    expect(result).toEqual({
      ok: true,
      outcome: "declined",
      decline: {
        invoiceId: INVOICE_ID,
        declineCode: "insufficient_funds",
        failureCode: "card_declined",
        failureMessage: "Your card has insufficient funds.",
        adviceCode: "try_again_later",
        cardBrand: "visa",
        cardLast4: "4242",
        hostedInvoiceUrl: HOSTED
      }
    });
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({ detail: expect.objectContaining({ outcome: "declined" }) })
    );
  });

  it("fills every decline field from the invoice when the pay error is not a Stripe error", async () => {
    const h = harness();
    h.stripe.invoices.pay.mockRejectedValue("nope");
    const result = await confirmRetryPayment(confirmInput(), h.deps);
    expect(result).toMatchObject({
      ok: true,
      outcome: "declined",
      decline: {
        declineCode: "insufficient_funds",
        failureCode: "card_declined",
        failureMessage: "Your card has insufficient funds.",
        adviceCode: "try_again_later",
        cardBrand: "visa",
        cardLast4: "4242"
      }
    });
  });

  it("fills the decline from the invoice when the pay error has no card", async () => {
    const h = harness();
    h.stripe.invoices.pay.mockRejectedValue({
      message: "outer",
      raw: {
        code: "card_declined",
        decline_code: "insufficient_funds",
        message: "Your card has insufficient funds.",
        advice_code: "try_again_later"
      }
    });
    const result = await confirmRetryPayment(confirmInput(), h.deps);
    expect(result).toMatchObject({
      ok: true,
      outcome: "declined",
      decline: { cardBrand: "visa", cardLast4: "4242", declineCode: "insufficient_funds" }
    });
  });

  it("reinstates when pay throws but the invoice is already paid, copying a thin period", async () => {
    const h = harness();
    h.stripe.invoices.pay.mockRejectedValue(new Error("Invoice is already paid"));
    h.stripe.invoices.retrieve
      .mockResolvedValueOnce(openInvoice())
      .mockResolvedValueOnce({ id: INVOICE_ID, status: "paid", customer: CUSTOMER });
    const result = await confirmRetryPayment(confirmInput(), h.deps);
    expect(result).toMatchObject({ ok: true, outcome: "reinstated", mode: "recreated" });
    expect(h.stripe.subscriptions.create).toHaveBeenCalledWith(
      expect.objectContaining({ trial_end: PERIOD_END }),
      expect.any(Object)
    );
  });

  it("returns the pay error when the follow-up retrieve also fails", async () => {
    const h = harness();
    h.stripe.invoices.pay.mockRejectedValue("pay broke");
    h.stripe.invoices.retrieve
      .mockResolvedValueOnce(openInvoice())
      .mockRejectedValueOnce(new Error("retrieve broke"));
    const result = await confirmRetryPayment(confirmInput(), h.deps);
    expect(result).toMatchObject({ ok: false, status: 502, message: "pay broke" });
    expect(h.writeSubscription).not.toHaveBeenCalled();
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.objectContaining({ outcome: "error", retrieveError: "retrieve broke" })
      })
    );
  });

  it("keeps a non-object pay response on the decline path and copies a missing id", async () => {
    const empty = harness();
    empty.stripe.invoices.pay.mockResolvedValue(null);
    const emptyResult = await confirmRetryPayment(confirmInput(), empty.deps);
    expect(emptyResult).toMatchObject({ ok: true, outcome: "declined" });

    const noId = harness({
      invoice: openInvoice({
        period_start: undefined,
        period_end: undefined,
        lines: undefined
      })
    });
    noId.stripe.invoices.pay.mockResolvedValue({ status: "paid" });
    const noIdResult = await confirmRetryPayment(confirmInput(), noId.deps);
    expect(noIdResult).toMatchObject({ ok: true, outcome: "reinstated", mode: "recreated" });
    const params = noId.stripe.subscriptions.create.mock.calls[0][0] as Record<string, unknown>;
    expect(params.trial_end).toBeUndefined();

    const noStatus = harness();
    noStatus.stripe.invoices.pay.mockResolvedValue({ id: INVOICE_ID });
    const noStatusResult = await confirmRetryPayment(confirmInput(), noStatus.deps);
    expect(noStatusResult).toMatchObject({ ok: true, outcome: "declined" });
  });

  it("treats a pay response that is not paid as a decline", async () => {
    const h = harness();
    h.stripe.invoices.pay.mockResolvedValue({ id: INVOICE_ID, status: "open", hosted_invoice_url: HOSTED });
    const result = await confirmRetryPayment(confirmInput(), h.deps);
    expect(result).toMatchObject({
      ok: true,
      outcome: "declined",
      decline: { failureMessage: "The invoice was not paid.", hostedInvoiceUrl: HOSTED }
    });
    expect(h.stripe.invoices.pay).toHaveBeenCalledTimes(1);
    expect(h.writeSubscription).not.toHaveBeenCalled();
  });

  it("copies the paid period onto a thin pay response", async () => {
    const h = harness({ sub: canceledStripeSub({ items: { data: [] }, metadata: {} }) });
    h.stripe.invoices.pay.mockResolvedValue({ id: INVOICE_ID, status: "paid" });
    const result = await confirmRetryPayment(confirmInput(), h.deps);
    expect(result).toMatchObject({ ok: true, mode: "recreated" });
    expect(h.stripe.subscriptions.create).toHaveBeenCalledWith(
      expect.objectContaining({ trial_end: PERIOD_END }),
      expect.any(Object)
    );
  });

  it("cancels a subscription created in the same moment the workspace is wiped", async () => {
    const h = harness();
    h.readSubscription
      .mockResolvedValueOnce(scarRow())
      .mockResolvedValueOnce(scarRow())
      .mockResolvedValueOnce(scarRow({ wiped_at: "2026-10-20T18:01:00.000Z" }));
    const result = await confirmRetryPayment(confirmInput(), h.deps);
    expect(h.stripe.subscriptions.cancel).toHaveBeenCalledWith("sub_new", {
      prorate: false,
      invoice_now: false
    });
    expect(result).toMatchObject({
      ok: false,
      status: 409,
      message: expect.stringContaining("wiped")
    });
    expect(h.writeSubscription).not.toHaveBeenCalled();
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({ detail: expect.objectContaining({ outcome: "paid_not_reinstated" }) })
    );
    expect(h.sendEmail).toHaveBeenCalledWith(
      "re_test",
      expect.any(String),
      expect.stringContaining("was not restored"),
      expect.any(Object)
    );
    const ownerSends = h.sendEmail.mock.calls.filter((call) => call[1] === "owner@scarfairy.example");
    expect(ownerSends).toHaveLength(0);
  });

  it("still refuses when canceling that raced subscription fails", async () => {
    const h = harness();
    h.readSubscription
      .mockResolvedValueOnce(scarRow())
      .mockResolvedValueOnce(scarRow())
      .mockResolvedValueOnce(scarRow({ wiped_at: "2026-10-20T18:01:00.000Z" }));
    h.stripe.subscriptions.cancel.mockRejectedValue("cancel down");
    const result = await confirmRetryPayment(confirmInput(), h.deps);
    expect(result).toMatchObject({ ok: false, status: 409 });
    expect(h.writeSubscription).not.toHaveBeenCalled();
  });

  it("surfaces Stripe create failures and a missing subscription id", async () => {
    const failed = harness();
    failed.stripe.subscriptions.create.mockRejectedValue(new Error("create down"));
    expect(await confirmRetryPayment(confirmInput(), failed.deps)).toMatchObject({
      ok: false,
      status: 502,
      message: "create down"
    });

    const noId = harness();
    noId.stripe.subscriptions.create.mockResolvedValue({});
    expect(await confirmRetryPayment(confirmInput(), noId.deps)).toMatchObject({
      ok: false,
      status: 502,
      message: "Stripe did not return a subscription id."
    });
    expect(noId.writeSubscription).not.toHaveBeenCalled();
  });

  it("audits a bad invoice and ignores a bad attempt id", async () => {
    const h = harness();
    const badInvoice = await confirmRetryPayment(confirmInput("nope"), h.deps);
    expect(badInvoice).toMatchObject({ ok: false, status: 400 });
    expect(h.audit).toHaveBeenCalled();

    const missing = harness({ business: null });
    const noBiz = await confirmRetryPayment(confirmInput(), missing.deps);
    expect(noBiz).toMatchObject({ ok: false, status: 404 });
    expect(missing.audit).not.toHaveBeenCalled();

    const badAttempt = await confirmRetryPayment(
      { ...confirmInput(), attemptId: "not-a-uuid" },
      harness().deps
    );
    expect(badAttempt).toMatchObject({ ok: false, status: 400, message: "attemptId must be a uuid." });
  });

  it("restarts a stopped VPS only when this business still owns it", async () => {
    const cases: Array<{
      name: string;
      business?: Partial<BusinessRow>;
      inventory?: unknown;
      claim?: unknown;
      lifecycleError?: unknown;
      started: boolean;
      warning?: RegExp;
      ops?: string[];
    }> = [
      {
        name: "no vm",
        business: { hostinger_vps_id: null },
        started: false,
        warning: /no VPS id/
      },
      {
        name: "zero vm",
        business: { hostinger_vps_id: "0" },
        started: false,
        warning: /no VPS id/
      },
      {
        name: "unsafe vm",
        business: { hostinger_vps_id: "9007199254740993" },
        started: false,
        warning: /no VPS id/
      },
      {
        name: "byos",
        business: { vps_provider: "byos" },
        started: false,
        warning: /not restarted from here/
      },
      {
        name: "retired",
        inventory: { state: "retired", assigned_business_id: null, never_renew: false },
        started: false,
        warning: /retired/
      },
      {
        name: "taken",
        inventory: { state: "assigned", assigned_business_id: "other-biz", never_renew: false },
        started: false,
        warning: /another business/
      },
      {
        name: "unclaimed",
        inventory: { state: "available", assigned_business_id: null, never_renew: false },
        claim: null,
        started: false,
        warning: /could not be claimed/
      }
    ];
    for (const item of cases) {
      const h = harness({
        business: scarBusiness(item.business),
        ...(item.inventory !== undefined ? { inventory: item.inventory } : {})
      });
      if (item.claim !== undefined) h.claimVm.mockResolvedValue(item.claim);
      const result = await confirmRetryPayment(confirmInput(), h.deps);
      expect(result, item.name).toMatchObject({ ok: true, vpsRestarted: item.started });
      if (item.warning) {
        expect((result as { vpsWarning?: string }).vpsWarning, item.name).toMatch(item.warning);
      }
      if (!item.started) expect(h.runLifecycle, item.name).not.toHaveBeenCalled();
    }

    const claimed = harness({
      inventory: { state: "available", assigned_business_id: null, never_renew: false }
    });
    claimed.claimVm.mockResolvedValue({ vm_id: 12345 });
    const claimedResult = await confirmRetryPayment(confirmInput(), claimed.deps);
    expect(claimedResult).toMatchObject({ ok: true, vpsRestarted: true, vpsWarning: null });
    expect(claimed.claimVm).toHaveBeenCalledWith(12345, BUSINESS_ID);
    expect(claimed.runLifecycle.mock.calls[0][0].hostingerOps).toEqual([
      { type: "start_vm", virtualMachineId: 12345 },
      { type: "enable_billing_auto_renewal", hostingerBillingSubscriptionId: "hbs_scar" }
    ]);

    const never = harness({
      inventory: { state: "assigned", assigned_business_id: BUSINESS_ID, never_renew: true }
    });
    const neverResult = await confirmRetryPayment(confirmInput(), never.deps);
    expect(neverResult).toMatchObject({ ok: true, vpsRestarted: true });
    expect((neverResult as { vpsWarning?: string }).vpsWarning).toMatch(/never renew/);
    expect(never.runLifecycle.mock.calls[0][0].hostingerOps).toEqual([
      { type: "start_vm", virtualMachineId: 12345 }
    ]);

    const noBilling = harness({
      row: scarRow({ hostinger_billing_subscription_id: null }),
      inventory: { state: "assigned", assigned_business_id: null, never_renew: false }
    });
    const noBillingResult = await confirmRetryPayment(confirmInput(), noBilling.deps);
    expect(noBillingResult).toMatchObject({ ok: true, vpsRestarted: true, vpsWarning: null });
    expect(noBilling.runLifecycle.mock.calls[0][0].hostingerOps).toEqual([
      { type: "start_vm", virtualMachineId: 12345 }
    ]);

    const missingRow = harness({ inventory: null });
    const missingResult = await confirmRetryPayment(confirmInput(), missingRow.deps);
    expect(missingResult).toMatchObject({ ok: true, vpsRestarted: true });

    const inventoryDown = harness();
    inventoryDown.readInventory.mockRejectedValue(new Error("inventory down"));
    const inventoryResult = await confirmRetryPayment(confirmInput(), inventoryDown.deps);
    expect(inventoryResult).toMatchObject({
      ok: true,
      vpsRestarted: false,
      vpsWarning: "inventory down"
    });

    const startDown = harness();
    startDown.runLifecycle.mockRejectedValue("start down");
    const startResult = await confirmRetryPayment(confirmInput(), startDown.deps);
    expect(startResult).toMatchObject({
      ok: true,
      vpsRestarted: false,
      vpsWarning: "start down The subscription was still restored."
    });
    const startPatch = startDown.writeSubscription.mock.calls[0][1] as Record<string, unknown>;
    expect(startPatch.vps_stopped_at).toBeUndefined();
  });

  it("skips a second owner email when the row already moved on, and still retries a stopped VPS", async () => {
    const h = harness({
      invoice: openInvoice({ status: "paid" }),
      row: scarRow({
        status: "active",
        cancel_reason: null,
        canceled_at: null,
        grace_ends_at: null,
        stripe_subscription_id: "sub_live_other"
      })
    });
    const result = await confirmRetryPayment(confirmInput(), h.deps);
    expect(result).toMatchObject({
      ok: true,
      mode: "already",
      stripeSubscriptionId: "sub_live_other",
      vpsRestarted: true
    });
    expect(h.stripe.subscriptions.create).not.toHaveBeenCalled();
    expect(h.stripe.invoices.pay).not.toHaveBeenCalled();
    expect(h.sendEmail).not.toHaveBeenCalled();
    expect(h.writeSubscription).toHaveBeenCalledWith("local-sub", { vps_stopped_at: null });
  });

  it("logs a failed owner email and still tells ops", async () => {
    const h = harness();
    h.sendEmail.mockRejectedValueOnce(new Error("resend down")).mockResolvedValueOnce("ops_1");
    const result = await confirmRetryPayment(confirmInput(), h.deps);
    expect(result).toMatchObject({ ok: true, mode: "recreated" });
    expect(h.recordEmail).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed", errorMessage: "resend down" })
    );
    expect(h.sendEmail).toHaveBeenCalledTimes(2);
  });

  it("skips mail when the owner address or the API key is missing", async () => {
    const noOwner = harness({ business: scarBusiness({ owner_email: "  ", owner_name: null, name: "" }) });
    await confirmRetryPayment(confirmInput(), noOwner.deps);
    expect(noOwner.recordEmail).not.toHaveBeenCalled();
    expect(noOwner.sendEmail).toHaveBeenCalledTimes(1);
    expect(noOwner.sendEmail.mock.calls[0][2]).toContain("(unnamed)");

    const noKey = harness({ resendApiKey: null });
    const noKeyResult = await confirmRetryPayment(confirmInput(), noKey.deps);
    expect(noKeyResult).toMatchObject({ ok: true });
    expect(noKey.sendEmail).not.toHaveBeenCalled();
    expect(noKey.recordEmail).not.toHaveBeenCalled();
  });

  it("keeps the subscription restore when the ops email fails", async () => {
    const h = harness();
    h.resolveLocale.mockResolvedValue("es");
    h.sendEmail.mockResolvedValueOnce("owner_1").mockRejectedValueOnce("ops down");
    const result = await confirmRetryPayment(confirmInput(), h.deps);
    expect(result).toMatchObject({ ok: true, mode: "recreated" });
    expect(h.sendEmail.mock.calls[0][2]).toBe("Pago recibido, ya quedó todo listo");
  });

  it("refuses a recreate when the customer id disappeared before the new subscription", async () => {
    const h = harness({ invoice: openInvoice({ status: "paid" }) });
    h.readSubscription
      .mockResolvedValueOnce(scarRow())
      .mockResolvedValueOnce(scarRow({ stripe_customer_id: null }));
    const result = await confirmRetryPayment(confirmInput(), h.deps);
    expect(result).toMatchObject({
      ok: false,
      status: 409,
      message: expect.stringContaining("no Stripe customer")
    });
    expect(h.stripe.invoices.pay).not.toHaveBeenCalled();
    expect(h.stripe.subscriptions.create).not.toHaveBeenCalled();
  });

  it("omits the trial when the paid invoice has no period end", async () => {
    const h = harness({
      invoice: openInvoice({
        status: "paid",
        period_start: undefined,
        period_end: undefined,
        lines: undefined
      }),
      sub: { id: OLD_SUB, status: "canceled" }
    });
    h.stripe.subscriptions.create.mockResolvedValue({ id: "sub_new", status: "trialing" });
    await confirmRetryPayment(confirmInput(), h.deps);
    const params = h.stripe.subscriptions.create.mock.calls[0][0] as Record<string, unknown>;
    expect(params.trial_end).toBeUndefined();
    const patch = h.writeSubscription.mock.calls[0][1] as Record<string, unknown>;
    expect(patch.stripe_current_period_end).toBeUndefined();
  });

  it("uses the row from the click when the follow-up read is empty", async () => {
    const h = harness({ invoice: openInvoice({ status: "paid" }), row: scarRow({ vps_stopped_at: null }) });
    h.readSubscription.mockResolvedValueOnce(scarRow({ vps_stopped_at: null })).mockResolvedValueOnce(null);
    const result = await confirmRetryPayment(confirmInput(), h.deps);
    expect(result).toMatchObject({ ok: true, mode: "recreated", stripeSubscriptionId: "sub_new" });
  });

  it("does not write the stopped stamp when the VPS was not stopped", async () => {
    const h = harness({
      invoice: openInvoice({ status: "paid" }),
      row: scarRow({
        status: "active",
        cancel_reason: null,
        canceled_at: null,
        grace_ends_at: null,
        stripe_subscription_id: "sub_live_other",
        vps_stopped_at: null
      })
    });
    const result = await confirmRetryPayment(confirmInput(), h.deps);
    expect(result).toMatchObject({ ok: true, mode: "already", vpsRestarted: false });
    expect(h.writeSubscription).not.toHaveBeenCalled();
  });

  it("records a null provider id when the mailer returns none", async () => {
    const business = scarBusiness();
    delete (business as { timezone?: string }).timezone;
    const h = harness({ business, row: scarRow({ vps_stopped_at: null }) });
    h.sendEmail.mockResolvedValueOnce(null);
    await confirmRetryPayment(confirmInput(), h.deps);
    expect(h.recordEmail).toHaveBeenCalledWith(
      expect.objectContaining({ providerMessageId: null, status: "sent" })
    );
  });

  it("notifies ops when a paid invoice cannot be restored", async () => {
    const h = harness({
      invoice: openInvoice({ status: "paid" }),
      row: scarRow({ cancel_reason: "user_period_end" }),
      sub: canceledStripeSub()
    });
    const result = await confirmRetryPayment(confirmInput(), h.deps);
    expect(result).toMatchObject({ ok: false, status: 409 });
    expect(h.stripe.invoices.pay).not.toHaveBeenCalled();
    expect(h.stripe.subscriptions.create).not.toHaveBeenCalled();
    expect(h.sendEmail.mock.calls[0][2]).toContain("was not restored");

    const noPrice = harness({
      invoice: openInvoice({ status: "paid" }),
      sub: canceledStripeSub({ items: { data: [] } }),
      row: scarRow({ tier: "enterprise", vps_stopped_at: null })
    });
    const noPriceResult = await confirmRetryPayment(confirmInput(), noPrice.deps);
    expect(noPriceResult).toMatchObject({
      ok: false,
      message: expect.stringContaining("no Stripe price")
    });
    expect(noPrice.stripe.subscriptions.create).not.toHaveBeenCalled();
  });

  it("uses the subscription line period, not the invoice-level lookback, as trial_end", async () => {
    const previousStart = Math.floor(Date.parse("2026-09-20T00:00:00.000Z") / 1000);
    const previousEnd = Math.floor(Date.parse("2026-10-20T00:00:00.000Z") / 1000);
    const shorterEnd = Math.floor(Date.parse("2026-11-01T00:00:00.000Z") / 1000);
    const invoice = openInvoice({
      period_start: previousStart,
      period_end: previousEnd,
      lines: {
        data: [
          null,
          {
            period: { start: previousEnd, end: previousEnd + 3600 },
            parent: {
              type: "subscription_item_details",
              subscription_item_details: {
                proration: true,
                subscription: OLD_SUB,
                subscription_item: "si_prorate"
              }
            }
          },
          {
            type: "invoiceitem",
            period: { start: previousEnd, end: shorterEnd }
          },
          {
            period: { start: PERIOD_START, end: shorterEnd },
            parent: {
              type: "subscription_item_details",
              subscription_item_details: {
                proration: false,
                subscription: OLD_SUB,
                subscription_item: "si_addon"
              }
            },
            proration: true
          },
          {
            period: { start: PERIOD_START },
            parent: { type: "subscription_item_details" }
          },
          {
            period: { end: PERIOD_END },
            parent: {
              subscription_item_details: {
                subscription: OLD_SUB,
                subscription_item: "si_partial"
              }
            }
          },
          {
            period: { start: PERIOD_START, end: shorterEnd },
            parent: {
              type: "subscription_item_details",
              subscription_item_details: {
                proration: false,
                subscription: OLD_SUB,
                subscription_item: "si_short"
              }
            }
          },
          {
            period: { start: PERIOD_START, end: PERIOD_END },
            parent: {
              type: "subscription_item_details",
              subscription_item_details: {
                proration: false,
                subscription: OLD_SUB,
                subscription_item: "si_base"
              }
            }
          },
          {
            period: { start: PERIOD_START, end: shorterEnd },
            parent: {
              type: "subscription_item_details",
              subscription_item_details: {
                proration: false,
                subscription: OLD_SUB,
                subscription_item: "si_later_shorter"
              }
            }
          }
        ]
      }
    });
    const h = harness({
      invoice,
      created: { id: "sub_new", status: "trialing" }
    });
    const result = await confirmRetryPayment(confirmInput(), h.deps);
    expect(result).toMatchObject({ ok: true, outcome: "reinstated", mode: "recreated" });
    expect(h.stripe.subscriptions.create).toHaveBeenCalledWith(
      expect.objectContaining({ trial_end: PERIOD_END }),
      expect.any(Object)
    );
    expect(h.writeSubscription).toHaveBeenCalledWith(
      "local-sub",
      expect.objectContaining({
        stripe_current_period_start: "2026-10-20T00:00:00.000Z",
        stripe_current_period_end: "2026-11-20T00:00:00.000Z"
      })
    );
    const ownerBody = h.recordEmail.mock.calls[0][0] as { bodyText: string };
    expect(ownerBody.bodyText).toContain("November");
    expect(ownerBody.bodyText).not.toContain("September");
  });

  it("falls back to a legacy subscription line, then the invoice period, then any line", async () => {
    const legacyEnd = Math.floor(Date.parse("2026-12-20T00:00:00.000Z") / 1000);
    const legacy = harness({
      invoice: openInvoice({
        period_start: undefined,
        period_end: undefined,
        lines: {
          data: [
            {
              type: "subscription",
              proration: false,
              period: { start: PERIOD_START, end: legacyEnd }
            }
          ]
        }
      }),
      created: { id: "sub_new", status: "trialing" }
    });
    await confirmRetryPayment(confirmInput(), legacy.deps);
    expect(legacy.stripe.subscriptions.create.mock.calls[0][0]).toMatchObject({
      trial_end: legacyEnd
    });

    const topLevel = harness({
      invoice: openInvoice({
        lines: { data: [{ type: "subscription", proration: true, period: { start: PERIOD_START } }] }
      })
    });
    await confirmRetryPayment(confirmInput(), topLevel.deps);
    expect(topLevel.stripe.subscriptions.create.mock.calls[0][0]).toMatchObject({
      trial_end: PERIOD_END
    });

    const lineOnlyEnd = Math.floor(Date.parse("2026-11-15T00:00:00.000Z") / 1000);
    const lineOnly = harness({
      invoice: openInvoice({
        period_start: undefined,
        period_end: undefined,
        lines: { data: [{ period: { start: PERIOD_START, end: lineOnlyEnd } }] }
      }),
      created: { id: "sub_new", status: "trialing" }
    });
    await confirmRetryPayment(confirmInput(), lineOnly.deps);
    expect(lineOnly.stripe.subscriptions.create.mock.calls[0][0]).toMatchObject({
      trial_end: lineOnlyEnd
    });

    const notLines = harness({
      invoice: openInvoice({ lines: { data: "not-an-array" } })
    });
    await confirmRetryPayment(confirmInput(), notLines.deps);
    expect(notLines.stripe.subscriptions.create.mock.calls[0][0]).toMatchObject({
      trial_end: PERIOD_END
    });
  });

  it("copies the service period onto a pay() payload that only has the lookback period", async () => {
    const previousStart = Math.floor(Date.parse("2026-09-20T00:00:00.000Z") / 1000);
    const previousEnd = Math.floor(Date.parse("2026-10-20T00:00:00.000Z") / 1000);
    const invoice = openInvoice({
      period_start: previousStart,
      period_end: previousEnd,
      lines: {
        data: [
          {
            type: "subscription",
            period: { start: PERIOD_START, end: PERIOD_END }
          }
        ]
      }
    });
    const h = harness({ invoice, created: { id: "sub_new", status: "trialing" } });
    h.stripe.invoices.pay.mockResolvedValue({
      status: "paid",
      period_start: previousStart,
      period_end: previousEnd
    });
    await confirmRetryPayment(confirmInput(), h.deps);
    expect(h.stripe.subscriptions.create.mock.calls[0][0]).toMatchObject({
      trial_end: PERIOD_END
    });
  });

  it("still writes the restored subscription when claiming the pooled VPS throws", async () => {
    const h = harness({
      inventory: { state: "available", assigned_business_id: null, never_renew: false }
    });
    h.claimVm.mockRejectedValue(new Error("claim down"));
    const result = await confirmRetryPayment(confirmInput(), h.deps);
    expect(h.stripe.subscriptions.create).toHaveBeenCalled();
    expect(h.writeSubscription).toHaveBeenCalledWith(
      "local-sub",
      expect.objectContaining({ status: "active", stripe_subscription_id: "sub_new" })
    );
    expect(result).toMatchObject({
      ok: true,
      outcome: "reinstated",
      vpsRestarted: false,
      vpsWarning: "claim down"
    });

    const stringClaim = harness({
      inventory: { state: "available", assigned_business_id: null, never_renew: false }
    });
    stringClaim.claimVm.mockRejectedValue("claim string");
    const stringResult = await confirmRetryPayment(confirmInput(), stringClaim.deps);
    expect(stringResult).toMatchObject({
      ok: true,
      vpsRestarted: false,
      vpsWarning: "claim string"
    });
    expect(stringClaim.writeSubscription).toHaveBeenCalled();
  });
});

describe("applyInvoicePaidReinstate", () => {
  it("leaves a normal renewal on the existing writer", async () => {
    const h = harness();
    const noop = await applyInvoicePaidReinstate(
      {
        existing: scarRow({ cancel_reason: null, status: "active" }),
        invoice: openInvoice(),
        stripeSubscription: { id: OLD_SUB, status: "active" },
        eventId: "evt_1"
      },
      h.deps
    );
    expect(noop).toEqual({ skipDefaultWrite: false, skipBookkeeping: false });
    expect(h.stripe.subscriptions.create).not.toHaveBeenCalled();

    const unpaid = await applyInvoicePaidReinstate(
      {
        existing: scarRow(),
        invoice: openInvoice({ status: "open" }),
        stripeSubscription: canceledStripeSub(),
        eventId: "evt_open"
      },
      h.deps
    );
    expect(unpaid).toEqual({ skipDefaultWrite: false, skipBookkeeping: false });
  });

  it("does not overwrite a row that already points at a newer subscription", async () => {
    const h = harness();
    const moved = await applyInvoicePaidReinstate(
      {
        existing: scarRow({
          status: "active",
          cancel_reason: "payment_failed",
          stripe_subscription_id: "sub_live_other"
        }),
        invoice: openInvoice({ status: "paid" }),
        stripeSubscription: canceledStripeSub(),
        eventId: "evt_moved"
      },
      h.deps
    );
    expect(moved).toEqual({ skipDefaultWrite: true, skipBookkeeping: false });
    expect(h.stripe.subscriptions.create).not.toHaveBeenCalled();

    const checkout = await applyInvoicePaidReinstate(
      {
        existing: scarRow({
          status: "active",
          cancel_reason: null,
          stripe_subscription_id: null
        }),
        invoice: openInvoice({ status: "paid" }),
        stripeSubscription: { id: "sub_new_checkout", status: "active" },
        eventId: "evt_checkout"
      },
      h.deps
    );
    expect(checkout.skipDefaultWrite).toBe(false);
  });

  it("recreates from invoice.paid for a payment-failed row still in grace", async () => {
    const h = harness({ business: scarBusiness({ owner_email: "owner@scarfairy.example" }) });
    const result = await applyInvoicePaidReinstate(
      {
        existing: scarRow({ vps_stopped_at: null }),
        invoice: openInvoice({ status: "paid" }),
        stripeSubscription: canceledStripeSub(),
        eventId: "evt_paid"
      },
      h.deps
    );
    expect(result).toEqual({ skipDefaultWrite: true, skipBookkeeping: false });
    expect(h.stripe.subscriptions.create).toHaveBeenCalledWith(
      expect.objectContaining({ trial_end: PERIOD_END, customer: CUSTOMER }),
      { idempotencyKey: `reinstate-sub_${BUSINESS_ID}_${INVOICE_ID}` }
    );
    expect(h.writeSubscription).toHaveBeenCalledWith(
      "local-sub",
      expect.objectContaining({
        stripe_subscription_id: "sub_new",
        status: "active",
        cancel_reason: null,
        grace_ends_at: null
      })
    );
    expect(h.sendEmail.mock.calls.some((call) => String(call[3].text).includes("invoice.paid"))).toBe(
      true
    );
  });

  it("does not mark a wiped or refused payment-failed row active", async () => {
    const wiped = harness();
    const wipedResult = await applyInvoicePaidReinstate(
      {
        existing: scarRow({ wiped_at: "2026-10-20T17:00:00.000Z" }),
        invoice: openInvoice({ status: "paid" }),
        stripeSubscription: canceledStripeSub(),
        eventId: "evt_wiped"
      },
      wiped.deps
    );
    expect(wipedResult).toEqual({ skipDefaultWrite: true, skipBookkeeping: true });
    expect(wiped.stripe.subscriptions.create).not.toHaveBeenCalled();

    const refused = harness({ now: new Date("2026-12-01T00:00:00.000Z") });
    const refusedResult = await applyInvoicePaidReinstate(
      {
        existing: scarRow(),
        invoice: openInvoice({ status: "paid" }),
        stripeSubscription: canceledStripeSub(),
        eventId: "evt_grace"
      },
      refused.deps
    );
    expect(refusedResult).toEqual({ skipDefaultWrite: true, skipBookkeeping: true });
    expect(refused.writeSubscription).not.toHaveBeenCalled();
  });

  it("does not call Stripe when the paid invoice has no subscription id", async () => {
    const h = harness();
    const result = await applyInvoicePaidReinstate(
      {
        existing: scarRow(),
        invoice: { id: INVOICE_ID, status: "paid", customer: CUSTOMER },
        stripeSubscription: null,
        eventId: "evt_thin"
      },
      h.deps
    );
    expect(result).toEqual({ skipDefaultWrite: true, skipBookkeeping: true });
    expect(h.stripe.subscriptions.retrieve).not.toHaveBeenCalled();
  });

  it("reinstate still updates the row when the business record is gone", async () => {
    const h = harness({ business: null, row: scarRow({ vps_stopped_at: "2026-10-20T16:26:00.000Z" }) });
    const result = await applyInvoicePaidReinstate(
      {
        existing: scarRow(),
        invoice: null,
        stripeSubscription: canceledStripeSub(),
        eventId: "evt_null"
      },
      h.deps
    );
    expect(result.skipDefaultWrite).toBe(true);
  });
});

describe("payment received emails", () => {
  it("tells the owner the paid period is covered", () => {
    const built = buildPaymentReceivedEmail({
      recipientEmail: "owner@scarfairy.example",
      siteUrl: "https://app.example.com/",
      periodStart: "2026-10-20T00:00:00.000Z",
      periodEnd: "2026-11-20T00:00:00.000Z",
      timeZone: "America/Phoenix"
    });
    expect(built.subject).toBe("Payment received, you're all set");
    expect(built.text).toContain("This payment covers");
    expect(built.text).toContain("Nothing else is due for this period.");
    expect(built.text).not.toContain("\u2014");
    expect(built.html).toContain("/dashboard/billing");

    const noPeriod = buildPaymentReceivedEmail({
      recipientEmail: "owner@scarfairy.example",
      siteUrl: "https://app.example.com",
      periodStart: "2026-10-20T00:00:00.000Z"
    });
    expect(noPeriod.text).not.toContain("This payment covers");
  });

  it("tells ops whether service was restored", () => {
    const restored = buildOpsPaymentReinstatedEmail({
      businessId: BUSINESS_ID,
      businessName: "Scar Fairy",
      ownerName: "Scar Owner",
      ownerEmail: "owner@scarfairy.example",
      tier: "standard",
      invoiceId: INVOICE_ID,
      previousSubscriptionId: OLD_SUB,
      stripeSubscriptionId: "sub_new",
      mode: "recreated",
      source: "admin",
      note: "Hostinger auto-renew stays off because this box is marked never renew.",
      siteUrl: "https://app.example.com"
    });
    expect(restored.subject).toContain("Scar Fairy");
    expect(restored.text).toContain("admin retry");
    expect(restored.text).toContain("never renew");
    expect(restored.html).toContain(`/admin/${BUSINESS_ID}`);

    const refused = buildOpsPaymentReinstatedEmail({
      businessId: BUSINESS_ID,
      businessName: "  ",
      ownerName: "  ",
      ownerEmail: "",
      tier: "standard",
      invoiceId: INVOICE_ID,
      previousSubscriptionId: null,
      stripeSubscriptionId: null,
      mode: "refused",
      source: "webhook",
      note: null,
      siteUrl: "https://app.example.com"
    });
    expect(refused.subject).toContain("(unnamed)");
    expect(refused.subject).toContain("was not restored");
    expect(refused.text).toContain("invoice.paid");
    expect(refused.text).toContain("(none)");
    expect(refused.text).toContain("(unchanged)");

    const cleared = buildOpsPaymentReinstatedEmail({
      businessId: BUSINESS_ID,
      businessName: "Scar Fairy",
      ownerName: null,
      ownerEmail: "owner@scarfairy.example",
      tier: "standard",
      invoiceId: INVOICE_ID,
      previousSubscriptionId: OLD_SUB,
      stripeSubscriptionId: OLD_SUB,
      mode: "cleared",
      source: "webhook",
      note: null,
      siteUrl: "https://app.example.com"
    });
    expect(cleared.text).toContain("Mode: cleared");
    expect(cleared.subject).not.toContain("was not restored");
  });
});
