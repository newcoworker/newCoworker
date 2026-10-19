import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/promotions", () => ({
  recordPromotionInvoiceDiscount: vi.fn()
}));

import { recordPromotionInvoiceDiscount } from "@/lib/db/promotions";
import {
  invoiceDiscountCents,
  recordPaidInvoicePromotionDiscount
} from "@/lib/promotions/invoice-discount";

const PROMO = "aaaa0000-0000-4000-8000-000000000001";
const BIZ = "cccc0000-0000-4000-8000-000000000001";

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
          total_discount_amounts: [{ amount: 1980 }, { amount: 1980 }]
        },
        subscription: { metadata: { promotionId: ` ${PROMO} `, businessId: ` ${BIZ} ` } },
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
            metadata: { promotionId: PROMO, businessId: "from-invoice" }
          }
        }
      },
      subscription: { metadata: { promotionId: "other", businessId: "from-sub" } },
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

  it("does not write when the invoice is not a promo charge", async () => {
    await expect(
      recordPaidInvoicePromotionDiscount({
        invoice: { id: "  ", total_discount_amounts: [{ amount: 1980 }] },
        subscription: { metadata: { promotionId: PROMO, businessId: BIZ } },
        businessId: BIZ
      })
    ).resolves.toBe(false);
    await expect(
      recordPaidInvoicePromotionDiscount({
        invoice: { id: "in_4", total_discount_amounts: [{ amount: 1980 }] },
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
