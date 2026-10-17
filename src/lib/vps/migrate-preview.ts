/**
 * Dry-run text for an elective hardware move. Same refusals as
 * `migrateBusinessVpsSize`: Hostinger only, no residency tenants, no
 * shared hardware, no same-size purchase. Nothing here buys a box.
 */

import { resolveDeployedVpsSize, isVpsSize, type VpsSize } from "@/lib/vps/size";

export type MigratePreviewInput = {
  name: string;
  id: string;
  tier: string;
  vpsSize: string | null;
  vpsProvider: string | null;
  residencyMode: string | null;
  targetSize: string;
  sharedSummary: string | null;
  priceLabel: string | null;
};

export function previewVpsSizeMigration(input: MigratePreviewInput): string {
  const provider = input.vpsProvider ?? "hostinger";
  if (provider !== "hostinger") {
    return (
      `vps_provider=${provider}: hardware migration is Hostinger-only. ` +
      "Resize the box provider-side, then re-run provisioning."
    );
  }
  if (input.tier !== "starter" && input.tier !== "standard" && input.tier !== "enterprise") {
    return `tier=${input.tier} is not a recognized tier`;
  }
  if (!isVpsSize(input.targetSize)) {
    return "size must be kvm1, kvm2, kvm4, or kvm8";
  }
  const residency = input.residencyMode ?? "supabase";
  if (residency !== "supabase") {
    return (
      `data_residency_mode=${residency}: hardware migration would strand the box datastore ` +
      "(only copy of purged history). Manual runbook: fresh encrypted backup, migrate, " +
      "then restore onto the new box before flipping traffic."
    );
  }
  if (input.sharedSummary) {
    return (
      `${input.sharedSummary} Migrating it destroys the other product's service. ` +
      "Coordinate that redeploy, then use debug/migrate-vps-size.ts --shared-box-ack."
    );
  }
  const current = resolveDeployedVpsSize(
    input.tier as "starter" | "standard" | "enterprise",
    input.vpsSize as VpsSize | null
  );
  if (current === input.targetSize) {
    return (
      `Effective size is already ${input.targetSize}. A same-size run would still buy a fresh box. ` +
      "Aborting. To move onto a box you already paid for, use debug/migrate-vps-size.ts --adopt-vm."
    );
  }
  const price = input.priceLabel ?? "price from the live Hostinger catalog";
  return [
    `business: ${input.name} (${input.id})`,
    `tier: ${input.tier} (entitlements stay)`,
    `size: ${current} -> ${input.targetSize}`,
    `target: provision ${input.targetSize} (${price}), which charges the Hostinger account`,
    "would: snapshot and back up the old box, provision, restore, then stop the old box and turn auto-renew off",
    "dry-run only. Confirm an apply to act."
  ].join("\n");
}

export type CatalogPrice = {
  id: string;
  price: number;
  period_unit: string;
  first_period_price?: number;
};

export function formatVpsCatalogPrice(
  catalog: ReadonlyArray<{ prices: readonly CatalogPrice[] }>,
  priceId: string
): string | null {
  for (const item of catalog) {
    const price = item.prices.find((entry) => entry.id === priceId);
    if (!price) continue;
    const base = `$${(price.price / 100).toFixed(2)}/${price.period_unit}`;
    if (price.first_period_price === undefined) return base;
    return `${base} (first period $${(price.first_period_price / 100).toFixed(2)})`;
  }
  return null;
}
