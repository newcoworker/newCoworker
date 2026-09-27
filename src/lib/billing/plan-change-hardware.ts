/**
 * Whether a paid plan change should move hardware, and whether a provisioned
 * box is a real replacement that is safe to cut over onto.
 *
 * Brian 2026-09-18: do not release or replace a tenant's box while that
 * box still has paid Hostinger time (`vps_inventory.expires_at` in the
 * future). KIN's kvm2 (vm 1936826) had `expires_at` 2026-09-28 and was
 * still pooled by `upgrade_switch`. Entitlements (`businesses.tier`)
 * still flip immediately. A downgrade, a same-size move, and an upgrade
 * whose current box already runs the destination stack wait until that
 * paid-through instant. An upgrade off a kvm1 does not: that machine
 * cannot run the Standard stack (no local model, no room for Chromium,
 * proven only to 2 simultaneous calls), and the plan the customer just
 * paid for allows 10 calls and browser steps the moment the tier flips.
 *
 * Unknown / missing `expires_at` fails toward keep, except that kvm1
 * upgrade, where keeping the small box is the broken promise.
 */

import {
  isVpsSize,
  resolveDeployedVpsSize,
  resolveHardwarePurchaseSize,
  type VpsSize
} from "@/lib/vps/size";

export type PlanChangeHardwareTier = "starter" | "standard" | "enterprise";

/**
 * True when `vps_inventory.expires_at` is still in the future, or cannot
 * be read. The Hostinger paid-through column is the lapse / period-end
 * signal the pool already uses.
 */
export function boxHasPaidTimeLeft(
  expiresAt: string | null | undefined,
  nowMs: number = Date.now()
): boolean {
  if (expiresAt == null || expiresAt === "") return true;
  const ms = Date.parse(expiresAt);
  if (!Number.isFinite(ms)) return true;
  return ms > nowMs;
}

/** kvm2 and larger hold the Standard stack. kvm1 does not. */
export function boxCanRunStandardStack(size: VpsSize): boolean {
  return size !== "kvm1";
}

/**
 * Size of the box this plan change would leave in place.
 *
 * A valid pin is that box. A null pin is the legacy size of the tier being
 * left (Starter kvm2, Standard and Enterprise kvm8), which is the machine
 * a replacement has never rewritten.
 */
export function servingSizeForPlanChange(input: {
  oldTier: PlanChangeHardwareTier;
  vpsSizePin?: string | null;
}): VpsSize {
  if (isVpsSize(input.vpsSizePin)) return input.vpsSizePin;
  return resolveDeployedVpsSize(input.oldTier, null);
}

/**
 * True when this upgrade must buy the new box now, prepaid time or not.
 *
 * The destination has to be Standard or Enterprise, the machine being left
 * has to be a kvm1, and the size we would buy has to be one that can run
 * that stack. An operator override that keeps kvm1 does not qualify: buying
 * another kvm1 would not add the browser or the call room. A kvm2 that
 * already runs the stack, including a Standard customer moving to
 * Enterprise, waits for lapse. Enterprise deploys the Standard profile, so
 * the kvm8 is headroom, not a missing feature.
 */
export function upgradeNeedsImmediateCutover(input: {
  oldTier: PlanChangeHardwareTier;
  newTier: PlanChangeHardwareTier;
  vpsSizePin?: string | null;
  vpsSizeOverride?: string | null;
  priorTiers?: readonly PlanChangeHardwareTier[];
  hasLiveBox?: boolean;
}): boolean {
  if (input.hasLiveBox === false) return false;
  if (input.oldTier === input.newTier) return false;
  if (input.newTier === "starter") return false;
  const serving = servingSizeForPlanChange(input);
  if (boxCanRunStandardStack(serving)) return false;
  const purchase = resolveHardwarePurchaseSize({
    tier: input.newTier,
    deployedPin: input.vpsSizePin,
    override: input.vpsSizeOverride,
    priorTiers: [input.oldTier, ...(input.priorTiers ?? [])],
    hasLiveBox: true
  });
  return boxCanRunStandardStack(purchase);
}

/**
 * True when this plan change needs a new (or term-realigned) box.
 *
 * A live box with prepaid time is not replaced, except
 * {@link upgradeNeedsImmediateCutover}. Once that time has lapsed, term
 * alignment migrates, and a tier change migrates only when resolved
 * hardware size actually changes. No live box plus a tier change always
 * provisions: size comparison cannot keep a VM that does not exist, and
 * heal cannot recover without a pointer. The target size is
 * `resolveHardwarePurchaseSize`: a pin that only records the previous
 * plan's default does change size, an operator override does not.
 */
export function shouldMigrateHardwareForPlanChange(input: {
  oldTier: PlanChangeHardwareTier;
  newTier: PlanChangeHardwareTier;
  vpsSizePin: string | null | undefined;
  /** Raw `businesses.vps_size_override`. */
  vpsSizeOverride?: string | null;
  /**
   * Subscription tiers besides `oldTier`. The tier being left is always
   * included, so a Standard kvm2 pin downgrading to Starter is a leftover
   * even when the caller passes nothing else.
   */
  priorTiers?: readonly PlanChangeHardwareTier[];
  termAlignment: boolean;
  expiresAt?: string | null;
  /** False when the tenant has no numeric Hostinger VM to keep. */
  hasLiveBox?: boolean;
  nowMs?: number;
}): boolean {
  const replaceNow = upgradeNeedsImmediateCutover(input);
  if (
    input.hasLiveBox !== false &&
    boxHasPaidTimeLeft(input.expiresAt, input.nowMs) &&
    !replaceNow
  ) {
    return false;
  }
  if (input.termAlignment) return true;
  // Same-tier period switches keep the live box. A null-pin Starter
  // resolves deployed kvm2 vs new kvm1, which is a default flip, not a
  // reason to buy hardware on a billing-period change.
  if (input.oldTier === input.newTier) return false;
  // No VM to keep. Size comparison would skip Starter to Standard when both
  // resolve to kvm2, and heal cannot invent a pointer.
  if (input.hasLiveBox === false) return true;
  const from = resolveDeployedVpsSize(input.oldTier, input.vpsSizePin ?? null);
  const to = resolveHardwarePurchaseSize({
    tier: input.newTier,
    deployedPin: input.vpsSizePin ?? null,
    override: input.vpsSizeOverride ?? null,
    priorTiers: [input.oldTier, ...(input.priorTiers ?? [])],
    hasLiveBox: true
  });
  return from !== to;
}

/**
 * True when `newVpsId` is a different numeric VM than the box we captured
 * before provision. Same-id "success" is the live box being reused, and
 * releasing it orphans the tenant.
 */
function isReplacementVm(
  oldVmId: number | null,
  newVpsId: string | null | undefined
): boolean {
  if (oldVmId === null || oldVmId <= 0) return false;
  if (typeof newVpsId !== "string" || !/^\d+$/.test(newVpsId)) return false;
  const next = Number.parseInt(newVpsId, 10);
  return Number.isFinite(next) && next > 0 && next !== oldVmId;
}

function inventoryAssignedToBusiness(
  row:
    | {
        state: string;
        assigned_business_id: string | null;
      }
    | null
    | undefined,
  businessId: string
): boolean {
  return row?.state === "assigned" && row.assigned_business_id === businessId;
}

export type PlanChangeCutoverInput = {
  migrateVps: boolean;
  oldVmId: number | null;
  newVpsId: string | null | undefined;
  deploySucceeded: boolean | undefined;
  inventoryRow:
    | {
        state: string;
        assigned_business_id: string | null;
      }
    | null
    | undefined;
  /** Paid-through of the box we would pool, not the replacement. */
  oldExpiresAt?: string | null;
  /**
   * The customer paid for a stack this box cannot run. Pool the old VM
   * after the replacement is assigned and heartbeating, even though the
   * old VM still has Hostinger time left. Downgrades leave this false.
   */
  acceptPrepaidRelease?: boolean;
  businessId: string;
  heartbeatHealthy: boolean;
  nowMs?: number;
};

/**
 * True only when teardown may pool `oldVmId`. Same-id "success" (KIN:
 * 1936826 provisioned, then released) is never a replacement.
 */
function canReleaseOldVpsForPlanChange(input: {
  oldVmId: number | null;
  newVpsId: string | null | undefined;
  deploySucceeded: boolean | undefined;
  inventoryRow:
    | {
        state: string;
        assigned_business_id: string | null;
      }
    | null
    | undefined;
  oldExpiresAt?: string | null;
  acceptPrepaidRelease?: boolean;
  businessId: string;
  heartbeatHealthy: boolean;
  nowMs?: number;
}): boolean {
  if (input.deploySucceeded === false) return false;
  if (!input.acceptPrepaidRelease && boxHasPaidTimeLeft(input.oldExpiresAt, input.nowMs)) {
    return false;
  }
  if (!isReplacementVm(input.oldVmId, input.newVpsId)) return false;
  return inventoryAssignedToBusiness(input.inventoryRow, input.businessId);
}

/**
 * Whether the paid plan change may be logged complete, and whether the old
 * box is safe to stop and return to the pool.
 *
 * A stale `businesses.hostinger_vps_id` is not an assignment. The inventory
 * row for the new VM must be `assigned` to this business, and the voice
 * bridge must be heartbeating, before we treat the cutover as done.
 */
export function planChangeCutoverDecision(input: PlanChangeCutoverInput): {
  releaseOldBox: boolean;
  cutoverReady: boolean;
} {
  if (!input.heartbeatHealthy) {
    return { releaseOldBox: false, cutoverReady: false };
  }
  if (!input.migrateVps) {
    // A stale `hostinger_vps_id` is not an assignment. When inventory
    // exists it must be `assigned` to this business (KIN: the row was
    // `available` after upgrade_switch). No inventory row cannot prove
    // the pointer is pooled, so heartbeat is enough.
    if (
      input.inventoryRow &&
      !inventoryAssignedToBusiness(input.inventoryRow, input.businessId)
    ) {
      return { releaseOldBox: false, cutoverReady: false };
    }
    return { releaseOldBox: false, cutoverReady: true };
  }
  if (input.oldVmId === null) {
    const hasNew =
      typeof input.newVpsId === "string" &&
      /^\d+$/.test(input.newVpsId) &&
      Number.parseInt(input.newVpsId, 10) > 0;
    const deployOk = input.deploySucceeded !== false;
    const assigned = inventoryAssignedToBusiness(input.inventoryRow, input.businessId);
    return { releaseOldBox: false, cutoverReady: hasNew && deployOk && assigned };
  }
  const releaseOldBox = canReleaseOldVpsForPlanChange(input);
  return { releaseOldBox, cutoverReady: releaseOldBox };
}
