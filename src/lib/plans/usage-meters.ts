/**
 * Voice PLAN-card display math, plus the grant totals that feed it.
 *
 * SMS and AI plan cards read `usage_allowance_snapshot`. A second formula
 * here would let those surfaces drift again, so this file does not export
 * an SMS or AI meter.
 *
 * A voice pack bought during the current billing window raises the
 * denominator by its full grant size while it is unexpired, and the
 * numerator includes what has been drawn from it this window. A pack bought
 * in an earlier window contributes only the balance still spendable this
 * window. Expired grants drop out.
 *
 * Auto-reload thresholds still read remaining headroom. This module is
 * display math only.
 */

export type PlanMeter = {
  /** Included usage this period plus pack draw that belongs to this period. */
  used: number;
  /**
   * Included allotment, plus full size of packs bought this window, plus the
   * still-spendable balance of older unexpired packs (including any of that
   * balance drawn this window).
   */
  cap: number;
};

export type UsageGrant = {
  purchased: number;
  remaining: number;
  purchasedAt?: string | null;
  expiresAt?: string | null;
};

export type UsageGrantTotals = {
  purchased: number;
  remaining: number;
  consumed: number;
};

function finiteNonNeg(n: unknown): number {
  const x = Number(n);
  return Number.isFinite(x) && x > 0 ? x : 0;
}

/**
 * Per-grant totals so a malformed row (remaining without purchased, or
 * remaining above purchased) cannot leak into another grant's consumed
 * amount. `purchased - remaining` on the sums is not the same.
 */
export function sumUsageGrants(grants: readonly UsageGrant[] | null | undefined): UsageGrantTotals {
  let purchased = 0;
  let remaining = 0;
  let consumed = 0;
  for (const g of grants ?? []) {
    const purchasedN = finiteNonNeg(g.purchased);
    const remainingN = finiteNonNeg(g.remaining);
    purchased += purchasedN;
    remaining += remainingN;
    consumed += Math.max(0, purchasedN - remainingN);
  }
  return { purchased, remaining, consumed };
}

function parseMs(value: string | null | undefined): number {
  return Date.parse(value ?? "");
}

function purchasedInWindow(g: UsageGrant, startMs: number): boolean {
  const at = parseMs(g.purchasedAt);
  return Number.isFinite(at) && at >= startMs;
}

function isLiveGrant(g: UsageGrant, nowMs: number): boolean {
  const exp = parseMs(g.expiresAt);
  return !Number.isFinite(exp) || exp > nowMs;
}

type GrantAccount = {
  purchased: number;
  remaining: number;
  consumed: number;
};

/** Remaining cannot exceed purchased, so one bad row cannot inflate the cap. */
function grantAccount(g: UsageGrant): GrantAccount {
  const purchased = finiteNonNeg(g.purchased);
  const remaining = Math.min(finiteNonNeg(g.remaining), purchased);
  return { purchased, remaining, consumed: purchased - remaining };
}

function sumAccounts(grants: readonly UsageGrant[]): GrantAccount {
  let purchased = 0;
  let remaining = 0;
  let consumed = 0;
  for (const g of grants) {
    const account = grantAccount(g);
    purchased += account.purchased;
    remaining += account.remaining;
    consumed += account.consumed;
  }
  return { purchased, remaining, consumed };
}

export type BonusGrantAllocation = {
  grantId: string;
  seconds: number;
};

export type SettledBonusCall = {
  reservedIncludedSeconds: number;
  reservedBonusSeconds: number;
  billableSeconds: number;
  /** Snapshot taken at reserve time, earliest-expiring grant first. */
  allocations?: readonly BonusGrantAllocation[] | null;
};

function committedBonusSeconds(call: SettledBonusCall): number {
  const included = Number(call.reservedIncludedSeconds);
  const bonusCap = Number(call.reservedBonusSeconds);
  const billable = Number(call.billableSeconds);
  if (!Number.isFinite(included) || included < 0) return 0;
  if (!Number.isFinite(bonusCap) || bonusCap <= 0) return 0;
  if (!Number.isFinite(billable) || billable <= 0) return 0;
  return Math.min(Math.max(0, billable - included), bonusCap);
}

/**
 * Committed bonus that the reserve snapshot charged to `grantIds`.
 * Seconds with no snapshot, or charged to a grant outside the set (expired
 * or bought this window), are left out so they cannot be poured onto a
 * different still-live pack. A call with no usable included, bonus, or
 * billable figure contributes nothing.
 */
export function settledBonusSecondsForGrants(
  calls: readonly SettledBonusCall[] | null | undefined,
  grantIds: ReadonlySet<string>
): number {
  let total = 0;
  for (const call of calls ?? []) {
    let left = committedBonusSeconds(call);
    if (left <= 0) continue;
    for (const allocation of call.allocations ?? []) {
      if (left <= 0) break;
      const seconds = Number(allocation.seconds);
      const grantId = allocation.grantId;
      if (!Number.isFinite(seconds) || seconds <= 0 || !grantId) continue;
      const take = Math.min(left, seconds);
      if (grantIds.has(grantId)) total += take;
      left -= take;
    }
  }
  return total;
}

export function voicePlanMeter(input: {
  committedIncludedSeconds: number;
  tierCapSeconds: number;
  grants: readonly UsageGrant[] | null | undefined;
  windowStart: string | null | undefined;
  /**
   * Bonus seconds settled this window against packs bought before the
   * window that are still live. The caller must already drop seconds
   * charged to a pack that expired, and seconds charged to a pack bought
   * this window (those are on the grant row).
   */
  bonusDrawnThisPeriodSeconds?: number;
  nowMs?: number;
}): PlanMeter {
  const nowMs = Number.isFinite(input.nowMs) ? Number(input.nowMs) : Date.now();
  const startMs = parseMs(input.windowStart);
  const includedCap = finiteNonNeg(input.tierCapSeconds);
  const includedUsed = Math.min(finiteNonNeg(input.committedIncludedSeconds), includedCap);
  const live = (input.grants ?? []).filter((g) => isLiveGrant(g, nowMs));
  const windowKnown = Number.isFinite(startMs);
  const fresh = live.filter((g) => windowKnown && purchasedInWindow(g, startMs));
  const older = live.filter((g) => !windowKnown || !purchasedInWindow(g, startMs));
  const freshTotals = sumAccounts(fresh);
  const olderTotals = sumAccounts(older);
  const olderDraw = Math.min(
    olderTotals.consumed,
    finiteNonNeg(input.bonusDrawnThisPeriodSeconds)
  );
  return {
    used: includedUsed + freshTotals.consumed + olderDraw,
    cap: includedCap + freshTotals.purchased + olderTotals.remaining + olderDraw
  };
}

/** Dashboard PLAN row shows whole minutes. */
export function planMeterMinutes(meter: PlanMeter): { used: number; cap: number } {
  return { used: Math.round(meter.used / 60), cap: Math.round(meter.cap / 60) };
}
