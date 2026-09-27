import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { getBusiness, updateBusinessVpsSizeOverride } from "@/lib/db/businesses";
import { listSubscriptionTiersForBusiness } from "@/lib/db/subscriptions";
import { seedBusiness, serviceDb } from "./harness";

/**
 * `businesses.vps_size_override` against the real schema. The purchase
 * resolver reads this column, and a mocked builder would pass against a
 * column that was never created (docs/AUDIT-2026-08.md, Lesson 1).
 */
describe("businesses.vps_size_override", () => {
  const db = serviceDb();

  it("round-trips through the production writer and reads back on the business", async () => {
    const businessId = await seedBusiness(db, "VPS size override itest");
    const before = await getBusiness(businessId, db);
    expect(before?.vps_size_override ?? null).toBeNull();

    await updateBusinessVpsSizeOverride(businessId, "kvm1", db);
    expect((await getBusiness(businessId, db))?.vps_size_override).toBe("kvm1");

    await updateBusinessVpsSizeOverride(businessId, null, db);
    expect((await getBusiness(businessId, db))?.vps_size_override ?? null).toBeNull();
  });

  it("refuses a size the check constraint does not allow", async () => {
    const businessId = await seedBusiness(db, "VPS size override check itest");
    const { error } = await db
      .from("businesses")
      .update({ vps_size_override: "kvm3" })
      .eq("id", businessId);
    expect(error?.message ?? "").toMatch(/businesses_vps_size_override_check/);
    expect((await getBusiness(businessId, db))?.vps_size_override ?? null).toBeNull();
  });

  it("lists every subscription tier for the business, including a canceled plan", async () => {
    const businessId = await seedBusiness(db, "Subscription tier history itest");
    for (const tier of ["standard", "starter"] as const) {
      const { error } = await db.from("subscriptions").insert({
        id: randomUUID(),
        business_id: businessId,
        tier,
        status: tier === "standard" ? "canceled" : "active",
        stripe_customer_id: "cus_itest",
        stripe_subscription_id: `sub_itest_${tier}`
      });
      if (error) throw new Error(`seed subscription: ${error.message}`);
    }
    const tiers = await listSubscriptionTiersForBusiness(businessId, db);
    expect(tiers.slice().sort()).toEqual(["standard", "starter"].sort());
  });
});
