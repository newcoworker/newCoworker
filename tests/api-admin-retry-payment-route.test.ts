import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const stripeFns = vi.hoisted(() => ({
  invoicesList: vi.fn(),
  invoicesRetrieve: vi.fn(),
  invoicesPay: vi.fn(),
  subscriptionsRetrieve: vi.fn(),
  subscriptionsCreate: vi.fn(),
  subscriptionsCancel: vi.fn(),
  paymentIntentsRetrieve: vi.fn(),
  chargesRetrieve: vi.fn()
}));

vi.mock("@/lib/auth", () => ({ requireAdmin: vi.fn() }));
vi.mock("@/lib/db/businesses", () => ({ getBusiness: vi.fn() }));
vi.mock("@/lib/db/subscriptions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db/subscriptions")>();
  return {
    ...actual,
    getSubscription: vi.fn(),
    updateSubscription: vi.fn()
  };
});
vi.mock("@/lib/stripe/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/stripe/client")>();
  return {
    ...actual,
    getStripe: () => ({
      invoices: {
        list: stripeFns.invoicesList,
        retrieve: stripeFns.invoicesRetrieve,
        pay: stripeFns.invoicesPay
      },
      subscriptions: {
        retrieve: stripeFns.subscriptionsRetrieve,
        create: stripeFns.subscriptionsCreate,
        cancel: stripeFns.subscriptionsCancel
      },
      paymentIntents: { retrieve: stripeFns.paymentIntentsRetrieve },
      charges: { retrieve: stripeFns.chargesRetrieve }
    })
  };
});
vi.mock("@/lib/admin/audit", () => ({ logAdminAction: vi.fn() }));
vi.mock("@/lib/billing/lifecycle-executor", () => ({
  executeLifecyclePlan: vi.fn().mockResolvedValue(undefined)
}));
vi.mock("@/lib/db/vps-inventory", () => ({
  getVpsInventoryByVmId: vi.fn(),
  claimSpecificAvailableVps: vi.fn()
}));
vi.mock("@/lib/email/client", () => ({ sendOwnerEmail: vi.fn() }));
vi.mock("@/lib/db/email-log", () => ({ recordBillingOwnerEmail: vi.fn() }));
vi.mock("@/lib/i18n/owner-locale", () => ({
  resolveOwnerUiLocaleForEmail: vi.fn().mockResolvedValue("en")
}));

import { GET, POST } from "@/app/api/admin/retry-payment/route";
import { requireAdmin } from "@/lib/auth";
import { getBusiness } from "@/lib/db/businesses";
import { getSubscription, updateSubscription } from "@/lib/db/subscriptions";
import { logAdminAction } from "@/lib/admin/audit";
import { executeLifecyclePlan } from "@/lib/billing/lifecycle-executor";
import { getVpsInventoryByVmId } from "@/lib/db/vps-inventory";
import { sendOwnerEmail } from "@/lib/email/client";
import { recordBillingOwnerEmail } from "@/lib/db/email-log";

const BUSINESS_ID = "6cc2d7ba-a007-49d4-93a4-586967e147f1";
const INVOICE_ID = "in_1USeuRFv205jOP2f185Iplds";
const OLD_SUB = "sub_1UHmb8Fv205jOP2fgiVIVR1e";
const CUSTOMER = "cus_scar";
const PERIOD_START = Math.floor(Date.parse("2026-10-20T00:00:00.000Z") / 1000);
const PERIOD_END = Math.floor(Date.parse("2026-11-20T00:00:00.000Z") / 1000);
const ATTEMPT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function scarInvoice(overrides: Record<string, unknown> = {}) {
  return {
    id: INVOICE_ID,
    customer: CUSTOMER,
    status: "open",
    amount_due: 27900,
    currency: "usd",
    billing_reason: "subscription_cycle",
    period_start: PERIOD_START,
    period_end: PERIOD_END,
    hosted_invoice_url: "https://invoice.stripe.com/i/acct_test/test_secret",
    parent: { subscription_details: { subscription: OLD_SUB } },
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

const prevResend = process.env.RESEND_API_KEY;
const prevAppUrl = process.env.NEXT_PUBLIC_APP_URL;

describe("api/admin/retry-payment", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.RESEND_API_KEY = "re_test";
    process.env.NEXT_PUBLIC_APP_URL = "https://app.example.com";
    vi.mocked(requireAdmin).mockResolvedValue({
      userId: "admin-1",
      email: "admin@example.com",
      isAdmin: true
    } as never);
    vi.mocked(getBusiness).mockResolvedValue({
      id: BUSINESS_ID,
      name: "Scar Fairy",
      owner_email: "owner@scarfairy.example",
      owner_name: "Scar Owner",
      tier: "standard",
      status: "offline",
      hostinger_vps_id: "42",
      vps_provider: "hostinger",
      timezone: "America/Phoenix"
    } as never);
    vi.mocked(getSubscription).mockResolvedValue({
      id: "local-sub",
      business_id: BUSINESS_ID,
      stripe_customer_id: CUSTOMER,
      stripe_subscription_id: OLD_SUB,
      tier: "standard",
      status: "canceled",
      billing_period: "monthly",
      commitment_months: null,
      cancel_reason: "payment_failed",
      canceled_at: "2026-10-20T16:26:00.000Z",
      grace_ends_at: new Date(Date.now() + 20 * 24 * 3600 * 1000).toISOString(),
      wiped_at: null,
      vps_stopped_at: "2026-10-20T16:26:00.000Z",
      hostinger_billing_subscription_id: "hbs_scar",
      cancel_at_period_end: false
    } as never);
    vi.mocked(getVpsInventoryByVmId).mockResolvedValue({
      vm_id: 42,
      state: "assigned",
      assigned_business_id: BUSINESS_ID,
      never_renew: false
    } as never);
    vi.mocked(sendOwnerEmail).mockResolvedValue("msg_1");
    vi.mocked(recordBillingOwnerEmail).mockResolvedValue(undefined);
    vi.mocked(updateSubscription).mockResolvedValue(undefined);
    vi.mocked(executeLifecyclePlan).mockResolvedValue(undefined as never);
    stripeFns.invoicesList.mockResolvedValue({ data: [scarInvoice()] });
    stripeFns.invoicesRetrieve.mockResolvedValue(scarInvoice());
    stripeFns.invoicesPay.mockResolvedValue(scarInvoice({ status: "paid" }));
    stripeFns.subscriptionsRetrieve.mockResolvedValue({
      id: OLD_SUB,
      status: "canceled",
      metadata: { promotionId: "promo_1", businessId: BUSINESS_ID },
      items: { data: [{ price: { id: "price_standard_monthly" }, quantity: 1 }] }
    });
    stripeFns.subscriptionsCreate.mockResolvedValue({
      id: "sub_new",
      status: "trialing",
      current_period_start: PERIOD_START,
      current_period_end: PERIOD_END
    });
    stripeFns.subscriptionsCancel.mockResolvedValue({});
    stripeFns.paymentIntentsRetrieve.mockResolvedValue(null);
    stripeFns.chargesRetrieve.mockResolvedValue(null);
  });

  afterEach(() => {
    if (prevResend === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = prevResend;
    if (prevAppUrl === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
    else process.env.NEXT_PUBLIC_APP_URL = prevAppUrl;
  });

  it("previews the open Scar Fairy invoice", async () => {
    const res = await GET(
      new Request(`http://localhost/api/admin/retry-payment?businessId=${BUSINESS_ID}`)
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.preview).toMatchObject({
      invoiceId: INVOICE_ID,
      amountLabel: "$279.00",
      declineCode: "insufficient_funds",
      cardBrand: "visa",
      cardLast4: "4242",
      stripeSubscriptionStatus: "canceled",
      blocker: null
    });
    expect(logAdminAction).not.toHaveBeenCalled();
  });

  it("returns an empty preview when Stripe has no open subscription invoice", async () => {
    stripeFns.invoicesList.mockResolvedValue({ data: [] });
    const res = await GET(
      new Request(`http://localhost/api/admin/retry-payment?businessId=${BUSINESS_ID}`)
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.preview).toBeNull();
    expect(json.data.emptyMessage).toMatch(/No open subscription invoice/);
  });

  it("maps a missing business to 404", async () => {
    vi.mocked(getBusiness).mockResolvedValue(null);
    const res = await GET(
      new Request(`http://localhost/api/admin/retry-payment?businessId=${BUSINESS_ID}`)
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
  });

  it("rejects a non-admin before looking anything up", async () => {
    vi.mocked(requireAdmin).mockRejectedValue(
      Object.assign(new Error("Admin access required"), { status: 403 })
    );
    const res = await GET(
      new Request(`http://localhost/api/admin/retry-payment?businessId=${BUSINESS_ID}`)
    );
    expect(res.status).toBe(403);
    expect(stripeFns.invoicesList).not.toHaveBeenCalled();
  });

  it("rejects a confirm that is not a uuid business", async () => {
    const res = await POST(
      new Request("http://localhost/api/admin/retry-payment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessId: "nope", invoiceId: INVOICE_ID, attemptId: ATTEMPT })
      })
    );
    expect(res.status).toBe(400);
    expect(stripeFns.invoicesPay).not.toHaveBeenCalled();
  });

  it("returns the decline and does not write the subscription", async () => {
    stripeFns.invoicesPay.mockRejectedValue({
      raw: {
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
    const res = await POST(
      new Request("http://localhost/api/admin/retry-payment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          businessId: BUSINESS_ID,
          invoiceId: INVOICE_ID,
          attemptId: ATTEMPT
        })
      })
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.outcome).toBe("declined");
    expect(json.data.decline).toMatchObject({
      declineCode: "insufficient_funds",
      cardLast4: "4242",
      hostedInvoiceUrl: "https://invoice.stripe.com/i/acct_test/test_secret"
    });
    expect(stripeFns.invoicesPay).toHaveBeenCalledTimes(1);
    expect(stripeFns.invoicesPay).toHaveBeenCalledWith(
      INVOICE_ID,
      {},
      { idempotencyKey: `retry-pay_${INVOICE_ID}_${ATTEMPT}` }
    );
    expect(updateSubscription).not.toHaveBeenCalled();
    expect(stripeFns.subscriptionsCreate).not.toHaveBeenCalled();
    expect(logAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "retry_payment_reinstate",
        adminEmail: "admin@example.com",
        detail: expect.objectContaining({ outcome: "declined" })
      })
    );
  });

  it("pays once and reinstates the canceled Scar Fairy subscription", async () => {
    const periodEnd = Math.floor(Date.now() / 1000) + 30 * 24 * 3600;
    stripeFns.invoicesRetrieve.mockResolvedValue(
      scarInvoice({ period_end: periodEnd, period_start: PERIOD_START })
    );
    stripeFns.invoicesPay.mockResolvedValue(
      scarInvoice({ status: "paid", period_end: periodEnd, period_start: PERIOD_START })
    );
    const res = await POST(
      new Request("http://localhost/api/admin/retry-payment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          businessId: BUSINESS_ID,
          invoiceId: INVOICE_ID,
          attemptId: ATTEMPT
        })
      })
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data).toMatchObject({
      outcome: "reinstated",
      mode: "recreated",
      stripeSubscriptionId: "sub_new",
      vpsRestarted: true
    });
    expect(stripeFns.invoicesPay).toHaveBeenCalledTimes(1);
    expect(stripeFns.subscriptionsCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        customer: CUSTOMER,
        trial_end: periodEnd,
        proration_behavior: "none",
        metadata: expect.objectContaining({
          businessId: BUSINESS_ID,
          tier: "standard",
          billingPeriod: "monthly",
          promotionId: "promo_1"
        })
      }),
      { idempotencyKey: `reinstate-sub_${BUSINESS_ID}_${INVOICE_ID}` }
    );
    expect(updateSubscription).toHaveBeenCalledWith(
      "local-sub",
      expect.objectContaining({
        status: "active",
        stripe_subscription_id: "sub_new",
        cancel_reason: null,
        canceled_at: null,
        grace_ends_at: null,
        vps_stopped_at: null
      })
    );
    expect(executeLifecyclePlan).toHaveBeenCalledWith(
      expect.objectContaining({
        hostingerOps: [
          { type: "start_vm", virtualMachineId: 42 },
          { type: "enable_billing_auto_renewal", hostingerBillingSubscriptionId: "hbs_scar" }
        ]
      }),
      { businessId: BUSINESS_ID, vpsHost: null }
    );
    expect(recordBillingOwnerEmail).toHaveBeenCalledWith(
      expect.objectContaining({ template: "payment-received", status: "sent" })
    );
    expect(logAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.objectContaining({ outcome: "reinstated", mode: "recreated" })
      })
    );
  });
});
