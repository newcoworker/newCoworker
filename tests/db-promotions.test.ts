import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { encodeKeysetCursor, keysetOrFilter } from "@/lib/dashboard/keyset";
import {
  countPromotionRedemptions,
  createPromotion,
  deletePromotion,
  getPromotion,
  getPromotionByCode,
  listPromotionDiscountTotals,
  listPromotionRedemptionsPage,
  listPromotions,
  PROMOTION_REDEMPTIONS_PAGE_SIZE,
  recordPromotionInvoiceDiscount,
  recordPromotionRedemption,
  updatePromotion,
  type PromotionRow
} from "@/lib/db/promotions";

function mockDb(overrides: Record<string, unknown> = {}) {
  return {
    from: vi.fn().mockReturnThis(),
    insert: vi.fn().mockReturnThis(),
    upsert: vi.fn().mockReturnThis(),
    delete: vi.fn().mockReturnThis(),
    update: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    select: vi.fn().mockResolvedValue({ data: [], error: null, count: 0 }),
    order: vi.fn().mockResolvedValue({ data: [], error: null }),
    single: vi.fn().mockResolvedValue({ data: null, error: null }),
    maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
    ...overrides
  };
}

const PROMO: PromotionRow = {
  id: "aaaa0000-0000-4000-8000-000000000001",
  code: "SUMMER20",
  name: "Summer 2026",
  percent_off: 20,
  amount_off_cents: null,
  duration: "once",
  duration_in_months: null,
  allowed_tiers: ["starter", "standard"],
  allowed_periods: ["monthly", "annual", "biennial"],
  starts_at: "2026-07-01T00:00:00Z",
  ends_at: null,
  max_redemptions: null,
  active: true,
  stripe_coupon_id: "coupon_1",
  stripe_promotion_code_id: "promo_1",
  created_by: "admin@test.com",
  created_at: "2026-07-01T00:00:00Z",
  updated_at: "2026-07-01T00:00:00Z"
};

const CREATE_INPUT = {
  code: PROMO.code,
  name: PROMO.name,
  percentOff: 20,
  amountOffCents: null,
  duration: "once" as const,
  durationInMonths: null,
  allowedTiers: PROMO.allowed_tiers,
  allowedPeriods: PROMO.allowed_periods,
  startsAt: PROMO.starts_at,
  endsAt: null,
  maxRedemptions: null,
  active: true,
  stripeCouponId: "coupon_1",
  stripePromotionCodeId: "promo_1",
  createdBy: "admin@test.com"
};

describe("db/promotions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("createPromotion inserts the mapped row and returns it", async () => {
    const select = vi.fn().mockReturnValue({
      single: vi.fn().mockResolvedValue({ data: PROMO, error: null })
    });
    const db = mockDb({ select });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await expect(createPromotion(CREATE_INPUT)).resolves.toEqual(PROMO);
    expect(db.insert).toHaveBeenCalledWith({
      code: "SUMMER20",
      name: "Summer 2026",
      percent_off: 20,
      amount_off_cents: null,
      duration: "once",
      duration_in_months: null,
      allowed_tiers: ["starter", "standard"],
      allowed_periods: ["monthly", "annual", "biennial"],
      starts_at: PROMO.starts_at,
      ends_at: null,
      max_redemptions: null,
      active: true,
      stripe_coupon_id: "coupon_1",
      stripe_promotion_code_id: "promo_1",
      created_by: "admin@test.com"
    });
  });

  it("createPromotion surfaces a DB error", async () => {
    const select = vi.fn().mockReturnValue({
      single: vi.fn().mockResolvedValue({ data: null, error: { message: "duplicate code" } })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(mockDb({ select }) as never);
    await expect(createPromotion(CREATE_INPUT)).rejects.toThrow("createPromotion: duplicate code");
  });

  it("listPromotions returns rows newest first", async () => {
    const select = vi.fn().mockReturnValue({
      order: vi.fn().mockResolvedValue({ data: [PROMO], error: null })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(mockDb({ select }) as never);
    await expect(listPromotions()).resolves.toEqual([PROMO]);
  });

  it("listPromotions defaults a null payload to an empty list", async () => {
    const select = vi.fn().mockReturnValue({
      order: vi.fn().mockResolvedValue({ data: null, error: null })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(mockDb({ select }) as never);
    await expect(listPromotions()).resolves.toEqual([]);
  });

  it("listPromotions surfaces a DB error", async () => {
    const select = vi.fn().mockReturnValue({
      order: vi.fn().mockResolvedValue({ data: null, error: { message: "boom" } })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(mockDb({ select }) as never);
    await expect(listPromotions()).rejects.toThrow("listPromotions: boom");
  });

  it("getPromotion returns the row and null when missing", async () => {
    const found = mockDb({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({ data: PROMO, error: null })
        })
      })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(found as never);
    await expect(getPromotion(PROMO.id)).resolves.toEqual(PROMO);

    const missing = mockDb({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null })
        })
      })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(missing as never);
    await expect(getPromotion(PROMO.id)).resolves.toBeNull();
  });

  it("getPromotion surfaces a DB error", async () => {
    const db = mockDb({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({ data: null, error: { message: "nope" } })
        })
      })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    await expect(getPromotion(PROMO.id)).rejects.toThrow("getPromotion: nope");
  });

  it("getPromotionByCode matches the stored uppercase code", async () => {
    const eq = vi.fn().mockReturnValue({
      maybeSingle: vi.fn().mockResolvedValue({ data: PROMO, error: null })
    });
    const db = mockDb({ select: vi.fn().mockReturnValue({ eq }) });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    await expect(getPromotionByCode("SUMMER20")).resolves.toEqual(PROMO);
    expect(eq).toHaveBeenCalledWith("code", "SUMMER20");
  });

  it("getPromotionByCode returns null when the code is unknown", async () => {
    const db = mockDb({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null })
        })
      })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    await expect(getPromotionByCode("NOPE")).resolves.toBeNull();
  });

  it("getPromotionByCode surfaces a DB error", async () => {
    const db = mockDb({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({ data: null, error: { message: "down" } })
        })
      })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    await expect(getPromotionByCode("SUMMER20")).rejects.toThrow("getPromotionByCode: down");
  });

  it("updatePromotion maps every editable field and stamps updated_at", async () => {
    const update = vi.fn().mockReturnValue({
      eq: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({ data: PROMO, error: null })
        })
      })
    });
    const db = mockDb({ update });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await expect(
      updatePromotion(PROMO.id, {
        name: "Renamed",
        percentOff: null,
        amountOffCents: 2500,
        duration: "repeating",
        durationInMonths: 3,
        allowedTiers: ["standard"],
        allowedPeriods: ["biennial"],
        startsAt: "2026-08-01T00:00:00Z",
        endsAt: "2026-09-01T00:00:00Z",
        maxRedemptions: 50,
        active: false,
        stripeCouponId: "coupon_2",
        stripePromotionCodeId: "promo_2"
      })
    ).resolves.toEqual(PROMO);

    const payload = update.mock.calls[0][0] as Record<string, unknown>;
    expect(payload).toMatchObject({
      name: "Renamed",
      percent_off: null,
      amount_off_cents: 2500,
      duration: "repeating",
      duration_in_months: 3,
      allowed_tiers: ["standard"],
      allowed_periods: ["biennial"],
      starts_at: "2026-08-01T00:00:00Z",
      ends_at: "2026-09-01T00:00:00Z",
      max_redemptions: 50,
      active: false,
      stripe_coupon_id: "coupon_2",
      stripe_promotion_code_id: "promo_2"
    });
    expect(typeof payload.updated_at).toBe("string");
  });

  it("updatePromotion writes only updated_at for an empty patch and returns null when the id is unknown", async () => {
    const update = vi.fn().mockReturnValue({
      eq: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null })
        })
      })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(mockDb({ update }) as never);
    await expect(updatePromotion(PROMO.id, {})).resolves.toBeNull();
    expect(Object.keys(update.mock.calls[0][0] as object)).toEqual(["updated_at"]);
  });

  it("updatePromotion surfaces a DB error", async () => {
    const update = vi.fn().mockReturnValue({
      eq: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({ data: null, error: { message: "locked" } })
        })
      })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(mockDb({ update }) as never);
    await expect(updatePromotion(PROMO.id, { active: true })).rejects.toThrow(
      "updatePromotion: locked"
    );
  });

  it("deletePromotion reports whether a row was removed", async () => {
    const deleted = mockDb({
      delete: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          select: vi.fn().mockResolvedValue({ data: [{ id: PROMO.id }], error: null })
        })
      })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(deleted as never);
    await expect(deletePromotion(PROMO.id)).resolves.toBe(true);

    const nothing = mockDb({
      delete: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          select: vi.fn().mockResolvedValue({ data: null, error: null })
        })
      })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(nothing as never);
    await expect(deletePromotion(PROMO.id)).resolves.toBe(false);
  });

  it("deletePromotion surfaces the restrict violation as an error", async () => {
    const db = mockDb({
      delete: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          select: vi
            .fn()
            .mockResolvedValue({ data: null, error: { message: "foreign key violation" } })
        })
      })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    await expect(deletePromotion(PROMO.id)).rejects.toThrow(
      "deletePromotion: foreign key violation"
    );
  });

  const REDEMPTION = {
    id: "bbbb0000-0000-4000-8000-000000000001",
    promotion_id: PROMO.id,
    business_id: "cccc0000-0000-4000-8000-000000000001",
    tier: "standard" as const,
    billing_period: "biennial" as const,
    stripe_session_id: "cs_1",
    amount_discounted_cents: 47520,
    created_at: "2026-07-20T00:00:00Z"
  };

  function redemptionPageClient(result: { data: unknown; error: { message: string } | null }) {
    const limit = vi.fn().mockResolvedValue(result);
    const order = vi.fn();
    const or = vi.fn();
    const eq = vi.fn();
    const select = vi.fn();
    const query = { select, eq, or, order, limit };
    select.mockReturnValue(query);
    eq.mockReturnValue(query);
    or.mockReturnValue(query);
    order.mockReturnValue(query);
    const from = vi.fn().mockReturnValue(query);
    return { client: { from } as never, limit, or, eq };
  }

  it("listPromotionRedemptionsPage returns one page and a cursor when another row remains", async () => {
    const older = { ...REDEMPTION, id: "bbbb0000-0000-4000-8000-000000000002" };
    const { client, limit, eq, or } = redemptionPageClient({
      data: [REDEMPTION, older],
      error: null
    });
    await expect(
      listPromotionRedemptionsPage(PROMO.id, { limit: 1, client })
    ).resolves.toEqual({
      rows: [REDEMPTION],
      nextCursor: encodeKeysetCursor(REDEMPTION.created_at, REDEMPTION.id)
    });
    expect(eq).toHaveBeenCalledWith("promotion_id", PROMO.id);
    expect(or).not.toHaveBeenCalled();
    expect(limit).toHaveBeenCalledWith(2);
  });

  it("listPromotionRedemptionsPage continues after a cursor and clamps the page size", async () => {
    const cursor = encodeKeysetCursor(REDEMPTION.created_at, REDEMPTION.id);
    const continued = redemptionPageClient({ data: [], error: null });
    await listPromotionRedemptionsPage(PROMO.id, { cursor, limit: 0, client: continued.client });
    expect(continued.or).toHaveBeenCalledWith(
      keysetOrFilter("created_at", { at: REDEMPTION.created_at, id: REDEMPTION.id }, "desc")
    );
    expect(continued.limit).toHaveBeenCalledWith(2);

    const capped = redemptionPageClient({ data: null, error: null });
    await expect(
      listPromotionRedemptionsPage(PROMO.id, { cursor: "not-a-cursor", limit: 1000, client: capped.client })
    ).resolves.toEqual({ rows: [], nextCursor: null });
    expect(capped.or).not.toHaveBeenCalled();
    expect(capped.limit).toHaveBeenCalledWith(101);
  });

  it("listPromotionRedemptionsPage uses the default page size and surfaces a DB error", async () => {
    const ok = redemptionPageClient({ data: [REDEMPTION], error: null });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(ok.client);
    await expect(listPromotionRedemptionsPage(PROMO.id)).resolves.toEqual({
      rows: [REDEMPTION],
      nextCursor: null
    });
    expect(ok.limit).toHaveBeenCalledWith(PROMOTION_REDEMPTIONS_PAGE_SIZE + 1);

    const failing = redemptionPageClient({ data: null, error: { message: "bad" } });
    await expect(
      listPromotionRedemptionsPage(PROMO.id, { client: failing.client })
    ).rejects.toThrow("listPromotionRedemptionsPage: bad");
  });

  it("listPromotionDiscountTotals reads the aggregate and defaults a null payload", async () => {
    const row = {
      promotion_id: PROMO.id,
      redemption_count: "1",
      total_discounted_cents: "5940",
      last_redeemed_at: REDEMPTION.created_at
    };
    const rpc = vi.fn().mockResolvedValue({ data: [row], error: null });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue({ rpc } as never);
    await expect(listPromotionDiscountTotals()).resolves.toEqual([row]);
    expect(rpc).toHaveBeenCalledWith("promotion_discount_totals");

    const empty = vi.fn().mockResolvedValue({ data: null, error: null });
    await expect(listPromotionDiscountTotals({ rpc: empty } as never)).resolves.toEqual([]);
    expect(createSupabaseServiceClient).toHaveBeenCalledTimes(1);
  });

  it("listPromotionDiscountTotals surfaces a DB error", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: null, error: { message: "missing function" } });
    await expect(listPromotionDiscountTotals({ rpc } as never)).rejects.toThrow(
      "listPromotionDiscountTotals: missing function"
    );
  });

  it("recordPromotionInvoiceDiscount upserts on the invoice id and skips a non-positive amount", async () => {
    const select = vi.fn().mockResolvedValue({
      data: [{ stripe_invoice_id: "in_1" }],
      error: null
    });
    const upsert = vi.fn().mockReturnValue({ select });
    const from = vi.fn().mockReturnValue({ upsert });
    await expect(
      recordPromotionInvoiceDiscount(
        {
          promotionId: PROMO.id,
          businessId: REDEMPTION.business_id,
          stripeInvoiceId: "in_1",
          amountDiscountedCents: 1980
        },
        { from } as never
      )
    ).resolves.toBe(true);
    expect(from).toHaveBeenCalledWith("promotion_invoice_discounts");
    expect(upsert).toHaveBeenCalledWith(
      {
        stripe_invoice_id: "in_1",
        promotion_id: PROMO.id,
        business_id: REDEMPTION.business_id,
        amount_discounted_cents: 1980
      },
      { onConflict: "stripe_invoice_id", ignoreDuplicates: true }
    );
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();

    await expect(
      recordPromotionInvoiceDiscount({
        promotionId: PROMO.id,
        businessId: REDEMPTION.business_id,
        stripeInvoiceId: "in_0",
        amountDiscountedCents: 0
      })
    ).resolves.toBe(false);
    await expect(
      recordPromotionInvoiceDiscount({
        promotionId: PROMO.id,
        businessId: REDEMPTION.business_id,
        stripeInvoiceId: "in_neg",
        amountDiscountedCents: -1
      })
    ).resolves.toBe(false);
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
  });

  it("recordPromotionInvoiceDiscount reports a duplicate and a DB error", async () => {
    const duplicate = vi.fn().mockReturnValue({
      select: vi.fn().mockResolvedValue({ data: null, error: null })
    });
    await expect(
      recordPromotionInvoiceDiscount(
        {
          promotionId: PROMO.id,
          businessId: REDEMPTION.business_id,
          stripeInvoiceId: "in_1",
          amountDiscountedCents: 1980
        },
        { from: vi.fn().mockReturnValue({ upsert: duplicate }) } as never
      )
    ).resolves.toBe(false);

    const empty = vi.fn().mockReturnValue({
      select: vi.fn().mockResolvedValue({ data: [], error: null })
    });
    await expect(
      recordPromotionInvoiceDiscount(
        {
          promotionId: PROMO.id,
          businessId: REDEMPTION.business_id,
          stripeInvoiceId: "in_1",
          amountDiscountedCents: 1980
        },
        { from: vi.fn().mockReturnValue({ upsert: empty }) } as never
      )
    ).resolves.toBe(false);

    const failing = vi.fn().mockReturnValue({
      select: vi.fn().mockResolvedValue({ data: null, error: { message: "no grant" } })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue({
      from: vi.fn().mockReturnValue({ upsert: failing })
    } as never);
    await expect(
      recordPromotionInvoiceDiscount({
        promotionId: PROMO.id,
        businessId: REDEMPTION.business_id,
        stripeInvoiceId: "in_2",
        amountDiscountedCents: 1980
      })
    ).rejects.toThrow("recordPromotionInvoiceDiscount: no grant");
  });

  it("countPromotionRedemptions returns the head count, defaulting null to zero", async () => {
    const counted = mockDb({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockResolvedValue({ count: 4, error: null })
      })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(counted as never);
    await expect(countPromotionRedemptions(PROMO.id)).resolves.toBe(4);

    const nullCount = mockDb({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockResolvedValue({ count: null, error: null })
      })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(nullCount as never);
    await expect(countPromotionRedemptions(PROMO.id)).resolves.toBe(0);
  });

  it("countPromotionRedemptions surfaces a DB error", async () => {
    const db = mockDb({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockResolvedValue({ count: null, error: { message: "timeout" } })
      })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    await expect(countPromotionRedemptions(PROMO.id)).rejects.toThrow(
      "countPromotionRedemptions: timeout"
    );
  });

  it("recordPromotionRedemption upserts on the session id and reports a fresh insert", async () => {
    const upsert = vi.fn().mockReturnValue({
      select: vi.fn().mockResolvedValue({ data: [{ id: REDEMPTION.id }], error: null })
    });
    const db = mockDb({ upsert });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await expect(
      recordPromotionRedemption({
        promotionId: PROMO.id,
        businessId: REDEMPTION.business_id,
        tier: "standard",
        billingPeriod: "biennial",
        stripeSessionId: "cs_1",
        amountDiscountedCents: 47520
      })
    ).resolves.toBe(true);
    expect(upsert).toHaveBeenCalledWith(
      {
        promotion_id: PROMO.id,
        business_id: REDEMPTION.business_id,
        tier: "standard",
        billing_period: "biennial",
        stripe_session_id: "cs_1",
        amount_discounted_cents: 47520
      },
      { onConflict: "stripe_session_id", ignoreDuplicates: true }
    );
  });

  it("recordPromotionRedemption reports false when the retry hit the unique index", async () => {
    const db = mockDb({
      upsert: vi.fn().mockReturnValue({
        select: vi.fn().mockResolvedValue({ data: null, error: null })
      })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    await expect(
      recordPromotionRedemption({
        promotionId: PROMO.id,
        businessId: REDEMPTION.business_id,
        tier: "starter",
        billingPeriod: "monthly",
        stripeSessionId: "cs_1",
        amountDiscountedCents: 0
      })
    ).resolves.toBe(false);
  });

  it("recordPromotionRedemption surfaces a DB error", async () => {
    const db = mockDb({
      upsert: vi.fn().mockReturnValue({
        select: vi.fn().mockResolvedValue({ data: null, error: { message: "no grant" } })
      })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    await expect(
      recordPromotionRedemption({
        promotionId: PROMO.id,
        businessId: REDEMPTION.business_id,
        tier: "starter",
        billingPeriod: "monthly",
        stripeSessionId: "cs_2",
        amountDiscountedCents: 0
      })
    ).rejects.toThrow("recordPromotionRedemption: no grant");
  });

  it("every accessor accepts an injected client instead of building one", async () => {
    const injected = mockDb({
      select: vi.fn().mockReturnValue({
        order: vi.fn().mockResolvedValue({ data: [PROMO], error: null })
      })
    });
    await expect(listPromotions(injected as never)).resolves.toEqual([PROMO]);
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
  });
});
