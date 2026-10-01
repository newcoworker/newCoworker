/**
 * PLAN-card usage meters.
 *
 * A pack bought during the current billing window raises the denominator by
 * its full grant size while it is unexpired, and the numerator includes what
 * has been drawn from it this window. A pack bought in an earlier window
 * contributes only the balance still spendable this window: minutes or texts
 * already spent last period are not this period's budget, even while the
 * grant has not expired. Expired grants drop out entirely.
 *
 * AI credit is different. It raises the cap and is not drained per turn, so
 * the unexpired credit balance is the extra denominator in every period.
 *
 * Auto-reload thresholds still read remaining headroom (included leftover
 * plus bonus remaining). This module is display math only.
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

function expiredInWindow(g: UsageGrant, startMs: number, nowMs: number): boolean {
  const exp = parseMs(g.expiresAt);
  return Number.isFinite(exp) && exp > startMs && exp <= nowMs;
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

/**
 * This period's denominator: full size of packs bought this window, plus the
 * opening balance of older packs (what is left now, plus what this window
 * already drew from them).
 */
function periodPackMeter(input: {
  includedUsed: number;
  includedCap: number;
  fresh: GrantAccount;
  older: GrantAccount;
  /** Draw this window that the caller has already limited to live packs. */
  thisPeriodDraw: number;
}): PlanMeter {
  const freshDraw = Math.min(input.fresh.consumed, input.thisPeriodDraw);
  const olderDraw = Math.min(
    input.older.consumed,
    Math.max(0, input.thisPeriodDraw - freshDraw)
  );
  return {
    used: input.includedUsed + freshDraw + olderDraw,
    cap: input.includedCap + input.fresh.purchased + input.older.remaining + olderDraw
  };
}

export type SettledBonusCall = {
  reservedIncludedSeconds: number;
  reservedBonusSeconds: number;
  billableSeconds: number;
};

/**
 * Bonus seconds a settled call actually committed. Matches settlement:
 * included is filled first, then bonus, and bonus cannot exceed what the
 * reservation held. A missing included figure contributes nothing: treating
 * it as zero would bill the whole call to the pack.
 */
export function settledBonusSeconds(
  calls: readonly SettledBonusCall[] | null | undefined
): number {
  let total = 0;
  for (const call of calls ?? []) {
    const included = Number(call.reservedIncludedSeconds);
    const bonusCap = Number(call.reservedBonusSeconds);
    const billable = Number(call.billableSeconds);
    if (!Number.isFinite(included) || included < 0) continue;
    if (!Number.isFinite(bonusCap) || bonusCap <= 0) continue;
    if (!Number.isFinite(billable) || billable <= 0) continue;
    total += Math.min(Math.max(0, billable - included), bonusCap);
  }
  return total;
}

export function voicePlanMeter(input: {
  committedIncludedSeconds: number;
  tierCapSeconds: number;
  grants: readonly UsageGrant[] | null | undefined;
  windowStart: string | null | undefined;
  /**
   * Bonus seconds settled calls committed this window. Packs bought this
   * window do not need it: their remaining balance already says what was
   * drawn. It attributes draw on older packs, which otherwise look like
   * last period's spend.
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
  // Grant rows win for packs bought this window. The settlement sum can only
  // add older-pack draw on top of that.
  const drawn = Math.max(finiteNonNeg(input.bonusDrawnThisPeriodSeconds), freshTotals.consumed);
  return periodPackMeter({
    includedUsed,
    includedCap,
    fresh: freshTotals,
    older: olderTotals,
    thisPeriodDraw: drawn
  });
}

/**
 * Dashboard SMS PLAN meter. This-period overflow is the pack draw. It counts
 * toward still-live packs unless a grant that expired this window can explain
 * it:
 *
 * - leftover pack purchased last window, used this window, still live: the
 *   overflow stays, and the denominator is that pack's balance at the start
 *   of this window (not its original size)
 * - overflow from a pack that expired this window is dropped only when that
 *   pack actually consumed. An unused pack expiring does not wipe leftover
 *   live-pack draw
 * - leftover last-window consumption cannot cover consumed expired overflow,
 *   and it does not stay in the denominator
 */
export function smsPlanMeterFromGrants(input: {
  usedThisPeriod: number;
  includedCap: number;
  grants: readonly UsageGrant[] | null | undefined;
  windowStart: string | null | undefined;
  nowMs?: number;
}): PlanMeter {
  const nowMs = Number.isFinite(input.nowMs) ? Number(input.nowMs) : Date.now();
  const startMs = parseMs(input.windowStart);
  const grants = input.grants ?? [];
  const live = grants.filter((g) => isLiveGrant(g, nowMs));
  const period = finiteNonNeg(input.usedThisPeriod);
  const includedCap = finiteNonNeg(input.includedCap);
  const includedUsed = Math.min(period, includedCap);
  const overflow = Math.max(0, period - includedCap);
  const windowKnown = Number.isFinite(startMs);
  const fresh = live.filter((g) => windowKnown && purchasedInWindow(g, startMs));
  const older = live.filter((g) => !windowKnown || !purchasedInWindow(g, startMs));
  const freshTotals = sumAccounts(fresh);
  const olderTotals = sumAccounts(older);

  if (!windowKnown) {
    return periodPackMeter({
      includedUsed,
      includedCap,
      fresh: { purchased: 0, remaining: 0, consumed: 0 },
      older: olderTotals,
      thisPeriodDraw: 0
    });
  }

  const expiredThisWindow = grants.filter((g) => expiredInWindow(g, startMs, nowMs));
  const newLiveConsumed = sumUsageGrants(fresh).consumed;
  const newExpiredConsumed = sumUsageGrants(
    expiredThisWindow.filter((g) => purchasedInWindow(g, startMs))
  ).consumed;
  const rest = Math.max(0, overflow - newLiveConsumed - newExpiredConsumed);
  const hasOldExpiredDraw = expiredThisWindow.some(
    (g) => !purchasedInWindow(g, startMs) && sumUsageGrants([g]).consumed > 0
  );
  const livePurchased = freshTotals.purchased + olderTotals.purchased;
  const thisPeriodLive = Math.min(
    overflow,
    livePurchased,
    newLiveConsumed + (hasOldExpiredDraw ? 0 : rest)
  );
  return periodPackMeter({
    includedUsed,
    includedCap,
    fresh: freshTotals,
    older: olderTotals,
    thisPeriodDraw: thisPeriodLive
  });
}

/**
 * AI credit raises the period cap and is not drained per turn
 * (`chat_spend_credit_grants.credit_micros`). Unexpired credit is therefore
 * already the full grant size. Spend above the live cap (expired credit,
 * settlement overshoot) is dropped so the meter tracks live budget.
 */
export function aiBudgetPlanMeter(input: {
  spendMicros: number;
  baseCapMicros: number;
  unexpiredCreditMicros: number;
}): PlanMeter {
  const base = finiteNonNeg(input.baseCapMicros);
  const credit = finiteNonNeg(input.unexpiredCreditMicros);
  const spend = finiteNonNeg(input.spendMicros);
  const consumedFromCredit = Math.min(Math.max(0, spend - base), credit);
  const includedUsed = Math.min(spend, base);
  return { used: includedUsed + consumedFromCredit, cap: base + credit };
}

/** Dashboard PLAN row shows whole minutes. */
export function planMeterMinutes(meter: PlanMeter): { used: number; cap: number } {
  return { used: Math.round(meter.used / 60), cap: Math.round(meter.cap / 60) };
}
