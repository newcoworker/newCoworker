import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { STRIPE_API_VERSION } from "@/lib/stripe/api-version";
import {
  getStripe,
  verifyWebhook,
  createAutoReloadSetupSession,
  createCheckoutSession,
  createChatCreditCheckoutSession,
  createOffSessionPackCharge,
  createCustomerPortalSession,
  createEnterpriseDealCheckoutSession,
  createSmsBonusCheckoutSession,
  createVoiceBonusCheckoutSession,
  createWhiteGloveCheckoutSession,
  createPrioritySupportCheckoutSession,
  cancelPrioritySupportSubscription,
  resumePrioritySupportSubscription,
  ensureCommitmentSchedule,
  releaseCommitmentSchedule,
  resolveIntroDiscountCouponId,
  resolvePriceId,
  resolveRenewalPriceId
} from "@/lib/stripe/client";

const mockConstructEvent = vi.fn();
const mockStripeCtor = vi.fn();
const mockSessionCreate = vi.fn();
const mockPortalSessionCreate = vi.fn();
const mockSubscriptionRetrieve = vi.fn();
const mockSubscriptionUpdate = vi.fn();
const mockScheduleCreate = vi.fn();
const mockScheduleRetrieve = vi.fn();
const mockScheduleUpdate = vi.fn();
const mockScheduleRelease = vi.fn();
const mockPaymentIntentCreate = vi.fn();

vi.mock("stripe", () => {
  class MockStripe {
    constructor(...args: unknown[]) {
      mockStripeCtor(...args);
    }
    checkout = {
      sessions: {
        create: mockSessionCreate
      }
    };
    billingPortal = {
      sessions: {
        create: mockPortalSessionCreate
      }
    };
    subscriptions = {
      retrieve: mockSubscriptionRetrieve,
      update: mockSubscriptionUpdate
    };
    subscriptionSchedules = {
      create: mockScheduleCreate,
      retrieve: mockScheduleRetrieve,
      update: mockScheduleUpdate,
      release: mockScheduleRelease
    };
    paymentIntents = {
      create: mockPaymentIntentCreate
    };
    webhooks = {
      constructEvent: mockConstructEvent
    };
  }
  return { default: MockStripe };
});

describe("stripe/client", () => {
  const OLD_ENV = process.env;

  beforeEach(() => {
    process.env = {
      ...OLD_ENV,
      STRIPE_SECRET_KEY: "sk_test_mock",
      STRIPE_PUBLISHABLE_KEY: "pk_test_mock",
      STRIPE_WEBHOOK_SECRET: "whsec_mock",
      STRIPE_STARTER_24MO_PRICE_ID: "price_starter_24mo",
      STRIPE_STARTER_24MO_RENEWAL_PRICE_ID: "price_starter_24mo_renewal",
      STRIPE_STARTER_12MO_PRICE_ID: "price_starter_12mo",
      STRIPE_STARTER_12MO_RENEWAL_PRICE_ID: "price_starter_12mo_renewal",
      STRIPE_STARTER_1MO_PRICE_ID: "price_starter_1mo",
      STRIPE_STARTER_1MO_INTRO_COUPON_ID: "coupon_starter_1mo_intro",
      STRIPE_STANDARD_24MO_PRICE_ID: "price_standard_24mo",
      STRIPE_STANDARD_24MO_RENEWAL_PRICE_ID: "price_standard_24mo_renewal",
      STRIPE_STANDARD_12MO_PRICE_ID: "price_standard_12mo",
      STRIPE_STANDARD_12MO_RENEWAL_PRICE_ID: "price_standard_12mo_renewal",
      STRIPE_STANDARD_1MO_PRICE_ID: "price_standard_1mo",
      STRIPE_STANDARD_1MO_INTRO_COUPON_ID: "coupon_standard_1mo_intro"
    };
    mockConstructEvent.mockReturnValue({ id: "evt_mock", type: "checkout.session.completed" });
    mockSessionCreate.mockResolvedValue({ id: "cs_mock_session", url: "https://checkout.stripe.com/mock" });
    mockPortalSessionCreate.mockResolvedValue({ url: "https://billing.stripe.com/session/mock" });
    mockSubscriptionRetrieve.mockResolvedValue({
      schedule: null,
      items: {
        data: [
          {
            price: { id: "price_starter_24mo" },
            quantity: 1
          }
        ]
      }
    });
    mockScheduleCreate.mockResolvedValue({
      id: "sub_sched_123",
      current_phase: {
        start_date: 1700000000,
        end_date: 1702592000
      },
      phases: []
    });
    mockScheduleRetrieve.mockResolvedValue({
      id: "sub_sched_existing",
      current_phase: {
        start_date: 1700000000,
        end_date: 1702592000
      },
      phases: []
    });
    mockScheduleUpdate.mockResolvedValue({ id: "sub_sched_123" });
  });

  afterEach(() => {
    process.env = OLD_ENV;
    vi.clearAllMocks();
  });

  it("getStripe returns a Stripe instance pinned to the endive API version", () => {
    const stripe = getStripe();
    expect(stripe).toBeDefined();
    expect(STRIPE_API_VERSION).toBe("2026-11-18.endive");
    expect(mockStripeCtor).toHaveBeenCalledWith("sk_test_mock", {
      apiVersion: "2026-11-18.endive"
    });
  });

  it("getStripe throws when no key configured", () => {
    delete process.env.STRIPE_SECRET_KEY;
    expect(() => getStripe()).toThrow("STRIPE_SECRET_KEY is not configured");
  });

  it("getStripe accepts explicit secretKey", () => {
    const stripe = getStripe("sk_test_explicit");
    expect(stripe).toBeDefined();
  });

  it("createCustomerPortalSession returns portal url", async () => {
    const result = await createCustomerPortalSession({
      customerId: "cus_123",
      returnUrl: "https://example.com/dashboard/settings"
    });
    expect(result.url).toContain("billing.stripe.com");
    expect(mockPortalSessionCreate).toHaveBeenCalledWith({
      customer: "cus_123",
      return_url: "https://example.com/dashboard/settings"
    });
  });

  it("verifyWebhook returns event on valid signature", () => {
    const event = verifyWebhook("payload", "signature");
    expect(event.type).toBe("checkout.session.completed");
    // Omit tolerance. stripe-node 23 treats an explicit 0 as "skip the
    // timestamp check"; the omitted argument keeps DEFAULT_TOLERANCE.
    expect(mockConstructEvent).toHaveBeenCalledWith("payload", "signature", "whsec_mock");
    expect(mockConstructEvent.mock.calls[0]).toHaveLength(3);
  });

  it("verifyWebhook throws when STRIPE_WEBHOOK_SECRET missing", () => {
    delete process.env.STRIPE_WEBHOOK_SECRET;
    expect(() => verifyWebhook("payload", "signature")).toThrow(
      "STRIPE_WEBHOOK_SECRET is not configured"
    );
  });

  it("createCheckoutSession returns id and url", async () => {
    const result = await createCheckoutSession({
      priceId: "price_mock_starter",
      successUrl: "https://example.com/success",
      cancelUrl: "https://example.com/cancel",
      customerEmail: "test@test.com",
      metadata: { businessId: "uuid-123" },
      discountCouponId: "coupon_intro"
    });
    expect(result.id).toBe("cs_mock_session");
    expect(result.url).toContain("stripe.com");
    expect(mockSessionCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        billing_address_collection: "auto",
        discounts: [{ coupon: "coupon_intro" }]
      })
    );
  });

  it("createCheckoutSession lets an admin promotion win over the intro coupon", async () => {
    // Stripe allows exactly one discount per session, and the Step 3 order
    // summary applies the same precedence.
    await createCheckoutSession({
      priceId: "price_mock_standard",
      successUrl: "https://example.com/success",
      cancelUrl: "https://example.com/cancel",
      discountCouponId: "coupon_intro",
      discountPromotionCodeId: "promo_summer20"
    });
    expect(mockSessionCreate).toHaveBeenCalledWith(
      expect.objectContaining({ discounts: [{ promotion_code: "promo_summer20" }] })
    );
  });

  it("createCheckoutSession works without optional fields", async () => {
    const result = await createCheckoutSession({
      priceId: "price_mock",
      successUrl: "https://example.com/ok",
      cancelUrl: "https://example.com/cancel"
    });
    expect(result.id).toBeDefined();
    expect(mockSessionCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        line_items: [{ price: "price_mock", quantity: 1 }]
      })
    );
  });

  it("createCheckoutSession attaches an existing customer and omits customer_email", async () => {
    await createCheckoutSession({
      priceId: "price_mock_standard",
      successUrl: "https://example.com/success",
      cancelUrl: "https://example.com/cancel",
      customer: "cus_Uu3hTLCgROTtbP",
      customerEmail: "selena@example.com"
    });
    const params = mockSessionCreate.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(params.customer).toBe("cus_Uu3hTLCgROTtbP");
    expect(params).not.toHaveProperty("customer_email");
  });

  it("createCheckoutSession adds recurring pack add-on lines with quantity", async () => {
    await createCheckoutSession({
      priceId: "price_mock_starter",
      successUrl: "https://example.com/ok",
      cancelUrl: "https://example.com/cancel",
      packAddonLines: [
        {
          name: "Voice top-up: 30 minutes",
          unitAmountCents: 900 * 12,
          quantity: 3,
          billingPeriod: "annual"
        },
        {
          name: "skip me",
          unitAmountCents: 0,
          quantity: 1,
          billingPeriod: "monthly"
        }
      ]
    });
    expect(mockSessionCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        line_items: [
          { price: "price_mock_starter", quantity: 1 },
          {
            price_data: {
              currency: "usd",
              product_data: { name: "Voice top-up: 30 minutes" },
              unit_amount: 900 * 12,
              recurring: { interval: "month", interval_count: 12 }
            },
            quantity: 3
          }
        ]
      })
    );
  });

  it("createCheckoutSession adds a one-time carrier fee line item when oneTimeCarrierFeeCents is set", async () => {
    await createCheckoutSession({
      priceId: "price_mock_starter",
      successUrl: "https://example.com/ok",
      cancelUrl: "https://example.com/cancel",
      oneTimeCarrierFeeCents: 1950
    });
    expect(mockSessionCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        line_items: [
          { price: "price_mock_starter", quantity: 1 },
          {
            price_data: {
              currency: "usd",
              product_data: { name: "Carrier registration (10DLC)" },
              unit_amount: 1950
            },
            quantity: 1
          }
        ]
      })
    );
  });

  it("createCheckoutSession adds a recurring Canada-fee line at the plan's cadence", async () => {
    // Monthly plan: $4.99 every month.
    await createCheckoutSession({
      priceId: "price_mock_starter",
      successUrl: "https://example.com/ok",
      cancelUrl: "https://example.com/cancel",
      canadaFee: { monthlyCents: 499, billingPeriod: "monthly" }
    });
    expect(mockSessionCreate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        line_items: [
          { price: "price_mock_starter", quantity: 1 },
          {
            price_data: {
              currency: "usd",
              product_data: { name: "Canadian messaging surcharge" },
              unit_amount: 499,
              recurring: { interval: "month", interval_count: 1 }
            },
            quantity: 1
          }
        ]
      })
    );

    // Biennial plan: ×24 upfront on the same 24-month interval as the plan
    // (Stripe requires all subscription items to share the interval).
    await createCheckoutSession({
      priceId: "price_mock_starter",
      successUrl: "https://example.com/ok",
      cancelUrl: "https://example.com/cancel",
      oneTimeCarrierFeeCents: 1950,
      canadaFee: { monthlyCents: 499, billingPeriod: "biennial" }
    });
    expect(mockSessionCreate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        line_items: [
          { price: "price_mock_starter", quantity: 1 },
          expect.objectContaining({
            price_data: expect.objectContaining({ unit_amount: 1950 })
          }),
          {
            price_data: {
              currency: "usd",
              product_data: { name: "Canadian messaging surcharge" },
              unit_amount: 499 * 24,
              recurring: { interval: "month", interval_count: 24 }
            },
            quantity: 1
          }
        ]
      })
    );
  });

  it("createCheckoutSession adds a recurring Mexico-fee line at the plan's cadence", async () => {
    // Monthly plan: $9.99 every month.
    await createCheckoutSession({
      priceId: "price_mock_starter",
      successUrl: "https://example.com/ok",
      cancelUrl: "https://example.com/cancel",
      mexicoFee: { monthlyCents: 999, billingPeriod: "monthly" }
    });
    expect(mockSessionCreate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        line_items: [
          { price: "price_mock_starter", quantity: 1 },
          {
            price_data: {
              currency: "usd",
              product_data: { name: "Mexican messaging surcharge" },
              unit_amount: 999,
              recurring: { interval: "month", interval_count: 1 }
            },
            quantity: 1
          }
        ]
      })
    );

    // Biennial plan: ×24 upfront on the plan's 24-month interval, and NO
    // carrier fee line: Mexican signups pass 0 (the checkout route skips
    // the US 10DLC pass-through for them).
    await createCheckoutSession({
      priceId: "price_mock_starter",
      successUrl: "https://example.com/ok",
      cancelUrl: "https://example.com/cancel",
      oneTimeCarrierFeeCents: 0,
      mexicoFee: { monthlyCents: 999, billingPeriod: "biennial" }
    });
    expect(mockSessionCreate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        line_items: [
          { price: "price_mock_starter", quantity: 1 },
          {
            price_data: {
              currency: "usd",
              product_data: { name: "Mexican messaging surcharge" },
              unit_amount: 999 * 24,
              recurring: { interval: "month", interval_count: 24 }
            },
            quantity: 1
          }
        ]
      })
    );
  });

  it("createCheckoutSession omits the Mexico fee when monthlyCents is zero", async () => {
    await createCheckoutSession({
      priceId: "price_mock_starter",
      successUrl: "https://example.com/ok",
      cancelUrl: "https://example.com/cancel",
      mexicoFee: { monthlyCents: 0, billingPeriod: "monthly" }
    });
    expect(mockSessionCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        line_items: [{ price: "price_mock_starter", quantity: 1 }]
      })
    );
  });

  it("createCheckoutSession omits the Canada fee when monthlyCents is zero", async () => {
    await createCheckoutSession({
      priceId: "price_mock_starter",
      successUrl: "https://example.com/ok",
      cancelUrl: "https://example.com/cancel",
      canadaFee: { monthlyCents: 0, billingPeriod: "monthly" }
    });
    expect(mockSessionCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        line_items: [{ price: "price_mock_starter", quantity: 1 }]
      })
    );
  });

  it("createCheckoutSession omits the carrier fee line item when oneTimeCarrierFeeCents is zero", async () => {
    await createCheckoutSession({
      priceId: "price_mock_starter",
      successUrl: "https://example.com/ok",
      cancelUrl: "https://example.com/cancel",
      oneTimeCarrierFeeCents: 0
    });
    expect(mockSessionCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        line_items: [{ price: "price_mock_starter", quantity: 1 }]
      })
    );
  });

  it("resolvePriceId defaults to biennial when no period given", () => {
    expect(resolvePriceId("starter")).toBe("price_starter_24mo");
  });

  it("resolvePriceId returns starter biennial price", () => {
    expect(resolvePriceId("starter", "biennial")).toBe("price_starter_24mo");
  });

  it("resolvePriceId returns starter annual price", () => {
    expect(resolvePriceId("starter", "annual")).toBe("price_starter_12mo");
  });

  it("resolvePriceId returns starter monthly price", () => {
    expect(resolvePriceId("starter", "monthly")).toBe("price_starter_1mo");
  });

  it("resolvePriceId returns standard biennial price", () => {
    expect(resolvePriceId("standard", "biennial")).toBe("price_standard_24mo");
  });

  it("resolvePriceId returns standard annual price", () => {
    expect(resolvePriceId("standard", "annual")).toBe("price_standard_12mo");
  });

  it("resolvePriceId returns standard monthly price", () => {
    expect(resolvePriceId("standard", "monthly")).toBe("price_standard_1mo");
  });

  it("resolveIntroDiscountCouponId returns monthly starter coupon", () => {
    expect(resolveIntroDiscountCouponId("starter", "monthly")).toBe("coupon_starter_1mo_intro");
  });

  it("resolveIntroDiscountCouponId returns undefined for non-monthly periods", () => {
    expect(resolveIntroDiscountCouponId("starter", "annual")).toBeUndefined();
  });

  it("resolveRenewalPriceId returns starter biennial renewal price", () => {
    expect(resolveRenewalPriceId("starter", "biennial")).toBe("price_starter_24mo_renewal");
  });

  it("resolveIntroDiscountCouponId throws when monthly coupon env var missing", () => {
    delete process.env.STRIPE_STARTER_1MO_INTRO_COUPON_ID;
    expect(() => resolveIntroDiscountCouponId("starter", "monthly")).toThrow("not configured");
  });

  it("resolvePriceId throws when env var missing", () => {
    delete process.env.STRIPE_STARTER_24MO_PRICE_ID;
    expect(() => resolvePriceId("starter", "biennial")).toThrow("not configured");
  });

  it("verifyWebhook wraps Error instance in message", () => {
    mockConstructEvent.mockImplementationOnce(() => {
      throw new Error("bad signature");
    });
    expect(() => verifyWebhook("payload", "sig")).toThrow("Webhook signature verification failed: bad signature");
  });

  it("verifyWebhook wraps non-Error thrown value in message", () => {
    mockConstructEvent.mockImplementationOnce(() => {
      throw "non-error string";
    });
    expect(() => verifyWebhook("payload", "sig")).toThrow("Webhook signature verification failed: non-error string");
  });

  it("createCheckoutSession throws when session url is null", async () => {
    mockSessionCreate.mockResolvedValueOnce({ id: "cs_null", url: null });
    await expect(createCheckoutSession({
      priceId: "price_mock_starter",
      successUrl: "https://example.com/ok",
      cancelUrl: "https://example.com/cancel"
    })).rejects.toThrow("Stripe checkout session URL is null");
  });

  it("ensureCommitmentSchedule creates and updates a schedule for annual commitments", async () => {
    const scheduleId = await ensureCommitmentSchedule({
      subscriptionId: "sub_123",
      tier: "starter",
      billingPeriod: "annual"
    });

    expect(scheduleId).toBe("sub_sched_123");
    expect(mockScheduleCreate).toHaveBeenCalledWith({ from_subscription: "sub_123" });
    expect(mockScheduleUpdate).toHaveBeenCalledWith(
      "sub_sched_123",
      expect.objectContaining({
        end_behavior: "release",
        proration_behavior: "none",
        phases: [
          expect.objectContaining({
            start_date: 1700000000,
            end_date: 1702592000,
            items: [{ price: "price_starter_24mo", quantity: 1 }]
          }),
          expect.objectContaining({
            start_date: 1702592000,
            items: [{ price: "price_starter_12mo_renewal", quantity: 1 }]
          })
        ]
      })
    );
  });

  it("ensureCommitmentSchedule skips monthly plans", async () => {
    const result = await ensureCommitmentSchedule({
      subscriptionId: "sub_123",
      tier: "starter",
      billingPeriod: "monthly"
    });

    expect(result).toBeNull();
    expect(mockScheduleCreate).not.toHaveBeenCalled();
  });

  it("ensureCommitmentSchedule returns existing schedule when renewal phase already matches", async () => {
    mockSubscriptionRetrieve.mockResolvedValueOnce({
      schedule: "sub_sched_existing",
      items: {
        data: [
          {
            price: { id: "price_standard_24mo" },
            quantity: 1
          }
        ]
      }
    });
    mockScheduleRetrieve.mockResolvedValueOnce({
      id: "sub_sched_existing",
      current_phase: {
        start_date: 1700000000,
        end_date: 1702592000
      },
      phases: [
        {},
        {
          items: [{ price: { id: "price_standard_24mo_renewal" } }]
        }
      ]
    });

    const result = await ensureCommitmentSchedule({
      subscriptionId: "sub_123",
      tier: "standard",
      billingPeriod: "biennial"
    });

    expect(result).toBe("sub_sched_existing");
    expect(mockScheduleUpdate).not.toHaveBeenCalled();
  });

  it("ensureCommitmentSchedule rewrites an existing schedule that has no future phase at all", async () => {
    mockSubscriptionRetrieve.mockResolvedValueOnce({
      schedule: "sub_sched_existing",
      items: { data: [{ price: { id: "price_standard_24mo" }, quantity: 1 }] }
    });
    // Default mockScheduleRetrieve has phases: [], no future phase to match.
    const result = await ensureCommitmentSchedule({
      subscriptionId: "sub_nophase",
      tier: "standard",
      billingPeriod: "biennial"
    });
    expect(result).toBe("sub_sched_existing");
    expect(mockScheduleUpdate).toHaveBeenCalled();
  });

  it("ensureCommitmentSchedule repairs an existing schedule whose renewal phase is missing add-on items", async () => {
    // Renewal plan price already matches, but the sub now carries a second
    // item (the Canada fee) the schedule predates, must rewrite, not
    // early-return, or the fee drops at rollover.
    mockSubscriptionRetrieve.mockResolvedValueOnce({
      schedule: "sub_sched_existing",
      items: {
        data: [
          { price: { id: "price_standard_24mo" }, quantity: 1 },
          {
            price: {
              id: "price_ca_fee_24mo",
              currency: "usd",
              unit_amount: 499 * 24,
              product: "prod_ca_fee",
              recurring: { interval: "month", interval_count: 24 }
            },
            quantity: 1
          }
        ]
      }
    });
    mockScheduleRetrieve.mockResolvedValueOnce({
      id: "sub_sched_existing",
      current_phase: { start_date: 1700000000, end_date: 1702592000 },
      phases: [{}, { items: [{ price: { id: "price_standard_24mo_renewal" } }] }]
    });

    const result = await ensureCommitmentSchedule({
      subscriptionId: "sub_repair",
      tier: "standard",
      billingPeriod: "biennial"
    });

    expect(result).toBe("sub_sched_existing");
    expect(mockScheduleUpdate).toHaveBeenCalled();
    const update = mockScheduleUpdate.mock.calls.at(-1)?.[1];
    expect(update.phases[0].items).toHaveLength(2);
    expect(update.phases[1].items).toHaveLength(2);
  });

  it("ensureCommitmentSchedule updates an existing schedule when future price is a different string id", async () => {
    mockSubscriptionRetrieve.mockResolvedValueOnce({
      schedule: "sub_sched_existing",
      items: {
        data: [
          {
            price: { id: "price_standard_24mo" },
            quantity: undefined
          }
        ]
      }
    });
    mockScheduleRetrieve.mockResolvedValueOnce({
      id: "sub_sched_existing",
      current_phase: {
        start_date: 1700000000,
        end_date: 1702592000
      },
      phases: [
        {},
        {
          items: [{ price: "price_other_renewal" }]
        }
      ]
    });

    const result = await ensureCommitmentSchedule({
      subscriptionId: "sub_123",
      tier: "standard",
      billingPeriod: "biennial"
    });

    expect(result).toBe("sub_sched_existing");
    expect(mockScheduleUpdate).toHaveBeenCalledWith(
      "sub_sched_existing",
      expect.objectContaining({
        phases: [
          expect.objectContaining({
            items: [{ price: "price_standard_24mo", quantity: 1 }]
          }),
          expect.objectContaining({
            items: [{ price: "price_standard_24mo_renewal", quantity: 1 }]
          })
        ]
      })
    );
  });

  it("ensureCommitmentSchedule carries add-on items through both phases (term add-on converted to monthly for the renewal)", async () => {
    // A biennial sub with the Canada fee as a second item: 24-month-cadence
    // price at $119.76. Phase 1 must keep it by price id; phase 2 (monthly
    // renewal) must convert it to a $4.99 monthly price on the same product.
    //
    // This assertion guards BILLING, not an API constraint. Stripe would
    // accept the unconverted month/24 add-on next to the month/1 renewal plan
    // (phases follow multiple-of-shortest, same as subscriptions). What breaks
    // without the conversion is the customer's bill: on month-to-month they
    // would prepay 24 months of surcharge and lose most of it if they cancel
    // early. If this test ever fails, fix the code, not the test.
    mockSubscriptionRetrieve.mockResolvedValueOnce({
      schedule: null,
      items: {
        data: [
          { price: { id: "price_standard_24mo" }, quantity: 1 },
          {
            price: {
              id: "price_ca_fee_24mo",
              currency: "usd",
              unit_amount: 499 * 24,
              product: "prod_ca_fee",
              recurring: { interval: "month", interval_count: 24 }
            },
            quantity: 1
          }
        ]
      }
    });

    await ensureCommitmentSchedule({
      subscriptionId: "sub_ca",
      tier: "standard",
      billingPeriod: "biennial"
    });

    expect(mockScheduleUpdate).toHaveBeenCalledWith(
      "sub_sched_123",
      expect.objectContaining({
        phases: [
          expect.objectContaining({
            items: [
              { price: "price_standard_24mo", quantity: 1 },
              { price: "price_ca_fee_24mo", quantity: 1 }
            ]
          }),
          expect.objectContaining({
            items: [
              { price: "price_standard_24mo_renewal", quantity: 1 },
              {
                price_data: {
                  currency: "usd",
                  product: "prod_ca_fee",
                  unit_amount: 499,
                  recurring: { interval: "month", interval_count: 1 }
                },
                quantity: 1
              }
            ]
          })
        ]
      })
    );
  });

  it("ensureCommitmentSchedule keeps a monthly-cadence add-on by price id in the renewal phase", async () => {
    mockSubscriptionRetrieve.mockResolvedValueOnce({
      schedule: null,
      items: {
        data: [
          { price: { id: "price_standard_12mo" }, quantity: 1 },
          {
            price: {
              id: "price_addon_monthly",
              currency: "usd",
              unit_amount: 499,
              product: { id: "prod_addon" },
              recurring: { interval: "month", interval_count: 1 }
            },
            quantity: 1
          }
        ]
      }
    });

    await ensureCommitmentSchedule({
      subscriptionId: "sub_mo_addon",
      tier: "standard",
      billingPeriod: "annual"
    });

    const update = mockScheduleUpdate.mock.calls.at(-1)?.[1];
    expect(update.phases[1].items).toEqual([
      { price: "price_standard_12mo_renewal", quantity: 1 },
      { price: "price_addon_monthly", quantity: 1 }
    ]);
  });

  it("ensureCommitmentSchedule converts a yearly-cadence add-on using 12×interval months", async () => {
    mockSubscriptionRetrieve.mockResolvedValueOnce({
      schedule: null,
      items: {
        data: [
          { price: { id: "price_standard_12mo" }, quantity: 1 },
          {
            price: {
              id: "price_addon_yearly",
              currency: "usd",
              unit_amount: 1200,
              product: { id: "prod_addon_yr" },
              recurring: { interval: "year", interval_count: 1 }
            },
            quantity: undefined
          }
        ]
      }
    });

    await ensureCommitmentSchedule({
      subscriptionId: "sub_yr_addon",
      tier: "standard",
      billingPeriod: "annual"
    });

    const update = mockScheduleUpdate.mock.calls.at(-1)?.[1];
    expect(update.phases[1].items[1]).toEqual({
      price_data: {
        currency: "usd",
        product: "prod_addon_yr",
        unit_amount: 100,
        recurring: { interval: "month", interval_count: 1 }
      },
      quantity: 1
    });
  });

  it("ensureCommitmentSchedule tolerates add-on prices missing interval_count / unit_amount", async () => {
    mockSubscriptionRetrieve.mockResolvedValueOnce({
      schedule: null,
      items: {
        data: [
          { price: { id: "price_standard_12mo" }, quantity: 1 },
          {
            // Yearly with no interval_count and no unit_amount (defensive:
            // Stripe types allow both to be absent/null).
            price: {
              id: "price_addon_odd",
              currency: "usd",
              unit_amount: null,
              product: "prod_odd",
              recurring: { interval: "year" }
            },
            quantity: 1
          },
          {
            // Monthly with no interval_count, treated as interval_count 1
            // and kept by price id.
            price: {
              id: "price_addon_month_nocount",
              currency: "usd",
              unit_amount: 499,
              product: "prod_mo",
              recurring: { interval: "month" }
            },
            quantity: 1
          }
        ]
      }
    });

    await ensureCommitmentSchedule({
      subscriptionId: "sub_odd_addon",
      tier: "standard",
      billingPeriod: "annual"
    });

    const update = mockScheduleUpdate.mock.calls.at(-1)?.[1];
    expect(update.phases[1].items[1]).toEqual({
      price_data: {
        currency: "usd",
        product: "prod_odd",
        unit_amount: 0,
        recurring: { interval: "month", interval_count: 1 }
      },
      quantity: 1
    });
    expect(update.phases[1].items[2]).toEqual({ price: "price_addon_month_nocount", quantity: 1 });
  });

  it("ensureCommitmentSchedule throws when the subscription has no items", async () => {
    mockSubscriptionRetrieve.mockResolvedValueOnce({
      schedule: null,
      items: { data: [] }
    });

    await expect(ensureCommitmentSchedule({
      subscriptionId: "sub_123",
      tier: "starter",
      billingPeriod: "annual"
    })).rejects.toThrow("Subscription sub_123 has no items to schedule");
  });

  it("ensureCommitmentSchedule throws when the schedule has no current phase", async () => {
    mockScheduleCreate.mockResolvedValueOnce({
      id: "sub_sched_456",
      current_phase: null,
      phases: []
    });

    await expect(ensureCommitmentSchedule({
      subscriptionId: "sub_123",
      tier: "starter",
      billingPeriod: "annual"
    })).rejects.toThrow("Subscription schedule sub_sched_456 has no current phase");
  });

  it("resolveRenewalPriceId throws when renewal env var is missing", () => {
    delete process.env.STRIPE_STARTER_12MO_RENEWAL_PRICE_ID;
    expect(() => resolveRenewalPriceId("starter", "annual")).toThrow("not configured");
  });

  describe("releaseCommitmentSchedule", () => {
    it("releases the schedule attached to the subscription (string id)", async () => {
      mockSubscriptionRetrieve.mockResolvedValueOnce({
        schedule: "sub_sched_live",
        items: { data: [] }
      });
      mockScheduleRelease.mockResolvedValueOnce({ id: "sub_sched_live" });

      await expect(releaseCommitmentSchedule("sub_123")).resolves.toBe("sub_sched_live");
      expect(mockScheduleRelease).toHaveBeenCalledWith("sub_sched_live");
    });

    it("releases the schedule when Stripe expands it to an object", async () => {
      mockSubscriptionRetrieve.mockResolvedValueOnce({
        schedule: { id: "sub_sched_obj" },
        items: { data: [] }
      });
      mockScheduleRelease.mockResolvedValueOnce({ id: "sub_sched_obj" });

      await expect(releaseCommitmentSchedule("sub_123")).resolves.toBe("sub_sched_obj");
      expect(mockScheduleRelease).toHaveBeenCalledWith("sub_sched_obj");
    });

    it("is a no-op when the subscription has no schedule (idempotent)", async () => {
      mockSubscriptionRetrieve.mockResolvedValueOnce({
        schedule: null,
        items: { data: [] }
      });

      await expect(releaseCommitmentSchedule("sub_123")).resolves.toBeNull();
      expect(mockScheduleRelease).not.toHaveBeenCalled();
    });
  });

  describe("createVoiceBonusCheckoutSession", () => {
    it("creates a payment-mode Checkout Session with voice_bonus metadata", async () => {
      const result = await createVoiceBonusCheckoutSession({
        priceId: "price_bonus_30",
        businessId: "biz-1",
        voiceSeconds: 1800,
        successUrl: "https://example.com/ok",
        cancelUrl: "https://example.com/cancel",
        customerEmail: "owner@example.com",
        userId: "user-1"
      });

      expect(result.id).toBe("cs_mock_session");
      expect(result.url).toContain("stripe.com");
      const call = mockSessionCreate.mock.calls[0]?.[0];
      expect(call).toMatchObject({
        mode: "payment",
        line_items: [{ price: "price_bonus_30", quantity: 1 }],
        success_url: "https://example.com/ok",
        cancel_url: "https://example.com/cancel",
        customer_email: "owner@example.com",
        customer_creation: "always",
        metadata: {
          checkoutKind: "voice_bonus_seconds",
          businessId: "biz-1",
          voiceSeconds: "1800",
          userId: "user-1"
        },
        payment_intent_data: {
          metadata: {
            checkoutKind: "voice_bonus_seconds",
            businessId: "biz-1",
            voiceSeconds: "1800",
            userId: "user-1"
          }
        }
      });
      expect(call.customer).toBeUndefined();
    });

    it("pins the Stripe customer id and omits customer_email when provided", async () => {
      await createVoiceBonusCheckoutSession({
        priceId: "price_bonus_120",
        businessId: "biz-2",
        voiceSeconds: 7200,
        successUrl: "https://example.com/ok",
        cancelUrl: "https://example.com/cancel",
        customerEmail: "owner@example.com",
        customerId: "cus_abc",
        userId: "user-2"
      });

      const call = mockSessionCreate.mock.calls[0]?.[0];
      expect(call.customer).toBe("cus_abc");
      expect(call.customer_email).toBeUndefined();
      expect(call.customer_creation).toBeUndefined();
    });

    it("rejects non-positive voiceSeconds", async () => {
      await expect(
        createVoiceBonusCheckoutSession({
          priceId: "price_bonus_30",
          businessId: "biz-1",
          voiceSeconds: 0,
          successUrl: "https://example.com/ok",
          cancelUrl: "https://example.com/cancel",
          userId: "user-1"
        })
      ).rejects.toThrow("voiceSeconds must be a positive integer");

      await expect(
        createVoiceBonusCheckoutSession({
          priceId: "price_bonus_30",
          businessId: "biz-1",
          voiceSeconds: 1.5,
          successUrl: "https://example.com/ok",
          cancelUrl: "https://example.com/cancel",
          userId: "user-1"
        })
      ).rejects.toThrow("voiceSeconds must be a positive integer");
    });

    it("throws when Stripe returns a null session URL", async () => {
      mockSessionCreate.mockResolvedValueOnce({ id: "cs_null", url: null });
      await expect(
        createVoiceBonusCheckoutSession({
          priceId: "price_bonus_30",
          businessId: "biz-1",
          voiceSeconds: 1800,
          successUrl: "https://example.com/ok",
          cancelUrl: "https://example.com/cancel",
          userId: "user-1"
        })
      ).rejects.toThrow("Stripe checkout session URL is null");
    });
  });

  describe("createSmsBonusCheckoutSession", () => {
    it("creates a payment-mode session with sms_bonus_texts metadata mirrored to the payment intent", async () => {
      const result = await createSmsBonusCheckoutSession({
        priceId: "price_sms_500",
        businessId: "biz-1",
        smsTexts: 500,
        successUrl: "https://example.com/ok",
        cancelUrl: "https://example.com/cancel",
        customerEmail: "owner@example.com",
        userId: "user-1"
      });

      expect(result.id).toBe("cs_mock_session");
      const call = mockSessionCreate.mock.calls[0]?.[0];
      expect(call).toMatchObject({
        mode: "payment",
        line_items: [{ price: "price_sms_500", quantity: 1 }],
        customer_email: "owner@example.com",
        customer_creation: "always",
        metadata: {
          checkoutKind: "sms_bonus_texts",
          businessId: "biz-1",
          smsTexts: "500",
          userId: "user-1"
        },
        payment_intent_data: {
          metadata: expect.objectContaining({ checkoutKind: "sms_bonus_texts", smsTexts: "500" })
        }
      });
      expect(call.customer).toBeUndefined();
    });

    it("pins the customer id and omits customer_email when provided", async () => {
      await createSmsBonusCheckoutSession({
        priceId: "price_sms_2000",
        businessId: "biz-2",
        smsTexts: 2000,
        successUrl: "https://example.com/ok",
        cancelUrl: "https://example.com/cancel",
        customerEmail: "owner@example.com",
        customerId: "cus_abc",
        userId: "user-2"
      });

      const call = mockSessionCreate.mock.calls[0]?.[0];
      expect(call.customer).toBe("cus_abc");
      expect(call.customer_email).toBeUndefined();
      expect(call.customer_creation).toBeUndefined();
    });

    it("rejects non-positive or non-integer smsTexts", async () => {
      for (const smsTexts of [0, -5, 1.5]) {
        await expect(
          createSmsBonusCheckoutSession({
            priceId: "price_sms_500",
            businessId: "biz-1",
            smsTexts,
            successUrl: "https://example.com/ok",
            cancelUrl: "https://example.com/cancel",
            userId: "user-1"
          })
        ).rejects.toThrow("smsTexts must be a positive integer");
      }
      expect(mockSessionCreate).not.toHaveBeenCalled();
    });

    it("throws when Stripe returns a null session URL", async () => {
      mockSessionCreate.mockResolvedValueOnce({ id: "cs_null", url: null });
      await expect(
        createSmsBonusCheckoutSession({
          priceId: "price_sms_500",
          businessId: "biz-1",
          smsTexts: 500,
          successUrl: "https://example.com/ok",
          cancelUrl: "https://example.com/cancel",
          userId: "user-1"
        })
      ).rejects.toThrow("Stripe checkout session URL is null");
    });
  });

  describe("createChatCreditCheckoutSession", () => {
    it("creates a payment-mode session with chat_credit_micros metadata", async () => {
      const result = await createChatCreditCheckoutSession({
        priceId: "price_chat_5",
        businessId: "biz-1",
        creditMicros: 5_000_000,
        successUrl: "https://example.com/ok",
        cancelUrl: "https://example.com/cancel",
        customerEmail: "owner@example.com",
        userId: "user-1"
      });

      expect(result.url).toContain("stripe.com");
      const call = mockSessionCreate.mock.calls[0]?.[0];
      expect(call).toMatchObject({
        mode: "payment",
        line_items: [{ price: "price_chat_5", quantity: 1 }],
        metadata: {
          checkoutKind: "chat_credit_micros",
          businessId: "biz-1",
          creditMicros: "5000000",
          userId: "user-1"
        },
        payment_intent_data: {
          metadata: expect.objectContaining({ checkoutKind: "chat_credit_micros" })
        }
      });
    });

    it("rejects non-positive or non-integer creditMicros", async () => {
      for (const creditMicros of [0, -1, 0.5]) {
        await expect(
          createChatCreditCheckoutSession({
            priceId: "price_chat_5",
            businessId: "biz-1",
            creditMicros,
            successUrl: "https://example.com/ok",
            cancelUrl: "https://example.com/cancel",
            userId: "user-1"
          })
        ).rejects.toThrow("creditMicros must be a positive integer");
      }
      expect(mockSessionCreate).not.toHaveBeenCalled();
    });
  });

  describe("createEnterpriseDealCheckoutSession", () => {
    const baseParams = {
      dealId: "deal-1",
      businessId: "biz-1",
      businessName: "Acme Corp",
      monthlyCents: 49_500,
      setupCents: 82_500,
      successUrl: "https://example.com/ok",
      cancelUrl: "https://example.com/cancel"
    };

    it("creates a subscription-mode session with a recurring line + one-time setup line", async () => {
      const result = await createEnterpriseDealCheckoutSession({
        ...baseParams,
        customerEmail: "owner@example.com"
      });

      expect(result.id).toBe("cs_mock_session");
      expect(result.url).toContain("stripe.com");
      const call = mockSessionCreate.mock.calls[0]?.[0];
      expect(call).toMatchObject({
        mode: "subscription",
        line_items: [
          {
            price_data: {
              currency: "usd",
              product_data: { name: "Enterprise plan: Acme Corp" },
              unit_amount: 49_500,
              recurring: { interval: "month" }
            },
            quantity: 1
          },
          {
            price_data: {
              currency: "usd",
              product_data: { name: "Enterprise setup (one-time)" },
              unit_amount: 82_500
            },
            quantity: 1
          }
        ],
        customer_email: "owner@example.com",
        metadata: {
          checkoutKind: "enterprise_deal",
          enterpriseDealId: "deal-1",
          businessId: "biz-1",
          tier: "enterprise"
        },
        subscription_data: {
          metadata: expect.objectContaining({ checkoutKind: "enterprise_deal" })
        }
      });
      expect(call.customer).toBeUndefined();
    });

    it("omits the setup line when setupCents is 0", async () => {
      await createEnterpriseDealCheckoutSession({ ...baseParams, setupCents: 0 });
      const call = mockSessionCreate.mock.calls[0]?.[0];
      expect(call.line_items).toHaveLength(1);
      expect(call.line_items[0].price_data.recurring).toEqual({ interval: "month" });
    });

    it("pins the existing Stripe customer and omits customer_email when provided", async () => {
      await createEnterpriseDealCheckoutSession({
        ...baseParams,
        customerEmail: "owner@example.com",
        customerId: "cus_ent"
      });
      const call = mockSessionCreate.mock.calls[0]?.[0];
      expect(call.customer).toBe("cus_ent");
      expect(call.customer_email).toBeUndefined();
    });

    it("rejects non-positive monthlyCents and negative/non-integer setupCents", async () => {
      for (const monthlyCents of [0, -100, 10.5]) {
        await expect(
          createEnterpriseDealCheckoutSession({ ...baseParams, monthlyCents })
        ).rejects.toThrow("monthlyCents must be a positive integer");
      }
      for (const setupCents of [-1, 10.5]) {
        await expect(
          createEnterpriseDealCheckoutSession({ ...baseParams, setupCents })
        ).rejects.toThrow("setupCents must be a non-negative integer");
      }
      expect(mockSessionCreate).not.toHaveBeenCalled();
    });

    it("throws when the session url is null", async () => {
      mockSessionCreate.mockResolvedValueOnce({ id: "cs_ent_null", url: null });
      await expect(createEnterpriseDealCheckoutSession(baseParams)).rejects.toThrow(
        "Stripe checkout session URL is null"
      );
    });
  });

  describe("createPrioritySupportCheckoutSession", () => {
    const baseParams = {
      businessId: "biz-1",
      successUrl: "https://example.com/ok",
      cancelUrl: "https://example.com/cancel"
    };

    it("creates a month-to-month subscription session at $400 on the existing customer", async () => {
      const result = await createPrioritySupportCheckoutSession({
        ...baseParams,
        customerId: "cus_1",
        userId: "user-1"
      });

      expect(result).toEqual({ id: "cs_mock_session", url: "https://checkout.stripe.com/mock" });
      const call = mockSessionCreate.mock.calls[0]?.[0];
      expect(call).toMatchObject({
        mode: "subscription",
        line_items: [
          {
            price_data: {
              currency: "usd",
              product_data: { name: "Priority support coverage" },
              unit_amount: 40_000,
              recurring: { interval: "month" }
            },
            quantity: 1
          }
        ],
        customer: "cus_1"
      });
      // Month to month for EVERY tenant: no interval_count, so a 12/24-month
      // membership never drags the add-on onto its cadence.
      expect(call.line_items[0].price_data.recurring.interval_count).toBeUndefined();
      // No proration and no anchor: full $400 today, then its own anniversary.
      expect(call.subscription_data.billing_cycle_anchor).toBeUndefined();
      expect(call.subscription_data.proration_behavior).toBeUndefined();
      expect(call.customer_email).toBeUndefined();
    });

    it("mirrors subscriptionKind onto the SUBSCRIPTION metadata, not just the session", async () => {
      // Load-bearing: the invoice.paid handler resolves an unrecognized
      // subscription by businessId, and without this marker a paid
      // priority-support invoice would overwrite the MEMBERSHIP's cached
      // billing period with this subscription's one-month window.
      await createPrioritySupportCheckoutSession({ ...baseParams, customerId: "cus_1" });
      const call = mockSessionCreate.mock.calls[0]?.[0];
      expect(call.subscription_data.metadata).toMatchObject({
        checkoutKind: "priority_support",
        subscriptionKind: "priority_support",
        businessId: "biz-1"
      });
      expect(call.metadata).toMatchObject({ subscriptionKind: "priority_support" });
    });

    it("falls back to an email when there is no Stripe customer yet", async () => {
      await createPrioritySupportCheckoutSession({
        ...baseParams,
        customerEmail: "owner@example.com"
      });
      const call = mockSessionCreate.mock.calls[0]?.[0];
      expect(call.customer).toBeUndefined();
      expect(call.customer_email).toBe("owner@example.com");
    });

    it("omits userId from metadata when an admin generates the link", async () => {
      await createPrioritySupportCheckoutSession(baseParams);
      const call = mockSessionCreate.mock.calls[0]?.[0];
      expect(call.metadata.userId).toBeUndefined();
    });

    it("throws when the session url is null", async () => {
      mockSessionCreate.mockResolvedValueOnce({ id: "cs_ps_null", url: null });
      await expect(createPrioritySupportCheckoutSession(baseParams)).rejects.toThrow(
        "Stripe checkout session URL is null"
      );
    });
  });

  describe("cancelPrioritySupportSubscription", () => {
    it("winds down at period end rather than cancelling immediately", async () => {
      // Coverage was already stamped to the end of the paid period and only
      // ever moves forward, so an immediate cancel would take away days the
      // tenant paid for.
      mockSubscriptionUpdate.mockResolvedValueOnce({ id: "sub_1", cancel_at_period_end: true });
      const sub = await cancelPrioritySupportSubscription("sub_1");
      expect(mockSubscriptionUpdate).toHaveBeenCalledWith("sub_1", {
        cancel_at_period_end: true
      });
      expect(sub).toMatchObject({ cancel_at_period_end: true });
    });
  });

  describe("resumePrioritySupportSubscription", () => {
    it("clears the wind-down flag rather than opening a second subscription", async () => {
      // A tenant who cancelled but is still inside the paid period has a LIVE
      // subscription, so "restart" means un-cancelling that one. A fresh
      // Checkout would double-bill and the one-live-row index would reject it.
      mockSubscriptionUpdate.mockResolvedValueOnce({ id: "sub_1", cancel_at_period_end: false });
      const sub = await resumePrioritySupportSubscription("sub_1");
      expect(mockSubscriptionUpdate).toHaveBeenCalledWith("sub_1", {
        cancel_at_period_end: false
      });
      expect(sub).toMatchObject({ cancel_at_period_end: false });
    });
  });

  describe("createWhiteGloveCheckoutSession", () => {
    const baseParams = {
      packageId: "setup",
      packageName: "White-glove setup",
      amountCents: 75_000,
      businessId: "biz-1",
      successUrl: "https://example.com/ok",
      cancelUrl: "https://example.com/cancel",
      userId: "user-1"
    };

    it("creates a payment-mode session with inline price_data and white_glove metadata", async () => {
      const result = await createWhiteGloveCheckoutSession({
        ...baseParams,
        customerEmail: "owner@example.com"
      });

      expect(result.url).toContain("stripe.com");
      const call = mockSessionCreate.mock.calls[0]?.[0];
      expect(call).toMatchObject({
        mode: "payment",
        line_items: [
          {
            price_data: {
              currency: "usd",
              product_data: { name: "White-glove setup" },
              unit_amount: 75_000
            },
            quantity: 1
          }
        ],
        customer_email: "owner@example.com",
        customer_creation: "always",
        metadata: {
          checkoutKind: "white_glove_package",
          businessId: "biz-1",
          whiteGlovePackage: "setup",
          userId: "user-1"
        },
        payment_intent_data: {
          metadata: expect.objectContaining({ checkoutKind: "white_glove_package" })
        }
      });
    });

    it("pins the existing Stripe customer instead of creating a new one", async () => {
      await createWhiteGloveCheckoutSession({
        ...baseParams,
        customerEmail: "owner@example.com",
        customerId: "cus_123"
      });
      const call = mockSessionCreate.mock.calls[0]?.[0];
      expect(call.customer).toBe("cus_123");
      expect(call.customer_email).toBeUndefined();
      expect(call.customer_creation).toBeUndefined();
    });

    it("omits businessId/userId metadata for prospect (pre-account) payments", async () => {
      await createWhiteGloveCheckoutSession({
        packageId: "custom",
        packageName: "Founding deal",
        amountCents: 50_000,
        offerId: "offer-p",
        successUrl: "https://example.com/ok",
        cancelUrl: "https://example.com/cancel",
        customerEmail: "prospect@example.com"
      });
      const call = mockSessionCreate.mock.calls[0]?.[0];
      expect("businessId" in call.metadata).toBe(false);
      expect("userId" in call.metadata).toBe(false);
      expect(call.metadata.whiteGloveOfferId).toBe("offer-p");
    });

    it("stamps whiteGloveOfferId metadata for custom offers (and omits it otherwise)", async () => {
      await createWhiteGloveCheckoutSession({
        ...baseParams,
        packageId: "custom",
        packageName: "White-glove migration",
        amountCents: 125_000,
        offerId: "offer-1"
      });
      const custom = mockSessionCreate.mock.calls[0]?.[0];
      expect(custom.metadata).toMatchObject({
        checkoutKind: "white_glove_package",
        whiteGlovePackage: "custom",
        whiteGloveOfferId: "offer-1"
      });

      await createWhiteGloveCheckoutSession(baseParams);
      const fixed = mockSessionCreate.mock.calls[1]?.[0];
      expect("whiteGloveOfferId" in fixed.metadata).toBe(false);
    });

    it("rejects non-positive or non-integer amountCents", async () => {
      for (const amountCents of [0, -100, 10.5]) {
        await expect(
          createWhiteGloveCheckoutSession({ ...baseParams, amountCents })
        ).rejects.toThrow("amountCents must be a positive integer");
      }
      expect(mockSessionCreate).not.toHaveBeenCalled();
    });

    it("throws when the session url is null", async () => {
      mockSessionCreate.mockResolvedValueOnce({ id: "cs_wg_null", url: null });
      await expect(createWhiteGloveCheckoutSession(baseParams)).rejects.toThrow(
        "Stripe checkout session URL is null"
      );
    });
  });
  describe("createAutoReloadSetupSession", () => {
    it("creates a card-authorization session with no charge", async () => {
      // The membership card was collected under a subscription mandate, which
      // does not cover ad-hoc merchant-initiated top-ups, so auto-reload asks
      // for its own authorization. Setup mode charges nothing.
      mockSessionCreate.mockResolvedValue({ id: "cs_setup_1", url: "https://stripe.test/setup" });
      const res = await createAutoReloadSetupSession({
        customerId: "cus_1",
        businessId: "biz-1",
        userId: "user-1",
        successUrl: "https://app.test/ok",
        cancelUrl: "https://app.test/no"
      });

      expect(res).toEqual({ id: "cs_setup_1", url: "https://stripe.test/setup" });
      const args = mockSessionCreate.mock.calls[0][0];
      expect(args.mode).toBe("setup");
      expect(args.customer).toBe("cus_1");
      expect(args.allowed_payment_method_types).toEqual(["card"]);
      expect(args.payment_method_types).toBeUndefined();
      expect(args.metadata).toMatchObject({
        checkoutKind: "auto_reload_setup",
        businessId: "biz-1"
      });
      // Mirrored onto the SetupIntent so the webhook can identify it there.
      expect(args.setup_intent_data.metadata).toMatchObject({
        checkoutKind: "auto_reload_setup"
      });
    });

    it("puts our own consent wording beside Stripe's confirm button", async () => {
      // Stripe's default setup-mode text only says the card is being saved,
      // which is not what the tenant is actually agreeing to.
      //
      // `submit` deliberately, not `after_submit`: Stripe documents `submit`
      // as displayed ALONGSIDE the confirmation button, so it is read before
      // authorizing. `after_submit` renders below it, which is the wrong slot
      // for something the tenant is agreeing to first.
      mockSessionCreate.mockResolvedValue({ id: "cs_setup_3", url: "https://stripe.test/setup" });
      await createAutoReloadSetupSession({
        customerId: "cus_1",
        businessId: "biz-1",
        userId: "user-1",
        successUrl: "https://app.test/ok",
        cancelUrl: "https://app.test/no",
        consentNote: "We charge the pack you chose when your balance falls below your threshold."
      });
      const args = mockSessionCreate.mock.calls[0][0];
      expect(args.custom_text.submit.message).toContain("balance falls below");
      expect(args.custom_text.after_submit).toBeUndefined();
    });

    it("truncates a consent note to Stripe's 1200 character ceiling", async () => {
      mockSessionCreate.mockResolvedValue({ id: "cs_setup_5", url: "https://stripe.test/setup" });
      await createAutoReloadSetupSession({
        customerId: "cus_1",
        businessId: "biz-1",
        userId: "user-1",
        successUrl: "https://app.test/ok",
        cancelUrl: "https://app.test/no",
        consentNote: "x".repeat(1500)
      });
      // Stripe rejects the whole request over the limit, which would leave the
      // tenant unable to authorize a card at all.
      expect(mockSessionCreate.mock.calls[0][0].custom_text.submit.message).toHaveLength(1200);
    });

    it("omits custom text entirely when none is supplied", async () => {
      mockSessionCreate.mockResolvedValue({ id: "cs_setup_4", url: "https://stripe.test/setup" });
      await createAutoReloadSetupSession({
        customerId: "cus_1",
        businessId: "biz-1",
        userId: "user-1",
        successUrl: "https://app.test/ok",
        cancelUrl: "https://app.test/no"
      });
      expect(mockSessionCreate.mock.calls[0][0].custom_text).toEqual({});
    });

    it("throws when Stripe returns no URL", async () => {
      mockSessionCreate.mockResolvedValue({ id: "cs_setup_2", url: null });
      await expect(
        createAutoReloadSetupSession({
          customerId: "cus_1",
          businessId: "biz-1",
          userId: "user-1",
          successUrl: "https://app.test/ok",
          cancelUrl: "https://app.test/no"
        })
      ).rejects.toThrow("Stripe setup session URL is null");
    });
  });

  describe("createOffSessionPackCharge", () => {
    const params = {
      customerId: "cus_1",
      paymentMethodId: "pm_1",
      amountCents: 1000,
      currency: "usd",
      businessId: "biz-1",
      checkoutKind: "sms_bonus_texts" as const,
      unitKey: "smsTexts" as const,
      unitValue: 500,
      packId: "texts_500",
      eventId: 42,
      receiptEmail: "owner@example.com"
    };

    it("marks the intent as auto-reload, which is what stops a double grant", async () => {
      // Manual pack Checkouts mirror checkoutKind onto their PaymentIntent
      // too, so a listener keyed on checkoutKind alone would grant twice for
      // every ordinary purchase. This marker is the only thing separating them.
      mockPaymentIntentCreate.mockResolvedValue({ id: "pi_1", status: "succeeded" });
      const intent = await createOffSessionPackCharge(params);

      expect(intent.id).toBe("pi_1");
      const [body, options] = mockPaymentIntentCreate.mock.calls[0];
      expect(body.metadata).toMatchObject({
        autoReload: "1",
        checkoutKind: "sms_bonus_texts",
        businessId: "biz-1",
        smsTexts: "500",
        packId: "texts_500",
        autoReloadEventId: "42"
      });
      expect(body.confirm).toBe(true);
      expect(body.off_session).toBe(true);
      expect(body.amount).toBe(1000);
      expect(body.currency).toBe("usd");
      expect(body.receipt_email).toBe("owner@example.com");
      // Nobody is at the keyboard, so a redirect-based method would strand it.
      expect(body.automatic_payment_methods).toEqual({
        enabled: true,
        allow_redirects: "never"
      });
      // Derived from the ledger row: a resumed attempt reuses the same key so
      // Stripe replays the original intent instead of charging twice.
      expect(options).toEqual({ idempotencyKey: "auto_reload:42" });
    });

    it("omits the receipt email when there is none", async () => {
      mockPaymentIntentCreate.mockResolvedValue({ id: "pi_2", status: "succeeded" });
      await createOffSessionPackCharge({ ...params, receiptEmail: undefined });
      expect(mockPaymentIntentCreate.mock.calls[0][0].receipt_email).toBeUndefined();
    });
  });
});
