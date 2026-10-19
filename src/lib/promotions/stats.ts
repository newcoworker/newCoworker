/**
 * Per-promotion redemption stats for the admin page.
 *
 * Counts and discounted cents come from promotion_discount_totals(), a
 * database aggregate, so a page of redemption rows cannot undercount a
 * repeating coupon or a list that grew past the API's default row cap. The
 * redemption list itself is one cursor page, newest first.
 */
import {
  listPromotionDiscountTotals,
  listPromotionRedemptionsPage,
  listPromotions,
  type PromotionDiscountTotal,
  type PromotionRedemptionRow,
  type PromotionRow
} from "@/lib/db/promotions";
import { promotionLifecycle, type PromotionLifecycle } from "./validate";

export type PromotionStats = {
  redemptionCount: number;
  /** What Stripe actually took off, across every paid invoice. */
  totalDiscountedCents: number;
  lastRedeemedAt: string | null;
};

export type PromotionWithStats = PromotionRow & {
  stats: PromotionStats;
  lifecycle: PromotionLifecycle;
  /** The newest page of redemptions, for the per-promotion detail. */
  redemptions: PromotionRedemptionRow[];
  /** Cursor for the next older page, or null when this page is the last. */
  redemptionsNextCursor: string | null;
};

const EMPTY_PROMOTION_STATS: PromotionStats = {
  redemptionCount: 0,
  totalDiscountedCents: 0,
  lastRedeemedAt: null
};

function asCount(value: number | string | null | undefined): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

/** Fold promotion_discount_totals() rows into the admin stats shape. */
function statsFromDiscountTotals(
  rows: PromotionDiscountTotal[]
): Map<string, PromotionStats> {
  const byPromotion = new Map<string, PromotionStats>();
  for (const row of rows) {
    byPromotion.set(row.promotion_id, {
      redemptionCount: asCount(row.redemption_count),
      totalDiscountedCents: asCount(row.total_discounted_cents),
      lastRedeemedAt: row.last_redeemed_at
    });
  }
  return byPromotion;
}

/** The admin table's payload: every promotion with its stats and live status. */
export async function listPromotionsWithStats(now = new Date()): Promise<PromotionWithStats[]> {
  const [promotions, totals] = await Promise.all([
    listPromotions(),
    listPromotionDiscountTotals()
  ]);
  const statsByPromotion = statsFromDiscountTotals(totals);
  const pages = await Promise.all(
    promotions.map((promotion) => listPromotionRedemptionsPage(promotion.id))
  );
  return promotions.map((promotion, index) => {
    const page = pages[index] as (typeof pages)[number];
    const stats = statsByPromotion.get(promotion.id) ?? { ...EMPTY_PROMOTION_STATS };
    return {
      ...promotion,
      stats,
      lifecycle: promotionLifecycle(promotion, stats.redemptionCount, now),
      redemptions: page.rows,
      redemptionsNextCursor: page.nextCursor
    };
  });
}
