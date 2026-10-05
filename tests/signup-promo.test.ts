import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import { logger } from "@/lib/logger";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  contractNudgeRates,
  introNudgeRates,
  monthlyCentsAfterSignupPromo,
  signupPromoCovers,
  withSignupPromos,
  type SignupPromoInput
} from "@/lib/billing/signup-promo";

const NOW = new Date("2026-07-10T12:00:00Z");
const PERIOD_END = "2026-08-01T00:00:00Z";
const PERIOD_START = "2026-07-01T00:00:00Z";

function promo(overrides: Partial<SignupPromoInput> = {}): SignupPromoInput {
  return {
    percentOff: 20,
    amountOffCents: null,
    duration: "forever",
    durationInMonths: null,
    redeemedAt: PERIOD_START,
    tier: "standard",
    billingPeriod: "monthly",
    ...overrides
  };
}

function promoClient(result: { data: unknown; error: { message: string } | null }) {
  const inn = vi.fn(() => Promise.resolve(result));
  const select = vi.fn(() => ({ in: inn }));
  const from = vi.fn((table: string) => {
    expect(table).toBe("promotion_redemptions");
    return { select };
  });
  return { client: { from } as never, from, select, inn };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("monthly equivalents", () => {
  it("takes a percent off the whole invoice, then a fixed amount, and clamps at zero", () => {
    expect(monthlyCentsAfterSignupPromo(27900, promo(), "monthly")).toBe(22320);

    const annual = promo({ billingPeriod: "annual", percentOff: null, amountOffCents: 10_000 });
    expect(monthlyCentsAfterSignupPromo(10900, annual, "annual")).toBe(
      Math.round((130800 - 10_000) / 12)
    );

    expect(
      monthlyCentsAfterSignupPromo(1000, promo({ percentOff: null, amountOffCents: 50_000 }), "monthly")
    ).toBe(0);
    expect(monthlyCentsAfterSignupPromo(27900, promo({ percentOff: 150 }), "monthly")).toBe(0);
  });

  it("leaves the invoice alone when neither value can be read", () => {
    expect(
      monthlyCentsAfterSignupPromo(
        27900,
        promo({ percentOff: Number.NaN, amountOffCents: Number.NaN }),
        "monthly"
      )
    ).toBe(27900);
    expect(
      monthlyCentsAfterSignupPromo(10900, promo({ percentOff: null, amountOffCents: null }), "annual")
    ).toBe(10900);
  });
});

describe("signupPromoCovers", () => {
  it("rejects a mismatched plan, a bad redemption date, and a future start", () => {
    expect(signupPromoCovers(promo({ tier: "starter" }), "standard", "monthly", NOW, PERIOD_END)).toBe(
      false
    );
    expect(signupPromoCovers(promo({ billingPeriod: "annual" }), "standard", "monthly", NOW, PERIOD_END)).toBe(
      false
    );
    expect(signupPromoCovers(promo({ redeemedAt: "nope" }), "standard", "monthly", NOW, PERIOD_END)).toBe(
      false
    );
    expect(
      signupPromoCovers(
        promo({ redeemedAt: "2026-08-01T00:00:00Z" }),
        "standard",
        "monthly",
        NOW,
        PERIOD_END
      )
    ).toBe(false);
  });

  it("keeps a monthly forever promo open and a repeating promo inside its month count", () => {
    expect(signupPromoCovers(promo({ duration: "forever" }), "standard", "monthly", NOW, null)).toBe(
      true
    );
    expect(
      signupPromoCovers(
        promo({ duration: "repeating", durationInMonths: 3, redeemedAt: "2026-06-01T00:00:00Z" }),
        "standard",
        "monthly",
        NOW,
        PERIOD_END
      )
    ).toBe(true);
    expect(
      signupPromoCovers(
        promo({ duration: "repeating", durationInMonths: null, redeemedAt: "2026-06-01T00:00:00Z" }),
        "standard",
        "monthly",
        NOW,
        PERIOD_END
      )
    ).toBe(false);
  });

  it("covers a once or term promo only until the priced invoice ends", () => {
    const once = promo({ duration: "once" });
    expect(signupPromoCovers(once, "standard", "monthly", NOW, PERIOD_END)).toBe(true);
    expect(
      signupPromoCovers(once, "standard", "monthly", new Date(PERIOD_END), PERIOD_END)
    ).toBe(false);
    expect(signupPromoCovers(once, "standard", "monthly", NOW, "not-a-date")).toBe(true);
    expect(
      signupPromoCovers(
        promo({ duration: "once", redeemedAt: "2026-05-01T00:00:00Z" }),
        "standard",
        "monthly",
        NOW,
        null
      )
    ).toBe(false);

    const term = promo({
      duration: "forever",
      billingPeriod: "annual",
      redeemedAt: "2025-08-01T00:00:00Z"
    });
    expect(
      signupPromoCovers(term, "standard", "annual", NOW, "2026-08-01T00:00:00Z")
    ).toBe(true);
    expect(
      signupPromoCovers(term, "standard", "annual", new Date("2026-09-01T00:00:00Z"), "2026-08-01T00:00:00Z")
    ).toBe(false);
    expect(signupPromoCovers(term, "standard", "annual", NOW, null)).toBe(true);
  });
});

function renewalCents(
  overrides: Partial<Parameters<typeof introNudgeRates>[0]> = {}
): number {
  return introNudgeRates({
    tier: "standard",
    promo: promo({ duration: "forever" }),
    now: NOW,
    nextInvoiceAt: new Date(PERIOD_END),
    periodStartAt: PERIOD_START,
    periodEndAt: PERIOD_END,
    ...overrides
  }).renewalCents;
}

describe("upcoming charge and nudge rates", () => {
  it("lets a live admin discount replace the promo on the next invoice", () => {
    const off = Math.round(27900 * 0.7);
    expect(
      renewalCents({
        discount: { discount_coupon_id: "co_1", discount_percent_off: 30, discount_duration: "forever" }
      })
    ).toBe(off);
    expect(
      renewalCents({
        discount: { discount_coupon_id: "co_1", discount_duration: "forever" }
      })
    ).toBe(27900);
    expect(
      renewalCents({
        discount: {
          discount_coupon_id: "co_1",
          discount_percent_off: 30,
          discount_duration: "repeating",
          discount_ends_at: null
        }
      })
    ).toBe(off);
    expect(
      renewalCents({
        discount: {
          discount_coupon_id: "co_1",
          discount_percent_off: 30,
          discount_duration: "repeating",
          discount_ends_at: "nope"
        }
      })
    ).toBe(off);
    expect(
      renewalCents({
        discount: {
          discount_coupon_id: "co_1",
          discount_percent_off: 30,
          discount_duration: "repeating",
          discount_ends_at: "2026-09-01T00:00:00Z"
        }
      })
    ).toBe(off);
    // An expired repeating coupon, or a coupon with no duration, has already
    // detached the promo, so the next invoice is list rather than 20% off.
    expect(
      renewalCents({
        discount: {
          discount_coupon_id: "co_1",
          discount_percent_off: 30,
          discount_duration: "repeating",
          discount_ends_at: "2026-07-01T00:00:00Z"
        }
      })
    ).toBe(27900);
    expect(
      renewalCents({
        discount: { discount_coupon_id: "co_1", discount_duration: null }
      })
    ).toBe(27900);
    expect(renewalCents({ discount: { discount_coupon_id: "", discount_duration: "forever" } })).toBe(
      22320
    );
    expect(renewalCents({ promo: null, discount: undefined })).toBe(27900);
  });

  it("applies a once admin discount only to the next invoice after it was attached", () => {
    const once = {
      discount_coupon_id: "co_1",
      discount_percent_off: 30,
      discount_duration: "once" as const,
      discount_started_at: "2026-07-15T00:00:00Z"
    };
    expect(renewalCents({ promo: null, discount: once })).toBe(Math.round(27900 * 0.7));
    expect(renewalCents({ discount: { ...once, discount_started_at: null } })).toBe(27900);
    expect(renewalCents({ discount: once, periodStartAt: null })).toBe(27900);
    expect(renewalCents({ discount: once, periodStartAt: "nope" })).toBe(27900);
    expect(
      renewalCents({ discount: once, nextInvoiceAt: new Date("2026-07-15T00:00:00Z") })
    ).toBe(27900);
    expect(renewalCents({ discount: once, periodStartAt: "2026-07-20T00:00:00Z" })).toBe(27900);
    expect(
      renewalCents({
        discount: {
          discount_coupon_id: "co_1",
          discount_duration: "once",
          discount_started_at: "2026-06-01T00:00:00Z"
        }
      })
    ).toBe(27900);
  });

  it("quotes the intro nudge off list while the promo covers, and catalog intro otherwise", () => {
    const quoted = introNudgeRates({
      tier: "standard",
      promo: promo({ duration: "forever" }),
      now: NOW,
      nextInvoiceAt: new Date(PERIOD_END),
      periodStartAt: PERIOD_START,
      periodEndAt: PERIOD_END
    });
    expect(quoted).toEqual({ introCents: 22320, renewalCents: 22320 });

    const once = introNudgeRates({
      tier: "standard",
      promo: promo({ duration: "once" }),
      now: NOW,
      nextInvoiceAt: new Date(PERIOD_END),
      periodStartAt: PERIOD_START,
      periodEndAt: PERIOD_END
    });
    expect(once).toEqual({ introCents: 22320, renewalCents: 27900 });

    const plain = introNudgeRates({
      tier: "standard",
      promo: null,
      now: NOW,
      nextInvoiceAt: new Date(PERIOD_END),
      periodStartAt: PERIOD_START,
      periodEndAt: PERIOD_END
    });
    expect(plain).toEqual({ introCents: 19500, renewalCents: 27900 });

    const spent = introNudgeRates({
      tier: "standard",
      promo: promo({ duration: "once", redeemedAt: "2026-05-01T00:00:00Z" }),
      now: NOW,
      nextInvoiceAt: new Date(PERIOD_END),
      periodStartAt: PERIOD_START,
      periodEndAt: "2026-06-01T00:00:00Z"
    });
    expect(spent.introCents).toBe(19500);

    const comped = introNudgeRates({
      tier: "standard",
      promo: null,
      discount: { discount_coupon_id: "co_1", discount_percent_off: 30, discount_duration: "forever" },
      now: NOW,
      nextInvoiceAt: new Date(PERIOD_END),
      periodStartAt: PERIOD_START,
      periodEndAt: PERIOD_END
    });
    expect(comped).toEqual({ introCents: 19500, renewalCents: 19530 });
  });

  it("splits the prepaid term from the next term on a once contract promo", () => {
    const once = contractNudgeRates({
      tier: "standard",
      period: "annual",
      promo: promo({ duration: "once", billingPeriod: "annual", redeemedAt: "2025-08-01T00:00:00Z" }),
      now: new Date("2026-07-10T12:00:00Z"),
      nextInvoiceAt: new Date("2026-08-01T00:00:00Z"),
      periodStartAt: "2025-08-01T00:00:00Z",
      periodEndAt: "2026-08-01T00:00:00Z"
    });
    expect(once.currentMonthlyCents).toBe(8720);
    expect(once.currentTotalCents).toBe(104640);
    expect(once.renewalMonthlyCents).toBe(20900);
    expect(once.lockInMonthlyCents).toBe(10900);
    expect(once.lockInTotalCents).toBe(130800);

    const plain = contractNudgeRates({
      tier: "standard",
      period: "biennial",
      promo: null,
      now: NOW,
      nextInvoiceAt: new Date("2028-06-01T00:00:00Z"),
      periodStartAt: "2026-06-01T00:00:00Z",
      periodEndAt: "2028-06-01T00:00:00Z"
    });
    expect(plain.currentMonthlyCents).toBe(9900);
    expect(plain.lockInMonthlyCents).toBe(9900);
    expect(plain.renewalMonthlyCents).toBe(18900);

    const comped = contractNudgeRates({
      tier: "standard",
      period: "annual",
      promo: promo({ duration: "once", billingPeriod: "annual", redeemedAt: "2025-08-01T00:00:00Z" }),
      discount: { discount_coupon_id: "co_1", discount_percent_off: 30, discount_duration: "forever" },
      now: new Date("2026-07-10T12:00:00Z"),
      nextInvoiceAt: new Date("2026-08-01T00:00:00Z"),
      periodStartAt: "2025-08-01T00:00:00Z",
      periodEndAt: "2026-08-01T00:00:00Z"
    });
    // The prepaid invoice already used the promo. The admin discount lands
    // on the next invoice and does not rewrite what was paid.
    expect(comped.currentMonthlyCents).toBe(8720);
    expect(comped.renewalMonthlyCents).toBe(Math.round(20900 * 0.7));
    expect(comped.lockInMonthlyCents).toBe(Math.round(10900 * 0.7));
    expect(comped.lockInTotalCents).toBe(Math.round(10900 * 0.7) * 12);
  });
});

describe("withSignupPromos", () => {
  const sub = { business_id: "biz-1", tier: "standard", billing_period: "monthly" as const };

  function promotion(percent: number | string | null, extra: Record<string, unknown> = {}) {
    return {
      percent_off: percent,
      amount_off_cents: null,
      duration: "forever",
      duration_in_months: null,
      ...extra
    };
  }

  it("does nothing for an empty subscription list", async () => {
    await expect(withSignupPromos([])).resolves.toEqual([]);
  });

  it("uses the service client when the caller does not inject one", async () => {
    const { client, from } = promoClient({ data: [], error: null });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(client);
    const stamped = await withSignupPromos([sub]);
    expect(stamped[0]?.signup_promo).toBeNull();
    expect(from).toHaveBeenCalledWith("promotion_redemptions");
  });

  it("keeps the newest parseable redemption and skips rows that are not a promo", async () => {
    const { client, select, inn } = promoClient({
      data: [
        null,
        "nope",
        { tier: "standard" },
        { business_id: 12 },
        {
          business_id: "biz-1",
          created_at: PERIOD_START,
          tier: "enterprise",
          billing_period: "monthly",
          promotion: promotion(10)
        },
        {
          business_id: "biz-1",
          created_at: PERIOD_START,
          tier: "standard",
          billing_period: "weekly",
          promotion: promotion(10)
        },
        {
          business_id: "biz-1",
          created_at: PERIOD_START,
          tier: "standard",
          billing_period: "monthly"
        },
        {
          business_id: "biz-1",
          created_at: PERIOD_START,
          tier: "standard",
          billing_period: "monthly",
          promotion: []
        },
        {
          business_id: "biz-1",
          created_at: PERIOD_START,
          tier: "standard",
          billing_period: "monthly",
          promotion: { duration: "weekly" }
        },
        {
          business_id: "biz-1",
          created_at: "not-a-date",
          tier: "standard",
          billing_period: "monthly",
          promotion: promotion(10)
        },
        {
          business_id: "biz-1",
          created_at: "2026-01-01T00:00:00Z",
          tier: "standard",
          billing_period: "monthly",
          promotion: promotion(15)
        },
        {
          business_id: "biz-1",
          created_at: "2026-06-01T00:00:00Z",
          tier: "standard",
          billing_period: "monthly",
          promotion: promotion(20)
        },
        {
          business_id: "biz-1",
          created_at: "2026-06-01T00:00:00Z",
          tier: "standard",
          billing_period: "monthly",
          promotion: promotion(30)
        },
        {
          business_id: "biz-1",
          created_at: "also-bad",
          tier: "standard",
          billing_period: "monthly",
          promotion: promotion(90)
        },
        {
          business_id: "other",
          created_at: "2026-07-01T00:00:00Z",
          tier: "standard",
          billing_period: "monthly",
          promotion: promotion(50)
        },
        {
          business_id: "biz-1",
          created_at: "2026-07-01T00:00:00Z",
          tier: "starter",
          billing_period: "monthly",
          promotion: promotion(50)
        },
        {
          business_id: "biz-1",
          created_at: "2026-07-01T00:00:00Z",
          tier: "standard",
          billing_period: "annual",
          promotion: promotion(50)
        }
      ],
      error: null
    });
    const stamped = await withSignupPromos([sub, { ...sub, business_id: "biz-1" }], client);
    expect(stamped[0]?.signup_promo).toMatchObject({ percentOff: 20, duration: "forever" });
    expect(stamped[1]?.signup_promo?.percentOff).toBe(20);
    expect(select).toHaveBeenCalledWith(expect.stringContaining("promotion:promotions"));
    expect(inn).toHaveBeenCalledWith("business_id", ["biz-1"]);
  });

  it("reads an array embed, an alternate key, and numeric strings", async () => {
    const { client } = promoClient({
      data: [
        {
          business_id: "biz-array",
          created_at: PERIOD_START,
          tier: "starter",
          billing_period: "biennial",
          promotion: [
            {
              percent_off: "20.00",
              amount_off_cents: "500",
              duration: "repeating",
              duration_in_months: "3"
            }
          ]
        },
        {
          business_id: "biz-alias",
          created_at: PERIOD_START,
          tier: "standard",
          billing_period: "annual",
          promotion: null,
          promotions: {
            percent_off: "",
            amount_off_cents: "nope",
            duration: "once",
            duration_in_months: 6
          }
        },
        {
          business_id: "biz-numeric",
          created_at: PERIOD_START,
          tier: "standard",
          billing_period: "monthly",
          promotion: {
            percent_off: Number.NaN,
            amount_off_cents: 4000,
            duration: "forever",
            duration_in_months: 2
          }
        }
      ],
      error: null
    });
    const stamped = await withSignupPromos(
      [
        { business_id: "biz-array", tier: "starter", billing_period: "biennial" },
        { business_id: "biz-alias", tier: "standard", billing_period: "annual" },
        { business_id: "biz-numeric", tier: "standard", billing_period: "monthly" },
        { business_id: "biz-array", tier: "enterprise", billing_period: "monthly" },
        { business_id: "biz-array", tier: "starter", billing_period: null }
      ],
      client
    );
    expect(stamped[0]?.signup_promo).toMatchObject({
      tier: "starter",
      billingPeriod: "biennial",
      percentOff: 20,
      amountOffCents: 500,
      duration: "repeating",
      durationInMonths: 3
    });
    expect(stamped[1]?.signup_promo).toMatchObject({
      percentOff: null,
      amountOffCents: null,
      duration: "once",
      durationInMonths: null
    });
    expect(stamped[2]?.signup_promo).toMatchObject({
      percentOff: null,
      amountOffCents: 4000,
      duration: "forever",
      durationInMonths: null
    });
    expect(stamped[3]?.signup_promo).toBeNull();
    expect(stamped[4]?.signup_promo).toBeNull();
  });

  it("prices everyone at list when the read fails", async () => {
    const subs = [sub];
    const empty = promoClient({ data: null, error: null });
    const none = await withSignupPromos(subs, empty.client);
    expect(none[0]?.signup_promo).toBeNull();

    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const failed = promoClient({ data: null, error: { message: "boom" } });
    const priced = await withSignupPromos(subs, failed.client);
    expect(priced[0]?.signup_promo).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      "signup promo read failed; pricing those tenants at list",
      { error: "listSignupPromoRedemptions: boom" }
    );

    const throwing = {
      from: () => {
        throw new Error("db down");
      }
    } as never;
    await withSignupPromos(subs, throwing);
    expect(logger.warn).toHaveBeenCalledWith(
      "signup promo read failed; pricing those tenants at list",
      { error: "db down" }
    );

    const throwingString = {
      from: () => {
        throw "db down";
      }
    } as never;
    const failedString = await withSignupPromos(subs, throwingString);
    expect(failedString[0]?.signup_promo).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      "signup promo read failed; pricing those tenants at list",
      { error: "db down" }
    );
  });
});
