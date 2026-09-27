import { logger } from "@/lib/logger";
import { listSubscriptionTiersForBusiness } from "@/lib/db/subscriptions";
import { resolveHardwarePurchaseSize, type VpsSize } from "@/lib/vps/size";

type HardwareTier = "starter" | "standard" | "enterprise";

/**
 * True when `hostinger_vps_id` is a numeric VM id. "pending" and null are
 * not a live box, so a first provision uses the tier default.
 */
export function hostingerIdIsLiveBox(hostingerVpsId: string | null | undefined): boolean {
  return typeof hostingerVpsId === "string" && /^\d+$/.test(hostingerVpsId);
}

/**
 * Size to pass into `orchestrateProvisioning` for an admin re-provision
 * (the provisioning route and skip-payment). Signup and job replay do not
 * use this: a signup has no leftover pin, and a retry must buy the size
 * already stored on the job row.
 *
 * A history read failure leaves prior tiers empty, so an unexplained pin
 * stays. That keeps the deployed size when the table cannot be read.
 */
export async function resolvePurchaseSizeForBusiness(input: {
  businessId: string;
  tier: HardwareTier;
  deployedPin?: string | null;
  override?: string | null;
  hasLiveBox: boolean;
}): Promise<VpsSize> {
  let priorTiers: HardwareTier[] = [];
  try {
    priorTiers = await listSubscriptionTiersForBusiness(input.businessId);
  } catch (err) {
    logger.warn("hardware purchase: subscription tier history unreadable", {
      businessId: input.businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
  return resolveHardwarePurchaseSize({
    tier: input.tier,
    deployedPin: input.deployedPin ?? null,
    override: input.override ?? null,
    priorTiers,
    hasLiveBox: input.hasLiveBox
  });
}
