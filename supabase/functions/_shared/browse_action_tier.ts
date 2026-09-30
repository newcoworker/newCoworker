/**
 * Canonical tier predicate for AiFlow `browse_action` (Standard+).
 *
 * Click/fill automation needs the per-tenant render sidecar, which
 * provisioning already omits on Starter. This predicate is the shared
 * source of truth for save-time refuse, UI filtering, and worker fail
 * messages so Starter never gets a silent missing-sidecar failure.
 */
export const BROWSE_ACTION_UPGRADE_MESSAGE =
  "Browser actions (click and fill on websites) are a Standard plan perk. Upgrade to operate sites like a person.";

/**
 * Distinct from the upgrade message: the plan already includes browser
 * steps, but this box is still the 1 vCPU, 4 GB machine, which does not
 * run the render sidecar.
 */
export const BROWSE_ACTION_HARDWARE_MESSAGE =
  "Browser actions need the standard server. This account is still on the starter machine (1 vCPU, 4 GB), so this step cannot run here.";

export function browseActionAllowedForTier(
  tier: string | null | undefined
): boolean {
  return tier === "standard" || tier === "enterprise";
}

/**
 * Null when the step may run. A Starter plan gets the upgrade message.
 * Standard or Enterprise on an explicit kvm1 pin gets the hardware message.
 * A null pin keeps the tier gate: a legacy null-pin Standard box is kvm8
 * and already has the sidecar.
 */
export function browseActionRefusal(
  tier: string | null | undefined,
  vpsSize?: string | null
): string | null {
  if (!browseActionAllowedForTier(tier)) return BROWSE_ACTION_UPGRADE_MESSAGE;
  if (vpsSize === "kvm1") return BROWSE_ACTION_HARDWARE_MESSAGE;
  return null;
}
