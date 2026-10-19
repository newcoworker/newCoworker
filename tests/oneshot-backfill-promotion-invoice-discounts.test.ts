import { describe, expect, it, vi } from "vitest";
import {
  checkoutSubscriptionId,
  discountsForRedemption,
  invoiceDiscountWrites,
  type BackfillStripe
} from "../scripts/oneshot/backfill-promotion-invoice-discounts";

const PROMO = "aaaa0000-0000-4000-8000-000000000001";
const BIZ = "cccc0000-0000-4000-8000-000000000001";

function promoLine(amount: number, couponId = "coupon_promo") {
  return {
    amount,
    discount: {
      id: `di_${couponId}`,
      source: { coupon: { id: couponId, metadata: {} } }
    }
  };
}

describe("backfill promotion invoice discounts", () => {
  it("reads a subscription id off a string or an expanded object", () => {
    expect(checkoutSubscriptionId({ subscription: " sub_1 " })).toBe("sub_1");
    expect(checkoutSubscriptionId({ subscription: { id: " sub_2 " } })).toBe("sub_2");
    expect(checkoutSubscriptionId({ subscription: "  " })).toBeNull();
    expect(checkoutSubscriptionId({ subscription: { id: "" } })).toBeNull();
    expect(checkoutSubscriptionId({ subscription: null })).toBeNull();
    expect(checkoutSubscriptionId({})).toBeNull();
  });

  it("keeps paid discounts and drops the rest, once per invoice", () => {
    const writes = invoiceDiscountWrites(
      [
        {
          id: "in_1",
          status: "paid",
          billing_reason: "subscription_cycle",
          total_discount_amounts: [
            promoLine(1980),
            {
              amount: 5000,
              discount: {
                id: "di_admin",
                source: {
                  coupon: { id: "coupon_admin", metadata: { source: "admin_membership_discount" } }
                }
              }
            }
          ]
        },
        { id: "in_1", status: "paid", total_discount_amounts: [promoLine(1980)] },
        { id: "in_2", status: "paid", amount_discount: 1980 },
        { id: "in_3", status: "paid", total_discount_amounts: [promoLine(1980)] },
        {
          id: "in_create",
          status: "paid",
          billing_reason: "subscription_create",
          total_discount_amounts: [promoLine(1980)]
        },
        {
          id: "in_unresolved",
          status: "paid",
          billing_reason: "subscription_cycle",
          total_discount_amounts: [{ amount: 1980, discount: "di_raw" }]
        },
        { id: "in_draft", status: "draft", amount_discount: 1980 },
        { id: "in_zero", status: "paid", total_discount_amounts: [] },
        { id: "  ", status: "paid", amount_discount: 1980 },
        { status: "paid", amount_discount: 1980 }
      ],
      { promotionId: PROMO, businessId: BIZ }
    );
    expect(writes.map((row) => row.stripeInvoiceId)).toEqual(["in_1", "in_2", "in_3"]);
    expect(writes.reduce((sum, row) => sum + row.amountDiscountedCents, 0)).toBe(5940);
    expect(writes[0]).toEqual({
      promotionId: PROMO,
      businessId: BIZ,
      stripeInvoiceId: "in_1",
      amountDiscountedCents: 1980
    });
  });

  it("pages paid invoices for the checkout subscription", async () => {
    const list = vi.fn().mockImplementation(async (params: { starting_after?: string }) => {
      if (!params.starting_after) {
        return {
          has_more: true,
          data: [
            { id: "in_1", total_discount_amounts: [promoLine(1980)] },
            { id: "in_2", total_discount_amounts: [promoLine(1980)] }
          ]
        };
      }
      return {
        has_more: false,
        data: [{ id: "in_3", amount_discount: 1980 }]
      };
    });
    const stripe: BackfillStripe = {
      checkout: { sessions: { retrieve: vi.fn().mockResolvedValue({ subscription: "sub_1" }) } },
      invoices: { list }
    };
    const writes = await discountsForRedemption(stripe, {
      stripe_session_id: "cs_1",
      promotion_id: PROMO,
      business_id: BIZ
    });
    expect(list).toHaveBeenNthCalledWith(1, {
      subscription: "sub_1",
      status: "paid",
      limit: 100,
      expand: ["data.discounts.source.coupon"]
    });
    expect(list).toHaveBeenNthCalledWith(2, {
      subscription: "sub_1",
      status: "paid",
      limit: 100,
      expand: ["data.discounts.source.coupon"],
      starting_after: "in_2"
    });
    expect(writes.reduce((sum, row) => sum + row.amountDiscountedCents, 0)).toBe(5940);
  });

  it("returns nothing when the session has no subscription", async () => {
    const list = vi.fn();
    const stripe: BackfillStripe = {
      checkout: { sessions: { retrieve: vi.fn().mockResolvedValue({ subscription: null }) } },
      invoices: { list }
    };
    await expect(
      discountsForRedemption(stripe, {
        stripe_session_id: "cs_none",
        promotion_id: PROMO,
        business_id: BIZ
      })
    ).resolves.toEqual([]);
    expect(list).not.toHaveBeenCalled();
  });

  it("stops when Stripe says there is more but the page is empty", async () => {
    const list = vi.fn().mockResolvedValue({ has_more: true, data: [] });
    const stripe: BackfillStripe = {
      checkout: {
        sessions: { retrieve: vi.fn().mockResolvedValue({ subscription: { id: "sub_9" } }) }
      },
      invoices: { list }
    };
    await expect(
      discountsForRedemption(stripe, {
        stripe_session_id: "cs_empty",
        promotion_id: PROMO,
        business_id: BIZ
      })
    ).resolves.toEqual([]);
    expect(list).toHaveBeenCalledTimes(1);
  });
});
