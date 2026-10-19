import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { seedBusiness, serviceDb } from "./harness";

/**
 * promotion_discount_totals() against the real stack.
 *
 * A mock query builder will sum whatever array the test handed it, so it
 * cannot prove the rule this function exists for: every checkout amount is
 * kept, later invoice rows add to it, a second redemption by the same
 * business keeps its own checkout amount, and the invoice id is unique so a
 * redelivered invoice.paid cannot insert twice.
 */

const PROMO_ID = randomUUID();

function asNumber(value: number | string | null): number {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "") return Number(value);
  return 0;
}

async function totals(
  db: SupabaseClient,
  promotionId: string
): Promise<{ count: number; cents: number }> {
  const { data, error } = await db.rpc("promotion_discount_totals");
  if (error) throw new Error(error.message);
  const row = (data as Array<{
    promotion_id: string;
    redemption_count: number | string;
    total_discounted_cents: number | string;
  }> | null)?.find((entry) => entry.promotion_id === promotionId);
  return {
    count: asNumber(row?.redemption_count ?? null),
    cents: asNumber(row?.total_discounted_cents ?? null)
  };
}

describe("promotion invoice discounts", () => {
  let db: SupabaseClient;
  let businessA = "";
  let businessB = "";

  beforeAll(async () => {
    db = serviceDb();
    businessA = await seedBusiness(db, "Promo invoice A");
    businessB = await seedBusiness(db, "Promo invoice B");
    const { error } = await db.from("promotions").insert({
      id: PROMO_ID,
      code: `IT${PROMO_ID.replace(/-/g, "").slice(0, 10).toUpperCase()}`,
      name: "Invoice discount itest",
      percent_off: 20,
      duration: "repeating",
      duration_in_months: 3,
      allowed_tiers: ["starter", "standard"],
      allowed_periods: ["monthly", "annual", "biennial"],
      stripe_coupon_id: `coupon_${PROMO_ID.slice(0, 8)}`,
      stripe_promotion_code_id: `promo_${PROMO_ID.slice(0, 8)}`,
      created_by: "itest@example.com"
    });
    if (error) throw new Error(`seed promotion: ${error.message}`);
  });

  afterAll(async () => {
    if (!db) return;
    await db.from("promotion_invoice_discounts").delete().eq("promotion_id", PROMO_ID);
    await db.from("promotion_redemptions").delete().eq("promotion_id", PROMO_ID);
    await db.from("promotions").delete().eq("id", PROMO_ID);
    if (businessA) await db.from("businesses").delete().eq("id", businessA);
    if (businessB) await db.from("businesses").delete().eq("id", businessB);
  });

  it("adds later invoices on top of every checkout amount", async () => {
    const { error: redemptionError } = await db.from("promotion_redemptions").insert([
      {
        promotion_id: PROMO_ID,
        business_id: businessA,
        tier: "standard",
        billing_period: "monthly",
        stripe_session_id: `cs_a_${PROMO_ID}`,
        amount_discounted_cents: 1980
      },
      {
        promotion_id: PROMO_ID,
        business_id: businessB,
        tier: "standard",
        billing_period: "monthly",
        stripe_session_id: `cs_b_${PROMO_ID}`,
        amount_discounted_cents: 1000
      }
    ]);
    if (redemptionError) throw new Error(redemptionError.message);

    await expect(totals(db, PROMO_ID)).resolves.toEqual({ count: 2, cents: 2980 });

    const invoices = ["in_1", "in_2", "in_3"].map((suffix) => ({
      stripe_invoice_id: `${suffix}_${PROMO_ID}`,
      promotion_id: PROMO_ID,
      business_id: businessA,
      amount_discounted_cents: 1980
    }));
    const { error: firstInvoiceError } = await db
      .from("promotion_invoice_discounts")
      .insert(invoices[0]);
    if (firstInvoiceError) throw new Error(firstInvoiceError.message);

    // One later invoice must not hide A's checkout. 1980 + 1000 + 1980.
    await expect(totals(db, PROMO_ID)).resolves.toEqual({ count: 2, cents: 4960 });

    const { error: restError } = await db
      .from("promotion_invoice_discounts")
      .insert(invoices.slice(1));
    if (restError) throw new Error(restError.message);

    // Both checkouts (2980) plus three later invoices (5940).
    await expect(totals(db, PROMO_ID)).resolves.toEqual({ count: 2, cents: 8920 });

    const { error: secondRedemptionError } = await db.from("promotion_redemptions").insert({
      promotion_id: PROMO_ID,
      business_id: businessA,
      tier: "standard",
      billing_period: "monthly",
      stripe_session_id: `cs_a2_${PROMO_ID}`,
      amount_discounted_cents: 500
    });
    if (secondRedemptionError) throw new Error(secondRedemptionError.message);

    // A second signup by the same business keeps its checkout amount.
    await expect(totals(db, PROMO_ID)).resolves.toEqual({ count: 3, cents: 9420 });

    const { error: duplicate } = await db.from("promotion_invoice_discounts").insert(invoices[0]);
    expect(duplicate?.code).toBe("23505");
    await expect(totals(db, PROMO_ID)).resolves.toEqual({ count: 3, cents: 9420 });

    const { data: ignored, error: upsertError } = await db
      .from("promotion_invoice_discounts")
      .upsert(invoices[0], { onConflict: "stripe_invoice_id", ignoreDuplicates: true })
      .select("stripe_invoice_id");
    expect(upsertError).toBeNull();
    expect(ignored ?? []).toEqual([]);

    const { error: zero } = await db.from("promotion_invoice_discounts").insert({
      stripe_invoice_id: `in_zero_${PROMO_ID}`,
      promotion_id: PROMO_ID,
      business_id: businessA,
      amount_discounted_cents: 0
    });
    expect(zero).not.toBeNull();
    await expect(totals(db, PROMO_ID)).resolves.toEqual({ count: 3, cents: 9420 });
  });
});
