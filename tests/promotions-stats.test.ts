import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/db/promotions", () => ({
  listPromotions: vi.fn(),
  listPromotionDiscountTotals: vi.fn(),
  listPromotionRedemptionsPage: vi.fn()
}));

import {
  listPromotionDiscountTotals,
  listPromotionRedemptionsPage,
  listPromotions
} from "@/lib/db/promotions";
import type { PromotionRow } from "@/lib/db/promotions";
import { listPromotionsWithStats } from "@/lib/promotions/stats";

const PROMO_A = "aaaa0000-0000-4000-8000-000000000001";
const PROMO_B = "aaaa0000-0000-4000-8000-000000000002";
const PROMO_C = "aaaa0000-0000-4000-8000-000000000003";
const PROMO_D = "aaaa0000-0000-4000-8000-000000000004";
const PROMO_E = "aaaa0000-0000-4000-8000-000000000005";

function promo(id: string, overrides: Partial<PromotionRow> = {}): PromotionRow {
  return {
    id,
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
    updated_at: "2026-07-01T00:00:00Z",
    ...overrides
  };
}

describe("promotions/stats", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(listPromotionRedemptionsPage).mockResolvedValue({ rows: [], nextCursor: null });
    vi.mocked(listPromotionDiscountTotals).mockResolvedValue([]);
  });

  describe("listPromotionsWithStats", () => {
    it("reads counts from the database aggregate, including bigint strings", async () => {
      vi.mocked(listPromotions).mockResolvedValue([
        promo(PROMO_A),
        promo(PROMO_B, { active: false }),
        promo(PROMO_C),
        promo(PROMO_D),
        promo(PROMO_E)
      ]);
      vi.mocked(listPromotionDiscountTotals).mockResolvedValue([
        {
          promotion_id: PROMO_A,
          redemption_count: "2",
          total_discounted_cents: "5940",
          last_redeemed_at: "2026-08-01T00:00:00Z"
        },
        {
          promotion_id: PROMO_B,
          redemption_count: Number.NaN,
          total_discounted_cents: "  ",
          last_redeemed_at: null
        },
        {
          promotion_id: PROMO_C,
          redemption_count: 1,
          total_discounted_cents: 1980,
          last_redeemed_at: null
        }
      ]);
      vi.mocked(listPromotionRedemptionsPage).mockImplementation(async (promotionId) => {
        if (promotionId === PROMO_A) {
          return {
            rows: [
              {
                id: "r1",
                promotion_id: PROMO_A,
                business_id: "cccc0000-0000-4000-8000-000000000001",
                tier: "standard",
                billing_period: "monthly",
                stripe_session_id: "cs_1",
                amount_discounted_cents: 1980,
                created_at: "2026-07-20T00:00:00Z"
              }
            ],
            nextCursor: "2026-07-20T00:00:00Z|r1"
          };
        }
        return { rows: [], nextCursor: null };
      });

      const rows = await listPromotionsWithStats(new Date("2026-07-25T00:00:00Z"));
      expect(rows[0].stats).toEqual({
        redemptionCount: 2,
        totalDiscountedCents: 5940,
        lastRedeemedAt: "2026-08-01T00:00:00Z"
      });
      expect(rows[0].lifecycle).toBe("active");
      expect(rows[0].redemptions).toHaveLength(1);
      expect(rows[0].redemptionsNextCursor).toBe("2026-07-20T00:00:00Z|r1");
      expect(rows[1].stats).toEqual({
        redemptionCount: 0,
        totalDiscountedCents: 0,
        lastRedeemedAt: null
      });
      expect(rows[1].lifecycle).toBe("off");
      expect(rows[2].stats).toEqual({
        redemptionCount: 1,
        totalDiscountedCents: 1980,
        lastRedeemedAt: null
      });
      // A promotion with no totals row gets its own empty stats object.
      expect(rows[3].stats).toEqual({
        redemptionCount: 0,
        totalDiscountedCents: 0,
        lastRedeemedAt: null
      });
      expect(rows[4].stats).toEqual(rows[3].stats);
      expect(rows[3].stats).not.toBe(rows[4].stats);
    });

    it("treats a non-numeric count string as zero", async () => {
      vi.mocked(listPromotions).mockResolvedValue([promo(PROMO_A)]);
      vi.mocked(listPromotionDiscountTotals).mockResolvedValue([
        {
          promotion_id: PROMO_A,
          redemption_count: "nope",
          total_discounted_cents: null as unknown as number,
          last_redeemed_at: null
        }
      ]);
      const rows = await listPromotionsWithStats(new Date("2026-07-25T00:00:00Z"));
      expect(rows[0].stats.redemptionCount).toBe(0);
      expect(rows[0].stats.totalDiscountedCents).toBe(0);
    });

    it("defaults the clock to now", async () => {
      vi.mocked(listPromotions).mockResolvedValue([
        promo(PROMO_A, { ends_at: "2020-01-01T00:00:00Z" })
      ]);
      const rows = await listPromotionsWithStats();
      expect(rows[0].lifecycle).toBe("expired");
    });
  });
});
