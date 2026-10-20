import { beforeEach, describe, expect, it, vi } from "vitest";
import { notifyInvoicePaymentFailed } from "@/lib/billing/payment-failed-notify";
import { recordBillingOwnerEmail } from "@/lib/db/email-log";
import type { InvoicePaymentFailureDetails } from "@/lib/billing/payment-failed";
import type { SubscriptionRow } from "@/lib/db/subscriptions";

vi.mock("@/lib/db/email-log", () => ({
  recordBillingOwnerEmail: vi.fn().mockResolvedValue(undefined)
}));

const NOW = new Date("2026-09-17T01:04:48.000Z");
// Compared to the real clock by isCanceledInGrace. A fixed stamp expires
// and the in-grace case stops emailing the owner.
const GRACE = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

function makeSub(overrides: Partial<SubscriptionRow> = {}): SubscriptionRow {
  return {
    id: "sub_row",
    business_id: "6cc2d7ba-a007-49d4-93a4-586967e147f1",
    stripe_customer_id: "cus_Uu3hTLCgROTtbP",
    stripe_subscription_id: "sub_1TuFa5Fv205jOP2fl1ze0t2n",
    tier: "standard",
    status: "active",
    billing_period: "monthly",
    renewal_at: null,
    commitment_months: 1,
    stripe_current_period_start: null,
    stripe_current_period_end: null,
    stripe_subscription_cached_at: null,
    customer_profile_id: "prof-1",
    canceled_at: null,
    cancel_reason: null,
    grace_ends_at: null,
    wiped_at: null,
    vps_stopped_at: null,
    hostinger_billing_subscription_id: "hbs-1",
    cancel_at_period_end: false,
    contract_auto_renew: false,
    billing_paused: false,
    billing_pause_resumes_at: null,
    stripe_refund_id: null,
    refund_amount_cents: null,
    membership_pack_addons: null,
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
    created_at: "2026-07-17T00:00:00.000Z",
    ...overrides
  } as SubscriptionRow;
}

describe("notifyInvoicePaymentFailed", () => {
  const sendOwner = vi.fn();
  const sendOps = vi.fn();
  const getBusinessRow = vi.fn();
  const resolveLocale = vi.fn().mockResolvedValue("en");

  beforeEach(() => {
    vi.clearAllMocks();
    sendOwner.mockResolvedValue(undefined);
    sendOps.mockResolvedValue(true);
    getBusinessRow.mockResolvedValue({
      name: "Scar Fairy",
      owner_name: "Selena Breed",
      owner_email: "selena@example.com",
      timezone: "America/New_York"
    });
    resolveLocale.mockResolvedValue("en");
  });

  const invoice = {
    id: "in_1UGSoIFv205jOP2fQZJohEsm",
    amount_due: 18900,
    currency: "usd",
    charge: {
      payment_method_details: { card: { brand: "amex", last4: "3042" } },
      failure_code: "card_declined",
      outcome: { reason: "do_not_honor" }
    }
  };

  it("emails the owner and ops on an active invoice decline", async () => {
    await notifyInvoicePaymentFailed(
      {
        existing: makeSub(),
        invoice,
        stripeSubscriptionId: "sub_1TuFa5Fv205jOP2fl1ze0t2n",
        willAutoCancel: true
      },
      {
        getBusinessRow,
        sendOwner,
        sendOps,
        resolveLocale,
        resendApiKey: "re_test",
        appUrl: "https://www.example.com"
      }
    );

    expect(sendOwner).toHaveBeenCalledWith(
      "re_test",
      "selena@example.com",
      expect.stringMatching(/declined/i),
      expect.objectContaining({
        text: expect.stringContaining("Amex ending 3042")
      })
    );
    expect(sendOps).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: "6cc2d7ba-a007-49d4-93a4-586967e147f1",
        businessName: "Scar Fairy",
        invoiceId: "in_1UGSoIFv205jOP2fQZJohEsm",
        willAutoCancel: true,
        failureDetail: expect.stringContaining("do_not_honor"),
        declineCode: "do_not_honor",
        failureCode: "card_declined",
        cardLine: expect.stringContaining("3042")
      })
    );
    expect(recordBillingOwnerEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: "6cc2d7ba-a007-49d4-93a4-586967e147f1",
        toEmail: "selena@example.com",
        template: "payment-declined",
        status: "sent",
        providerMessageId: null
      })
    );
  });

  it("still pages ops when RESEND_API_KEY is missing (owner mail skipped)", async () => {
    await notifyInvoicePaymentFailed(
      {
        existing: makeSub(),
        invoice,
        stripeSubscriptionId: "sub_x",
        willAutoCancel: true
      },
      {
        getBusinessRow,
        sendOwner,
        sendOps,
        resolveLocale,
        resendApiKey: undefined,
        appUrl: "https://www.example.com"
      }
    );
    expect(sendOwner).not.toHaveBeenCalled();
    expect(sendOps).toHaveBeenCalled();
    expect(recordBillingOwnerEmail).not.toHaveBeenCalled();
  });

  it("skips owner mail when there is no owner email, still pages ops", async () => {
    getBusinessRow.mockResolvedValue({ name: "Scar Fairy", owner_email: "", owner_name: null });
    await notifyInvoicePaymentFailed(
      {
        existing: makeSub(),
        invoice,
        stripeSubscriptionId: "sub_x",
        willAutoCancel: true
      },
      {
        getBusinessRow,
        sendOwner,
        sendOps,
        resolveLocale,
        resendApiKey: "re_test",
        appUrl: "https://www.example.com"
      }
    );
    expect(sendOwner).not.toHaveBeenCalled();
    expect(recordBillingOwnerEmail).not.toHaveBeenCalled();
    expect(sendOps).toHaveBeenCalledWith(
      expect.objectContaining({ ownerEmail: "(none on file)" })
    );
  });

  it("does not email the owner for a pending row that will not auto-cancel", async () => {
    await notifyInvoicePaymentFailed(
      {
        existing: makeSub({ status: "pending" }),
        invoice,
        stripeSubscriptionId: "sub_x",
        willAutoCancel: false
      },
      {
        getBusinessRow,
        sendOwner,
        sendOps,
        resolveLocale,
        resendApiKey: "re_test",
        appUrl: "https://www.example.com"
      }
    );
    expect(sendOwner).not.toHaveBeenCalled();
    expect(sendOps).toHaveBeenCalledWith(expect.objectContaining({ willAutoCancel: false }));
  });

  it("emails an in-grace owner even when willAutoCancel is false", async () => {
    await notifyInvoicePaymentFailed(
      {
        existing: makeSub({
          status: "canceled",
          cancel_reason: "payment_failed",
          grace_ends_at: GRACE,
          canceled_at: NOW.toISOString(),
          wiped_at: null
        }),
        invoice,
        stripeSubscriptionId: "sub_x",
        willAutoCancel: false
      },
      {
        getBusinessRow,
        sendOwner,
        sendOps,
        resolveLocale,
        resendApiKey: "re_test",
        appUrl: "https://www.example.com"
      }
    );
    expect(sendOwner).toHaveBeenCalled();
    expect(sendOwner.mock.calls[0][3].text).toMatch(/until/i);
  });

  it("omits timezone when the business row has none", async () => {
    getBusinessRow.mockResolvedValue({
      name: "Scar Fairy",
      owner_name: "Selena Breed",
      owner_email: "selena@example.com"
    });
    await notifyInvoicePaymentFailed(
      {
        existing: makeSub(),
        invoice,
        stripeSubscriptionId: "sub_x",
        willAutoCancel: true
      },
      {
        getBusinessRow,
        sendOwner,
        sendOps,
        resolveLocale,
        resendApiKey: "re_test",
        appUrl: "https://www.example.com/"
      }
    );
    expect(sendOwner).toHaveBeenCalled();
  });

  it("logs and continues when owner mail throws", async () => {
    sendOwner.mockRejectedValue(new Error("smtp down"));
    await notifyInvoicePaymentFailed(
      {
        existing: makeSub(),
        invoice,
        stripeSubscriptionId: "sub_x",
        willAutoCancel: true
      },
      {
        getBusinessRow,
        sendOwner,
        sendOps,
        resolveLocale,
        resendApiKey: "re_test",
        appUrl: "https://www.example.com"
      }
    );
    expect(sendOps).toHaveBeenCalled();
    expect(recordBillingOwnerEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "failed",
        template: "payment-declined",
        providerMessageId: null,
        errorMessage: "smtp down"
      })
    );
  });

  it("pages ops with empty names when the business row is missing", async () => {
    getBusinessRow.mockResolvedValue(null);
    await notifyInvoicePaymentFailed(
      {
        existing: makeSub(),
        invoice,
        stripeSubscriptionId: "sub_x",
        willAutoCancel: true
      },
      {
        getBusinessRow,
        sendOwner,
        sendOps,
        resolveLocale,
        resendApiKey: "re_test",
        appUrl: "https://www.example.com"
      }
    );
    expect(sendOwner).not.toHaveBeenCalled();
    expect(sendOps).toHaveBeenCalledWith(
      expect.objectContaining({
        businessName: "",
        ownerEmail: "(none on file)"
      })
    );
  });

  it("stringifies a non-Error owner-mail throw", async () => {
    sendOwner.mockRejectedValue("smtp down");
    await notifyInvoicePaymentFailed(
      {
        existing: makeSub(),
        invoice,
        stripeSubscriptionId: "sub_x",
        willAutoCancel: true
      },
      {
        getBusinessRow,
        sendOwner,
        sendOps,
        resolveLocale,
        resendApiKey: "re_test",
        appUrl: "https://www.example.com"
      }
    );
    expect(sendOps).toHaveBeenCalled();
    expect(recordBillingOwnerEmail).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed", errorMessage: "smtp down" })
    );
  });

  it("puts the computed grace end date in the owner email before the row is updated", async () => {
    getBusinessRow.mockResolvedValue({
      name: "Scar Fairy",
      owner_name: "Selena Breed",
      owner_email: "selena@example.com",
      timezone: "America/Phoenix"
    });
    await notifyInvoicePaymentFailed(
      {
        existing: makeSub({ grace_ends_at: null }),
        invoice,
        stripeSubscriptionId: "sub_x",
        willAutoCancel: true
      },
      {
        getBusinessRow,
        sendOwner,
        sendOps,
        resolveLocale,
        resendApiKey: "re_test",
        appUrl: "https://www.example.com",
        now: NOW
      }
    );
    const text = sendOwner.mock.calls[0][3].text as string;
    expect(text).toContain("October 16, 2026");
    expect(text).not.toMatch(/30 days/);
    expect(text).not.toMatch(/stays active while retries/);
  });

  it("keeps an already-stamped grace end date", async () => {
    getBusinessRow.mockResolvedValue({
      name: "Scar Fairy",
      owner_name: "Selena Breed",
      owner_email: "selena@example.com",
      timezone: "America/Phoenix"
    });
    await notifyInvoicePaymentFailed(
      {
        existing: makeSub({ grace_ends_at: "2026-11-01T00:00:00.000Z" }),
        invoice,
        stripeSubscriptionId: "sub_x",
        willAutoCancel: true
      },
      {
        getBusinessRow,
        sendOwner,
        sendOps,
        resolveLocale,
        resendApiKey: "re_test",
        appUrl: "https://www.example.com",
        now: NOW
      }
    );
    const text = sendOwner.mock.calls[0][3].text as string;
    expect(text).toContain("October 31, 2026");
    expect(text).not.toContain("October 16, 2026");
  });

  it("names the next retry instead of a grace pause when Stripe is still retrying", async () => {
    getBusinessRow.mockResolvedValue({
      name: "Scar Fairy",
      owner_name: "Selena Breed",
      owner_email: "selena@example.com",
      timezone: "America/Phoenix"
    });
    sendOwner.mockResolvedValue("re_msg_1");
    await notifyInvoicePaymentFailed(
      {
        existing: makeSub(),
        invoice: {
          ...invoice,
          attempt_count: 1,
          next_payment_attempt: Date.parse("2026-10-22T16:25:00.000Z") / 1000
        },
        stripeSubscriptionId: "sub_x",
        willAutoCancel: false
      },
      {
        getBusinessRow,
        sendOwner,
        sendOps,
        resolveLocale,
        resendApiKey: "re_test",
        appUrl: "https://www.example.com",
        now: NOW
      }
    );
    const text = sendOwner.mock.calls[0][3].text as string;
    expect(text).toContain("October 22, 2026");
    expect(text).toContain("9:25");
    expect(text).toContain("MST");
    expect(text).not.toMatch(/stays paused/i);
    expect(sendOps).toHaveBeenCalledWith(
      expect.objectContaining({
        nextRetryLabel: expect.stringContaining("October 22, 2026"),
        attemptCount: 1
      })
    );
    expect(recordBillingOwnerEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "sent",
        providerMessageId: "re_msg_1",
        template: "payment-declined",
        toEmail: "selena@example.com"
      })
    );
  });

  it("uses a precomputed snapshot when the webhook invoice is thin", async () => {
    const snapshot: InvoicePaymentFailureDetails = {
      invoiceId: "in_snapshot",
      amountCents: 27900,
      currency: "usd",
      cardBrand: "visa",
      cardLast4: "4242",
      cardExpMonth: 8,
      cardExpYear: 2028,
      declineCode: "insufficient_funds",
      failureCode: "card_declined",
      failureMessage: "Your card has insufficient funds.",
      adviceCode: "try_again_later",
      attemptCount: 1,
      nextPaymentAttemptUnix: null,
      invoiceStatus: "open"
    };
    await notifyInvoicePaymentFailed(
      {
        existing: makeSub(),
        invoice: { id: "in_thin" },
        stripeSubscriptionId: "sub_x",
        willAutoCancel: false,
        snapshot
      },
      {
        getBusinessRow,
        sendOwner,
        sendOps,
        resolveLocale,
        resendApiKey: "re_test",
        appUrl: "https://www.example.com"
      }
    );
    expect(sendOps).toHaveBeenCalledWith(
      expect.objectContaining({
        invoiceId: "in_snapshot",
        declineCode: "insufficient_funds",
        adviceCode: "try_again_later",
        failureMessage: "Your card has insufficient funds.",
        cardLine: "Visa ending 4242 (exp 08/2028)",
        attemptCount: 1
      })
    );
    const text = sendOwner.mock.calls[0][3].text as string;
    expect(text).toContain("insufficient_funds");
    expect(text).toMatch(/Stripe will retry/i);
  });
});
