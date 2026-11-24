/**
 * Over-cap highlight for the dashboard OverCapBehaviorCard.
 *
 * Kept in a plain (server-safe) module on purpose: the dashboard page is a
 * server component and computes the `isOverCap` prop on the server. Exports
 * from a "use client" file become client references, and calling one from
 * the server throws ("Attempted to call isChatOverCap() from the server"),
 * which took down every dashboard home after #2291.
 *
 * The over-cap highlight is an approximation from the allowance snapshot:
 * overage means spend has passed the cap plus packs, and plan spend at or
 * over the cap with no pack balance left means the same. It only changes
 * the badge, never the setting itself.
 */

import type { AllowanceSnapshot } from "@/lib/plans/allowance-snapshot";

export function isChatOverCap(snapshot: AllowanceSnapshot | null): boolean {
  if (!snapshot || snapshot.planCap == null) return false;
  if (snapshot.overageUnits > 0) return true;
  const packRemaining = snapshot.packs.reduce((sum, pack) => sum + pack.remaining, 0);
  return snapshot.planUsed >= snapshot.planCap && packRemaining <= 0;
}
