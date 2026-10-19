import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/promotions", () => ({
  recordPromotionInvoiceDiscount: vi.fn()
}));

import { recordPromotionInvoiceDiscount } from "@/lib/db/promotions";
import {
  invoiceDiscountCents,
  invoiceDiscountsNeedExpand,
  promoDiscountCents,
  recordPaidInvoicePromotionDiscount
} from "@/lib/promotions/invoice-discount";

const PROMO = "aaaa0000-0000-4000-8000-000000000001";
const BIZ = "cccc0000-0000-4000-8000-000000000001";
const COUPON = "coupon_promo";

function promoLine(amount: number, couponId = COUPON) {
  return {
    amount,
    discount: {
      id: `di_${couponId}`,
      source: { coupon: { id: couponId, metadata: { source: "signup_promo" } } }
    }
  };
}

function adminLine(amount: number) {
  return {
    amount,
    discount: {
      id: "di_admin",
      source: {
        coupon: { id: "coupon_admin", metadata: { source: "admin_membership_discount" } }
      }
    }
  };
}

describe("invoice discount cents", () => {
  it("sums a present total_discount_amounts array and ignores non-positive rows", () => {
    expect(
      invoiceDiscountCents({
        total_discount_amounts: [
          { amount: 1980 },
          { amount: 0 },
          { amount: -5 },
          { amount: Number.NaN },
          { amount: 10.9 },
          {}
        ],
        amount_discount: 99999
      })
    ).toBe(1990);
  });

  it("treats an empty array as zero even when the legacy field is set", () => {
    expect(
      invoiceDiscountCents({ total_discount_amounts: [], amount_discount: 1980 })
    ).toBe(0);
  });

  it("falls back to amount_discount when the array is absent", () => {
    expect(invoiceDiscountCents({ amount_discount: 1980.8 })).toBe(1980);
    expect(invoiceDiscountCents({ amount_discount: 0 })).toBe(0);
    expect(invoiceDiscountCents({ amount_discount: Number.NaN })).toBe(0);
    expect(invoiceDiscountCents({})).toBe(0);
  });
});

describe("promo discount cents", () => {
  it("keeps the legacy total when the per-line array is absent", () => {
    expect(promoDiscountCents({ amount_discount: 1980 }, COUPON)).toBe(1980);
    expect(promoDiscountCents({ amount_discount: 0 }, null)).toBe(0);
  });

  it("counts only the checkout coupon and drops an operator comp", () => {
    expect(
      promoDiscountCents(
        {
          total_discount_amounts: [promoLine(1980), adminLine(5000), promoLine(700, "coupon_other")],
          discounts: []
        },
        COUPON
      )
    ).toBe(1980);
  });

  it("counts any non-admin coupon when checkout did not stamp a coupon id", () => {
    expect(
      promoDiscountCents(
        {
          total_discount_amounts: [
            promoLine(1980),
            adminLine(500),
            { amount: 10.9, discount: { source: { coupon: { metadata: {} } } } },
            { amount: 0, discount: promoLine(1).discount },
            { amount: Number.NaN },
            { amount: -3 },
            {}
          ]
        },
        "  "
      )
    ).toBe(1990);
  });

  it("resolves a discount id through the expanded discounts list", () => {
    expect(
      promoDiscountCents(
        {
          total_discount_amounts: [
            { amount: 1980, discount: " di_1 " },
            { amount: 100, discount: { id: "di_partial", source: { coupon: "coupon_promo" } } }
          ],
          discounts: [
            undefined as never,
            "di_skip",
            { id: "other", source: { coupon: { id: "nope", metadata: {} } } },
            {
              id: " di_1 ",
              source: { coupon: { id: ` ${COUPON} `, metadata: {} } }
            },
            { id: "di_partial", source: { coupon: { id: COUPON, metadata: {} } } }
          ]
        },
        COUPON
      )
    ).toBe(2080);
  });

  it("does not guess a coupon that is still only an id", () => {
    expect(
      promoDiscountCents(
        {
          total_discount_amounts: [
            { amount: 1980, discount: "di_raw" },
            { amount: 1980, discount: { id: "di_2", source: { coupon: "coupon_promo" } } },
            { amount: 1980, discount: null }
          ],
          discounts: [{ id: "di_2", source: { coupon: "coupon_promo" } }, { id: "other" }]
        },
        null
      )
    ).toBe(0);
    expect(
      promoDiscountCents(
        { total_discount_amounts: [{ amount: 1980, discount: "di_raw" }] },
        null
      )
    ).toBe(0);
  });

  it("skips a resolved coupon that is not the stamped promo coupon", () => {
    expect(
      promoDiscountCents(
        {
          total_discount_amounts: [
            promoLine(1980, "coupon_other"),
            { amount: 400, discount: { source: { coupon: { metadata: {} } } } }
          ]
        },
        COUPON
      )
    ).toBe(0);
  });
});

describe("invoice discount expansion", () => {
  it("asks for expansion only while a referenced coupon is still an id", () => {
    expect(invoiceDiscountsNeedExpand({ amount_discount: 1980 })).toBe(false);
    expect(invoiceDiscountsNeedExpand({ total_discount_amounts: [] })).toBe(false);
    expect(
      invoiceDiscountsNeedExpand({ total_discount_amounts: [promoLine(1980)] })
    ).toBe(false);
    expect(
      invoiceDiscountsNeedExpand({
        total_discount_amounts: [{ amount: 1980, discount: "di_1" }]
      })
    ).toBe(true);
    expect(
      invoiceDiscountsNeedExpand({
        total_discount_amounts: [{ amount: 1980, discount: { source: { coupon: "coupon_promo" } } }]
      })
    ).toBe(true);
    expect(
      invoiceDiscountsNeedExpand({
        total_discount_amounts: [
          { amount: 1980, discount: "  " },
          { amount: 1980, discount: { source: { coupon: "  " } } },
          { amount: 1980, discount: null },
          { amount: 1980, discount: {} }
        ]
      })
    ).toBe(false);
    expect(
      invoiceDiscountsNeedExpand({
        total_discount_amounts: [{ amount: 1980, discount: "di_1" }],
        discounts: [{ id: "di_1", source: { coupon: { id: COUPON, metadata: {} } } }]
      })
    ).toBe(false);
  });
});

describe("recordPaidInvoicePromotionDiscount", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(recordPromotionInvoiceDiscount).mockResolvedValue(true);
  });

  it("files the invoice using subscription metadata when the invoice has none", async () => {
    await expect(
      recordPaidInvoicePromotionDiscount({
        invoice: {
          id: " in_1 ",
          billing_reason: "subscription_cycle",
          total_discount_amounts: [promoLine(1980), promoLine(1980)]
        },
        subscription: {
          metadata: {
            promotionId: ` ${PROMO} `,
            promotionCouponId: ` ${COUPON} `,
            businessId: ` ${BIZ} `
          }
        },
        businessId: null
      })
    ).resolves.toBe(true);
    expect(recordPromotionInvoiceDiscount).toHaveBeenCalledWith({
      promotionId: PROMO,
      businessId: BIZ,
      stripeInvoiceId: "in_1",
      amountDiscountedCents: 3960
    });
  });

  it("prefers invoice metadata and the local business id", async () => {
    await recordPaidInvoicePromotionDiscount({
      invoice: {
        id: "in_2",
        amount_discount: 1980,
        parent: {
          subscription_details: {
            metadata: {
              promotionId: PROMO,
              promotionCouponId: "from-invoice",
              businessId: "from-invoice"
            }
          }
        }
      },
      subscription: {
        metadata: {
          promotionId: "other",
          promotionCouponId: "from-sub",
          businessId: "from-sub"
        }
      },
      businessId: ` ${BIZ} `
    });
    expect(recordPromotionInvoiceDiscount).toHaveBeenCalledWith({
      promotionId: PROMO,
      businessId: BIZ,
      stripeInvoiceId: "in_2",
      amountDiscountedCents: 1980
    });
  });

  it("uses invoice business metadata when the local row is missing", async () => {
    await recordPaidInvoicePromotionDiscount({
      invoice: {
        id: "in_3",
        amount_discount: 500,
        parent: { subscription_details: { metadata: { businessId: " from-invoice " } } }
      },
      subscription: { metadata: { promotionId: PROMO, businessId: "from-sub" } },
      businessId: "  "
    });
    expect(recordPromotionInvoiceDiscount).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: "from-invoice", promotionId: PROMO })
    );
  });

  it("does not file the checkout invoice or an operator comp", async () => {
    await expect(
      recordPaidInvoicePromotionDiscount({
        invoice: {
          id: "in_create",
          billing_reason: "subscription_create",
          total_discount_amounts: [promoLine(1980)],
          parent: { subscription_details: { metadata: { promotionId: PROMO } } }
        },
        subscription: { metadata: { businessId: BIZ, promotionCouponId: COUPON } },
        businessId: BIZ
      })
    ).resolves.toBe(false);
    await expect(
      recordPaidInvoicePromotionDiscount({
        invoice: {
          id: "in_admin",
          billing_reason: "subscription_cycle",
          total_discount_amounts: [adminLine(5000), promoLine(1980, "coupon_other")],
          parent: {
            subscription_details: {
              metadata: { promotionId: PROMO, promotionCouponId: COUPON }
            }
          }
        },
        subscription: null,
        businessId: BIZ
      })
    ).resolves.toBe(false);
    expect(recordPromotionInvoiceDiscount).not.toHaveBeenCalled();
  });

  it("does not write when the invoice is not a promo charge", async () => {
    await expect(
      recordPaidInvoicePromotionDiscount({
        invoice: { id: "  ", total_discount_amounts: [promoLine(1980)] },
        subscription: { metadata: { promotionId: PROMO, businessId: BIZ, promotionCouponId: COUPON } },
        businessId: BIZ
      })
    ).resolves.toBe(false);
    await expect(
      recordPaidInvoicePromotionDiscount({
        invoice: { id: "in_4", total_discount_amounts: [promoLine(1980)] },
        subscription: { metadata: { businessId: BIZ } },
        businessId: BIZ
      })
    ).resolves.toBe(false);
    await expect(
      recordPaidInvoicePromotionDiscount({
        invoice: { id: "in_5", total_discount_amounts: [] },
        subscription: { metadata: { promotionId: PROMO } },
        businessId: BIZ
      })
    ).resolves.toBe(false);
    await expect(
      recordPaidInvoicePromotionDiscount({
        invoice: { id: "in_6", amount_discount: 1980 },
        subscription: null,
        businessId: null
      })
    ).resolves.toBe(false);
    await expect(
      recordPaidInvoicePromotionDiscount({
        invoice: { id: "in_nobiz", amount_discount: 1980 },
        subscription: { metadata: { promotionId: PROMO } },
        businessId: null
      })
    ).resolves.toBe(false);
    expect(recordPromotionInvoiceDiscount).not.toHaveBeenCalled();
  });

  it("returns false when the insert was a duplicate", async () => {
    vi.mocked(recordPromotionInvoiceDiscount).mockResolvedValue(false);
    await expect(
      recordPaidInvoicePromotionDiscount({
        invoice: { id: "in_1", amount_discount: 1980 },
        subscription: { metadata: { promotionId: PROMO, businessId: BIZ } },
        businessId: null
      })
    ).resolves.toBe(false);
  });
});
