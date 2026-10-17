import { describe, expect, it } from "vitest";
import { formatVpsCatalogPrice, previewVpsSizeMigration, type MigratePreviewInput } from "@/lib/vps/migrate-preview";

function input(partial: Partial<MigratePreviewInput> = {}): MigratePreviewInput {
  return {
    name: "Acme",
    id: "11111111-1111-4111-8111-111111111111",
    tier: "standard",
    vpsSize: "kvm2",
    vpsProvider: "hostinger",
    residencyMode: "supabase",
    targetSize: "kvm4",
    sharedSummary: null,
    priceLabel: "$10.00/month",
    ...partial
  };
}

describe("previewVpsSizeMigration", () => {
  it("refuses a non-Hostinger box, a bad tier, a bad size, residency, and a shared box", () => {
    expect(previewVpsSizeMigration(input({ vpsProvider: "byo" }))).toMatch(/Hostinger-only/);
    expect(previewVpsSizeMigration(input({ tier: "free" }))).toMatch(/not a recognized tier/);
    expect(previewVpsSizeMigration(input({ targetSize: "huge" }))).toMatch(/kvm1, kvm2, kvm4, or kvm8/);
    expect(previewVpsSizeMigration(input({ residencyMode: "vps" }))).toMatch(/strand the box datastore/);
    expect(previewVpsSizeMigration(input({ sharedSummary: "HQ is shared." }))).toMatch(/shared-box-ack/);
  });

  it("treats a missing provider and residency as the Hostinger default", () => {
    const text = previewVpsSizeMigration(input({ vpsProvider: null, residencyMode: null, vpsSize: null, tier: "starter", targetSize: "kvm4" }));
    expect(text).toContain("kvm2 -> kvm4");
  });

  it("refuses a same-size purchase and prints a priced plan", () => {
    expect(previewVpsSizeMigration(input({ targetSize: "kvm2" }))).toMatch(/already kvm2/);
    expect(previewVpsSizeMigration(input({ targetSize: "kvm2" }))).toMatch(/adopt-vm/);
    const priced = previewVpsSizeMigration(input());
    expect(priced).toContain("$10.00/month");
    expect(priced).toContain("dry-run only");
    const unpriced = previewVpsSizeMigration(input({ priceLabel: null, tier: "enterprise", vpsSize: null, targetSize: "kvm2" }));
    expect(unpriced).toContain("kvm8 -> kvm2");
    expect(unpriced).toContain("price from the live Hostinger catalog");
  });
});

describe("formatVpsCatalogPrice", () => {
  it("returns null, a base price, and a first-period price", () => {
    expect(formatVpsCatalogPrice([], "kvm4")).toBeNull();
    expect(formatVpsCatalogPrice([{ prices: [{ id: "other", price: 1, period_unit: "month" }] }], "kvm4")).toBeNull();
    expect(
      formatVpsCatalogPrice([{ prices: [{ id: "kvm4", price: 1999, period_unit: "month" }] }], "kvm4")
    ).toBe("$19.99/month");
    expect(
      formatVpsCatalogPrice(
        [{ prices: [{ id: "kvm4", price: 1999, period_unit: "month", first_period_price: 500 }] }],
        "kvm4"
      )
    ).toBe("$19.99/month (first period $5.00)");
  });
});
