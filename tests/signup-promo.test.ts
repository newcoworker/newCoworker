import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import { logger } from "@/lib/logger";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  attachSignupPromos,
  contractNudgeRates,
  introNudgeRates,
  invoiceCentsAfterSignupPromo,
  listSignupPromoRedemptions,
  matchSignupPromo,
  membershipDiscountAppliesToCharge,
  monthlyCentsAfterSignupPromo,
  parseSignupPromoRedemption,
  signupPromoCovers,
  upcomingChargeMonthlyCents,
  withSignupPromos,
  type SignupPromoInput,
  type SignupPromoRedemptionRow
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

function row(overrides: Partial<SignupPromoRedemptionRow> = {}): SignupPromoRedemptionRow {
  return {
    business_id: "biz-1",
    tier: "standard",
    billing_period: "monthly",
    created_at: PERIOD_START,
    percent_off: 20,
    amount_off_cents: null,
    duration: "forever",
    duration_in_months: null,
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

describe("invoice and monthly equivalents", () => {
  it("takes a percent off the whole invoice, then a fixed amount, and clamps at zero", () => {
    expect(invoiceCentsAfterSignupPromo(27900, promo(), "monthly")).toBe(22320);
    expect(monthlyCentsAfterSignupPromo(27900, promo(), "monthly")).toBe(22320);

    const annual = promo({ billingPeriod: "annual", percentOff: null, amountOffCents: 10_000 });
    expect(invoiceCentsAfterSignupPromo(10900, annual, "annual")).toBe(130800 - 10_000);
    expect(monthlyCentsAfterSignupPromo(10900, annual, "annual")).toBe(
      Math.round((130800 - 10_000) / 12)
    );

    expect(
      invoiceCentsAfterSignupPromo(1000, promo({ percentOff: null, amountOffCents: 50_000 }), "monthly")
    ).toBe(0);
    expect(
      invoiceCentsAfterSignupPromo(27900, promo({ percentOff: 150 }), "monthly")
    ).toBe(0);
  });

  it("leaves the invoice alone when neither value can be read", () => {
    expect(
      invoiceCentsAfterSignupPromo(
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

describe("membershipDiscountAppliesToCharge", () => {
  const chargeAt = new Date(PERIOD_END);

  it("requires a live coupon, and forever or still-running repeating discounts apply", () => {
    expect(membershipDiscountAppliesToCharge(undefined, chargeAt, PERIOD_START)).toBe(false);
    expect(
      membershipDiscountAppliesToCharge(
        { discount_coupon_id: "", discount_duration: "forever" },
        chargeAt,
        PERIOD_START
      )
    ).toBe(false);
    expect(
      membershipDiscountAppliesToCharge(
        { discount_coupon_id: "co_1", discount_duration: "forever" },
        chargeAt,
        PERIOD_START
      )
    ).toBe(true);
    expect(
      membershipDiscountAppliesToCharge(
        { discount_coupon_id: "co_1", discount_duration: "repeating", discount_ends_at: null },
        chargeAt,
        PERIOD_START
      )
    ).toBe(true);
    expect(
      membershipDiscountAppliesToCharge(
        { discount_coupon_id: "co_1", discount_duration: "repeating", discount_ends_at: "nope" },
        chargeAt,
        PERIOD_START
      )
    ).toBe(true);
    expect(
      membershipDiscountAppliesToCharge(
        {
          discount_coupon_id: "co_1",
          discount_duration: "repeating",
          discount_ends_at: "2026-09-01T00:00:00Z"
        },
        chargeAt,
        PERIOD_START
      )
    ).toBe(true);
    expect(
      membershipDiscountAppliesToCharge(
        {
          discount_coupon_id: "co_1",
          discount_duration: "repeating",
          discount_ends_at: "2026-07-01T00:00:00Z"
        },
        chargeAt,
        PERIOD_START
      )
    ).toBe(false);
    expect(
      membershipDiscountAppliesToCharge(
        { discount_coupon_id: "co_1", discount_duration: null },
        chargeAt,
        PERIOD_START
      )
    ).toBe(false);
  });

  it("applies a once discount only to the next invoice after it was attached", () => {
    const once = {
      discount_coupon_id: "co_1",
      discount_duration: "once" as const,
      discount_started_at: "2026-07-15T00:00:00Z"
    };
    expect(membershipDiscountAppliesToCharge(once, chargeAt, PERIOD_START)).toBe(true);
    expect(membershipDiscountAppliesToCharge({ ...once, discount_started_at: null }, chargeAt, PERIOD_START)).toBe(
      false
    );
    expect(membershipDiscountAppliesToCharge(once, chargeAt, null)).toBe(false);
    expect(membershipDiscountAppliesToCharge(once, chargeAt, "nope")).toBe(false);
    expect(
      membershipDiscountAppliesToCharge(once, new Date("2026-07-15T00:00:00Z"), PERIOD_START)
    ).toBe(false);
    expect(
      membershipDiscountAppliesToCharge(once, chargeAt, "2026-07-20T00:00:00Z")
    ).toBe(false);
  });
});

describe("upcoming charge and nudge rates", () => {
  it("prefers a live admin discount, then a promo that still covers the charge, then list", () => {
    const base = {
      baseMonthlyCents: 27900,
      tier: "standard" as const,
      period: "monthly" as const,
      promo: promo({ duration: "forever" }),
      chargeAt: NOW,
      periodStartAt: PERIOD_START,
      periodEndAt: PERIOD_END
    };
    expect(
      upcomingChargeMonthlyCents({
        ...base,
        discount: { discount_coupon_id: "co_1", discount_percent_off: 30, discount_duration: "forever" }
      })
    ).toBe(Math.round(27900 * 0.7));
    expect(
      upcomingChargeMonthlyCents({
        ...base,
        discount: {
          discount_coupon_id: "co_1",
          discount_duration: "once",
          discount_started_at: "2026-06-01T00:00:00Z"
        }
      })
    ).toBe(27900);
    expect(upcomingChargeMonthlyCents({ ...base, discount: null })).toBe(22320);
    expect(
      upcomingChargeMonthlyCents({
        ...base,
        promo: promo({ duration: "once", redeemedAt: "2026-05-01T00:00:00Z" }),
        discount: null,
        periodEndAt: "2026-06-01T00:00:00Z"
      })
    ).toBe(27900);
    expect(
      upcomingChargeMonthlyCents({
        ...base,
        promo: null,
        discount: { discount_coupon_id: "co_1", discount_duration: "forever" }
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

describe("parseSignupPromoRedemption", () => {
  it("rejects anything that is not a redemption plus its promotion", () => {
    expect(parseSignupPromoRedemption(null)).toBeNull();
    expect(parseSignupPromoRedemption("nope")).toBeNull();
    expect(parseSignupPromoRedemption({ tier: "standard" })).toBeNull();
    expect(
      parseSignupPromoRedemption({ business_id: "biz", created_at: PERIOD_START, tier: "enterprise" })
    ).toBeNull();
    expect(
      parseSignupPromoRedemption({
        business_id: "biz",
        created_at: PERIOD_START,
        tier: "standard",
        billing_period: "weekly"
      })
    ).toBeNull();
    expect(
      parseSignupPromoRedemption({
        business_id: "biz",
        created_at: PERIOD_START,
        tier: "standard",
        billing_period: "monthly"
      })
    ).toBeNull();
    expect(
      parseSignupPromoRedemption({
        business_id: "biz",
        created_at: PERIOD_START,
        tier: "standard",
        billing_period: "monthly",
        promotion: []
      })
    ).toBeNull();
    expect(
      parseSignupPromoRedemption({
        business_id: "biz",
        created_at: PERIOD_START,
        tier: "standard",
        billing_period: "monthly",
        promotion: { duration: "weekly" }
      })
    ).toBeNull();
  });

  it("reads a joined promotion object, an array wrapper, and the alternate embed key", () => {
    const parsed = parseSignupPromoRedemption({
      business_id: "biz",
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
    });
    expect(parsed).toMatchObject({
      business_id: "biz",
      tier: "starter",
      billing_period: "biennial",
      percent_off: 20,
      amount_off_cents: 500,
      duration: "repeating",
      duration_in_months: 3
    });

    const viaAlias = parseSignupPromoRedemption({
      business_id: "biz",
      created_at: PERIOD_START,
      tier: "standard",
      billing_period: "annual",
      promotion: null,
      promotions: { percent_off: "", amount_off_cents: "nope", duration: "once", duration_in_months: 6 }
    });
    expect(viaAlias).toMatchObject({
      percent_off: null,
      amount_off_cents: null,
      duration: "once",
      duration_in_months: null
    });

    const numeric = parseSignupPromoRedemption({
      business_id: "biz",
      created_at: PERIOD_START,
      tier: "standard",
      billing_period: "monthly",
      promotion: { percent_off: Number.NaN, amount_off_cents: 4000, duration: "forever", duration_in_months: 2 }
    });
    expect(numeric).toMatchObject({ percent_off: null, amount_off_cents: 4000, duration_in_months: null });
  });
});

describe("match and attach", () => {
  const sub = { business_id: "biz-1", tier: "standard", billing_period: "monthly" as const };

  it("keeps the newest parseable redemption for the live plan", () => {
    const matched = matchSignupPromo(sub, [
      row({ created_at: "not-a-date", percent_off: 10 }),
      row({ created_at: "2026-01-01T00:00:00Z", percent_off: 15 }),
      row({ created_at: "2026-06-01T00:00:00Z", percent_off: 20 }),
      row({ created_at: "also-bad", percent_off: 90 }),
      row({ business_id: "other", percent_off: 50 }),
      row({ tier: "starter", percent_off: 50 }),
      row({ billing_period: "annual", percent_off: 50 })
    ]);
    expect(matched?.percentOff).toBe(20);

    const olderWinsWhenLaterIsUnparseable = matchSignupPromo(sub, [
      row({ created_at: "2026-06-01T00:00:00Z", percent_off: 20 }),
      row({ created_at: "nope", percent_off: 50 })
    ]);
    expect(olderWinsWhenLaterIsUnparseable?.percentOff).toBe(20);

    const equalDatesKeepTheFirst = matchSignupPromo(sub, [
      row({ created_at: "2026-06-01T00:00:00Z", percent_off: 20 }),
      row({ created_at: "2026-06-01T00:00:00Z", percent_off: 30 })
    ]);
    expect(equalDatesKeepTheFirst?.percentOff).toBe(20);
  });

  it("returns null for a non-promo tier, a missing period, or no matching row", () => {
    expect(matchSignupPromo({ ...sub, tier: "starter" }, [row({ tier: "starter" })])?.tier).toBe(
      "starter"
    );
    expect(matchSignupPromo({ ...sub, tier: "enterprise" }, [row()])).toBeNull();
    expect(matchSignupPromo({ ...sub, billing_period: null }, [row()])).toBeNull();
    expect(matchSignupPromo(sub, [])).toBeNull();
    expect(attachSignupPromos([sub], [])).toEqual([{ ...sub, signup_promo: null }]);
  });
});

describe("listSignupPromoRedemptions and withSignupPromos", () => {
  it("uses the service client when the caller does not inject one", async () => {
    const { client, from } = promoClient({ data: [], error: null });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(client);
    await expect(listSignupPromoRedemptions(["biz-1"])).resolves.toEqual([]);
    expect(from).toHaveBeenCalledWith("promotion_redemptions");
  });

  it("does nothing for an empty id list or an empty subscription list", async () => {
    await expect(listSignupPromoRedemptions([])).resolves.toEqual([]);
    await expect(withSignupPromos([])).resolves.toEqual([]);
  });

  it("parses the rows it can and skips junk", async () => {
    const { client, select, inn } = promoClient({
      data: [
        {
          business_id: "biz-1",
          created_at: PERIOD_START,
          tier: "standard",
          billing_period: "monthly",
          promotion: { percent_off: 20, amount_off_cents: null, duration: "forever", duration_in_months: null }
        },
        { business_id: 12 },
        null
      ],
      error: null
    });
    const parsed = await listSignupPromoRedemptions(["biz-1", "biz-1"], client);
    expect(parsed).toHaveLength(1);
    expect(select).toHaveBeenCalledWith(expect.stringContaining("promotion:promotions"));
    expect(inn).toHaveBeenCalledWith("business_id", ["biz-1", "biz-1"]);
  });

  it("treats a null payload as no redemptions and throws on a read error", async () => {
    const empty = promoClient({ data: null, error: null });
    await expect(listSignupPromoRedemptions(["biz-1"], empty.client)).resolves.toEqual([]);

    const failed = promoClient({ data: null, error: { message: "boom" } });
    await expect(listSignupPromoRedemptions(["biz-1"], failed.client)).rejects.toThrow(
      /listSignupPromoRedemptions: boom/
    );
  });

  it("stamps matches, and prices everyone at list when the read throws", async () => {
    const { client } = promoClient({
      data: [
        {
          business_id: "biz-1",
          created_at: "2026-06-01T00:00:00Z",
          tier: "standard",
          billing_period: "monthly",
          promotion: { percent_off: 20, amount_off_cents: null, duration: "once", duration_in_months: 4 }
        }
      ],
      error: null
    });
    const subs = [
      { business_id: "biz-1", tier: "standard", billing_period: "monthly" as const },
      { business_id: "biz-2", tier: "starter", billing_period: "annual" as const }
    ];
    const stamped = await withSignupPromos(subs, client);
    expect(stamped[0]?.signup_promo).toMatchObject({ percentOff: 20, duration: "once", durationInMonths: null });
    expect(stamped[1]?.signup_promo).toBeNull();

    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const throwing = {
      from: () => {
        throw new Error("db down");
      }
    } as never;
    const failed = await withSignupPromos(subs, throwing);
    expect(failed.every((sub) => sub.signup_promo === null)).toBe(true);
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
