/**
 * Read-only voice quota snapshot for dashboard / preflight UX (§4). Enforcement remains on Edge RPCs.
 *
 * PLAN-card display lives in `src/lib/plans/usage-meters.ts`. The snapshot
 * hands that meter the grant rows (with purchase time) and the bonus seconds
 * settled calls committed this window. Auto-reload still uses remaining
 * headroom (`includedHeadroomSeconds + bonusSecondsAvailable`), not the
 * PLAN denominator.
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { getTierLimits } from "@/lib/plans/limits";
import type { PlanTier } from "@/lib/plans/tier";
import { deriveMonthlyQuotaWindow } from "../../../supabase/functions/_shared/billing_period_window";
import { soonestExpiryAt } from "@/lib/billing/usage-period";
import { settledBonusSecondsForGrants, sumUsageGrants, type BonusGrantAllocation, type UsageGrant } from "@/lib/plans/usage-meters";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export type VoiceBillingSnapshot = {
  stripePeriodStart: string | null;
  tierCapSeconds: number;
  committedIncludedSeconds: number;
  reservedIncludedInflight: number;
  includedHeadroomSeconds: number;
  bonusSecondsAvailable: number;
  /**
   * Full grant size (`seconds_purchased`) of unexpired, unvoided packs.
   * Lifetime figure for callers that want it. The PLAN meter does not use
   * this as the denominator.
   */
  bonusSecondsPurchased: number;
  /**
   * Seconds already drawn from those same unexpired packs
   * (`purchased - remaining` per grant), across every period. The PLAN
   * meter does not add this to the numerator.
   */
  bonusSecondsConsumed: number;
  /** Unexpired grant rows, including purchase time, for the PLAN meter. */
  bonusGrants: UsageGrant[];
  /**
   * Bonus seconds settled calls committed in the current quota window.
   * Included is filled first, then bonus, capped at what the reservation held.
   */
  bonusDrawnThisPeriodSeconds: number;
  /**
   * Expiry of the soonest-expiring bonus grant that still HOLDS minutes.
   * Packs expire in tranches, so this is the next date the displayed bonus
   * balance drops. Null when no live pack has minutes left.
   */
  bonusSoonestExpiresAt: string | null;
};

/**
 * Current Stripe-period included headroom + bonus pool (approximate; inflight = sum of reservation rows).
 */
export async function getVoiceBillingSnapshotForBusiness(
  businessId: string,
  client?: SupabaseClient
): Promise<VoiceBillingSnapshot | null> {
  const db = client ?? (await createSupabaseServiceClient());

  const { data: biz, error: bizErr } = await db
    .from("businesses")
    .select("tier, enterprise_limits")
    .eq("id", businessId)
    .maybeSingle();
  if (bizErr || !biz) return null;

  const tier = String(biz.tier ?? "starter") as PlanTier;
  const entRaw = tier === "enterprise" ? biz.enterprise_limits : undefined;
  const limits = getTierLimits(tier, entRaw);

  const { data: sub, error: subErr } = await db
    .from("subscriptions")
    .select("stripe_current_period_start")
    .eq("business_id", businessId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (subErr || !sub?.stripe_current_period_start) return null;

  // Mirror the Edge reserve path's quota key: the current month-window within
  // the Stripe period (prepaid 12/24-month plans have a term-long period but
  // included minutes reset monthly). Normalized through Date to match
  // voice_reserve.ts exactly.
  const quotaWindow = deriveMonthlyQuotaWindow(
    sub.stripe_current_period_start as string,
    Date.now()
  );
  const periodStart = new Date(quotaWindow.startIso).toISOString();

  const { data: usageRow } = await db
    .from("voice_billing_period_usage")
    .select("tier_cap_seconds, committed_included_seconds")
    .eq("business_id", businessId)
    .eq("stripe_period_start", periodStart)
    .maybeSingle();

  const tierCap = Number(usageRow?.tier_cap_seconds ?? limits.voiceIncludedSecondsPerStripePeriod);
  const committed = Number(usageRow?.committed_included_seconds ?? 0);

  const { data: resvRows } = await db
    .from("voice_reservations")
    .select("reserved_included_seconds")
    .eq("business_id", businessId)
    .eq("stripe_period_start_key", periodStart)
    .in("state", ["pending_answer", "active"]);

  let reservedSum = 0;
  for (const r of resvRows ?? []) {
    reservedSum += Number((r as { reserved_included_seconds?: number }).reserved_included_seconds ?? 0);
  }

  const nowIso = new Date().toISOString();
  const { data: bonusRows } = await db
    .from("voice_bonus_grants")
    .select("id, seconds_purchased, seconds_remaining, purchased_at, expires_at")
    .eq("business_id", businessId)
    .is("voided_at", null)
    .or(`expires_at.is.null,expires_at.gt.${nowIso}`);

  const grantInputs: UsageGrant[] = [];
  const olderGrantIds = new Set<string>();
  const windowStartMs = Date.parse(periodStart);
  // Expiries come from the rows already fetched for the balance rather than a
  // second query. A drained grant is skipped: its expiry is not a date any
  // displayed balance disappears on, so surfacing it would be misleading.
  const liveExpiries: (string | null)[] = [];
  for (const g of bonusRows ?? []) {
    const row = g as {
      id?: string;
      seconds_purchased?: number;
      seconds_remaining?: number;
      purchased_at?: string | null;
      expires_at?: string | null;
    };
    const purchasedAt = typeof row.purchased_at === "string" ? row.purchased_at : null;
    grantInputs.push({
      purchased: row.seconds_purchased ?? 0,
      remaining: row.seconds_remaining ?? 0,
      purchasedAt,
      expiresAt: typeof row.expires_at === "string" ? row.expires_at : null
    });
    const purchasedMs = Date.parse(purchasedAt ?? "");
    const boughtThisWindow = Number.isFinite(purchasedMs) && purchasedMs >= windowStartMs;
    if (!boughtThisWindow && typeof row.id === "string" && row.id.length > 0) {
      olderGrantIds.add(row.id);
    }
    const seconds = Number(row.seconds_remaining ?? 0);
    if (seconds > 0) liveExpiries.push(row.expires_at ?? null);
  }
  const bonusTotals = sumUsageGrants(grantInputs);
  const bonusDrawn = await bonusDrawnThisPeriodSeconds(db, businessId, periodStart, olderGrantIds);

  const headroom = Math.max(0, tierCap - committed - reservedSum);

  return {
    stripePeriodStart: periodStart,
    tierCapSeconds: tierCap,
    committedIncludedSeconds: committed,
    reservedIncludedInflight: reservedSum,
    includedHeadroomSeconds: headroom,
    bonusSecondsAvailable: bonusTotals.remaining,
    bonusSecondsPurchased: bonusTotals.purchased,
    bonusSecondsConsumed: bonusTotals.consumed,
    bonusGrants: grantInputs,
    bonusDrawnThisPeriodSeconds: bonusDrawn,
    bonusSoonestExpiresAt: soonestExpiryAt(liveExpiries)
  };
}

const BONUS_DRAW_PAGE = 1000;

/**
 * Bonus seconds settled calls committed in this quota window. A read error
 * returns whatever was already summed (zero when the first page fails) so a
 * blip cannot inflate the PLAN denominator with last period's spend.
 */
async function bonusDrawnThisPeriodSeconds(
  db: SupabaseClient,
  businessId: string,
  periodStart: string,
  olderGrantIds: ReadonlySet<string>
): Promise<number> {
  let total = 0;
  for (let from = 0; ; from += BONUS_DRAW_PAGE) {
    const { data, error } = await db
      .from("voice_reservations")
      .select(
        "reserved_included_seconds, reserved_bonus_seconds, bonus_grant_allocations, voice_settlements!inner(billable_seconds)"
      )
      .eq("business_id", businessId)
      .eq("stripe_period_start_key", periodStart)
      .eq("state", "settled")
      .gt("reserved_bonus_seconds", 0)
      .order("id", { ascending: true })
      .range(from, from + BONUS_DRAW_PAGE - 1);
    if (error) {
      console.error("bonusDrawnThisPeriodSeconds", error.message);
      return total;
    }
    const rows = data ?? [];
    total += settledBonusSecondsForGrants(
      rows.map((row) => {
        const r = row as {
          reserved_included_seconds?: number | null;
          reserved_bonus_seconds?: number | null;
          bonus_grant_allocations?: unknown;
          voice_settlements?: Array<{ billable_seconds?: number | null }> | null;
        };
        let billable = 0;
        for (const settlement of r.voice_settlements ?? []) {
          const n = Number(settlement?.billable_seconds ?? 0);
          if (Number.isFinite(n) && n > 0) billable += n;
        }
        return {
          reservedIncludedSeconds: Number(r.reserved_included_seconds),
          reservedBonusSeconds: Number(r.reserved_bonus_seconds),
          billableSeconds: billable,
          allocations: readBonusAllocations(r.bonus_grant_allocations)
        };
      }),
      olderGrantIds
    );
    if (rows.length < BONUS_DRAW_PAGE) break;
  }
  return total;
}

function readBonusAllocations(raw: unknown): BonusGrantAllocation[] {
  if (!Array.isArray(raw)) return [];
  const allocations: BonusGrantAllocation[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { grant_id?: unknown; seconds?: unknown };
    const grantId = typeof rec.grant_id === "string" ? rec.grant_id : "";
    const seconds = Number(rec.seconds);
    if (!grantId || !Number.isFinite(seconds) || seconds <= 0) continue;
    allocations.push({ grantId, seconds });
  }
  return allocations;
}
