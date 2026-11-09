/**
 * Read-only Gemini (chat-model) spend snapshot for the billing page.
 *
 * The actual cap enforcement lives in the workers (`_shared/chat_spend_cap.ts`
 * and `vps/chat-worker/worker.mjs`); this mirrors their reads, period keyed by
 * the subscription's Stripe period start (UTC month start fallback), spend from
 * `owner_chat_model_spend`, purchased credit via the `chat_active_credit_micros`
 * RPC, purely for display. Base cap mirrors the workers' env contract
 * (`OWNER_CHAT_SPEND_CAP_MICROS`, default $10).
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import type { PlanTier } from "@/lib/plans/tier";
import { sumUsageGrants } from "@/lib/plans/usage-meters";
import {
  addUtcMonthsClamped,
  deriveMonthlyQuotaWindow
} from "../../../supabase/functions/_shared/billing_period_window";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export const DEFAULT_CHAT_SPEND_CAP_MICROS = 10_000_000; // $10 (standard / enterprise)
export const STARTER_CHAT_SPEND_CAP_MICROS = 5_000_000; // $5

export type ChatSpendSnapshot = {
  periodStart: string;
  spendMicros: number;
  baseCapMicros: number;
  /**
   * Period effective credit: bonus_spend_micros already drained into this
   * period plus unspent credit. baseCapMicros + creditMicros is the period
   * effective cap, and it does not shrink as spend drains grants (draining
   * moves micros from unspent into the period bonus, the sum is conserved).
   */
  creditMicros: number;
  /** Unspent credit only: what rolls over to later periods. Never expires. */
  unspentCreditMicros: number;
  /** baseCapMicros + creditMicros, what the workers trip the fuse against. */
  effectiveCapMicros: number;
};

export function chatSpendBaseCapMicros(
  env: Record<string, string | undefined> = process.env
): number {
  const n = Number(env.OWNER_CHAT_SPEND_CAP_MICROS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_CHAT_SPEND_CAP_MICROS;
}

/**
 * Tier-derived base cap. Starter gets a lower included AI budget ($5) than
 * Standard/Enterprise ($10). Each side has an optional env override
 * (`OWNER_CHAT_SPEND_CAP_MICROS_STARTER` / `OWNER_CHAT_SPEND_CAP_MICROS`) so ops
 * can tune without a code change. Must stay in lockstep with the Edge
 * (`_shared/chat_spend_cap.ts`) and VPS worker (`vps/chat-worker/worker.mjs`)
 * mappings so every surface trips the shared fuse at the same total.
 */
export function chatSpendBaseCapMicrosForTier(
  tier: PlanTier | null | undefined,
  env: Record<string, string | undefined> = process.env
): number {
  if (tier === "starter") {
    const n = Number(env.OWNER_CHAT_SPEND_CAP_MICROS_STARTER);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : STARTER_CHAT_SPEND_CAP_MICROS;
  }
  return chatSpendBaseCapMicros(env);
}

function monthStartIso(now: Date = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

export async function getChatSpendSnapshotForBusiness(
  businessId: string,
  client?: SupabaseClient,
  // The caller passes the tenant tier so the displayed cap matches what the fuse
  // enforces ($5 starter / $10 otherwise). Omitted/null → standard base cap.
  tier?: PlanTier | null
): Promise<ChatSpendSnapshot> {
  const db = client ?? (await createSupabaseServiceClient());

  let periodStart = monthStartIso();
  const { data: subRow } = await db
    .from("subscriptions")
    .select("stripe_current_period_start")
    .eq("business_id", businessId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  const subStart = (subRow as { stripe_current_period_start?: string | null } | null)
    ?.stripe_current_period_start;
  // Month-window key within the Stripe period (see _shared/billing_period_window):
  // matches the workers' resolveChatPeriodStart so display and enforcement agree.
  if (subStart) periodStart = deriveMonthlyQuotaWindow(subStart, Date.now()).startIso;

  let spendMicros = 0;
  const { data: spendRow } = await db
    .from("owner_chat_model_spend")
    .select("spend_micros")
    .eq("business_id", businessId)
    .eq("period_start", periodStart)
    .maybeSingle();
  const rawSpend = (spendRow as { spend_micros?: number | string } | null)?.spend_micros;
  const spendNum = Number(rawSpend ?? 0);
  if (Number.isFinite(spendNum) && spendNum > 0) spendMicros = spendNum;

  let creditMicros = 0;
  const { data: creditRaw, error: creditErr } = await db.rpc("chat_active_credit_micros", {
    p_business_id: businessId
  });
  if (!creditErr) {
    const n = Number(creditRaw ?? 0);
    if (Number.isFinite(n) && n > 0) creditMicros = n;
  }

  // Unspent balance only, for the billing page's purchased-credit line: the
  // period credit above includes bonus already drained this period, which
  // is spent money, not money left to roll over.
  let unspentCreditMicros = 0;
  const { data: unspentRaw, error: unspentErr } = await db.rpc("chat_unspent_credit_micros", {
    p_business_id: businessId
  });
  if (!unspentErr) {
    const n = Number(unspentRaw ?? 0);
    if (Number.isFinite(n) && n > 0) unspentCreditMicros = n;
  }

  const baseCapMicros = chatSpendBaseCapMicrosForTier(tier);
  return {
    periodStart,
    spendMicros,
    baseCapMicros,
    creditMicros,
    unspentCreditMicros,
    effectiveCapMicros: baseCapMicros + creditMicros
  };
}

/**
 * FLEET-WIDE Gemini spend (micro-USD) across every tenant's CURRENT period
 * row (admin dashboard platform-cost estimate). A spend row's window is one
 * CLAMPED month from its `period_start` (the same `addUtcMonthsClamped`
 * math deriveMonthlyQuotaWindow keys the rows with, naive month addition
 * would keep a Jan-31-anchored window "alive" into early March), so the sum
 * takes each business's NEWEST started row and counts it only while its
 * window still covers `now`, summing every row in a rolling one-month
 * lookback would double-count a tenant right after a window rollover. The
 * two-month fetch lookback is a safe superset of any window that can cover
 * `now`. Best effort on error, the dashboard must render even if a read
 * fails: a failed page stops the scan but the rows already merged still
 * count, so the result is 0 only when the very FIRST page fails. A partial
 * (under-)count is unavoidable either way; discarding merged pages would
 * only make it worse.
 */
export async function getFleetCurrentAiSpendMicros(
  client?: SupabaseClient,
  now: Date = new Date()
): Promise<number> {
  const byBusiness = await getFleetCurrentAiSpendMicrosByBusiness(client, now);
  let total = 0;
  for (const spendMicros of byBusiness.values()) total += spendMicros;
  return total;
}

/**
 * Per-business variant of {@link getFleetCurrentAiSpendMicros} (same
 * newest-covering-window semantics, same best-effort paging): businessId →
 * current-period Gemini chat spend in micro-USD. Businesses whose newest
 * window no longer covers `now` are omitted (their current-period spend is
 * zero). Feeds the admin Usage page and the margin engine.
 */
export async function getFleetCurrentAiSpendMicrosByBusiness(
  client?: SupabaseClient,
  now: Date = new Date()
): Promise<Map<string, number>> {
  const db = client ?? (await createSupabaseServiceClient());
  const nowMs = now.getTime();
  const lookbackIso = addUtcMonthsClamped(now, -2).toISOString();

  // Paged read: PostgREST silently caps a single response at 1000 rows,
  // which would drop spend on a large fleet without any error. The
  // (business_id, period_start) ordering is the table's natural key, so
  // `.range()` page boundaries are deterministic.
  const newestByBusiness = new Map<string, { startMs: number; spendMicros: number }>();
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await db
      .from("owner_chat_model_spend")
      .select("business_id, period_start, spend_micros")
      .gt("period_start", lookbackIso)
      .lte("period_start", now.toISOString())
      .order("business_id", { ascending: true })
      .order("period_start", { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) {
      console.error("getFleetCurrentAiSpendMicrosByBusiness", error.message);
      break;
    }

    const rows = data ?? [];
    for (const row of rows) {
      const r = row as {
        business_id?: string;
        period_start?: string;
        spend_micros?: number | string;
      };
      const startMs = Date.parse(r.period_start ?? "");
      if (!r.business_id || !Number.isFinite(startMs)) continue;
      const prev = newestByBusiness.get(r.business_id);
      if (prev && prev.startMs >= startMs) continue;
      const n = Number(r.spend_micros ?? 0);
      newestByBusiness.set(r.business_id, {
        startMs,
        spendMicros: Number.isFinite(n) && n > 0 ? n : 0
      });
    }
    if (rows.length < pageSize) break;
  }

  const current = new Map<string, number>();
  for (const [businessId, { startMs, spendMicros }] of newestByBusiness) {
    if (addUtcMonthsClamped(new Date(startMs), 1).getTime() > nowMs) {
      current.set(businessId, spendMicros);
    }
  }
  return current;
}

type SmsBonusGrantRow = {
  purchased: number;
  remaining: number;
  purchasedAt: string | null;
  expiresAt: string | null;
};

export type SmsBonusGrantTotals = {
  textsPurchased: number;
  textsRemaining: number;
  textsConsumed: number;
  grants: SmsBonusGrantRow[];
};

const EMPTY_SMS_BONUS_TOTALS: SmsBonusGrantTotals = {
  textsPurchased: 0,
  textsRemaining: 0,
  textsConsumed: 0,
  grants: []
};

/**
 * Unvoided SMS pack rows for the PLAN meter, live and recently expired.
 * Purchased/remaining/consumed totals are live grants only (denominator).
 * `grants` includes expired rows so the meter can drop this-window expired
 * overflow without ignoring leftover live-pack draw. Zeros on error so a
 * read blip does not blank the dashboard.
 */
export async function getSmsBonusGrantTotals(
  businessId: string,
  client?: SupabaseClient
): Promise<SmsBonusGrantTotals> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("sms_bonus_grants")
    .select("texts_purchased, texts_remaining, purchased_at, expires_at")
    .eq("business_id", businessId)
    .is("voided_at", null);
  if (error) {
    console.error("getSmsBonusGrantTotals", error.message);
    return EMPTY_SMS_BONUS_TOTALS;
  }
  const nowMs = Date.now();
  const grants: SmsBonusGrantRow[] = (data ?? []).map((row) => {
    const r = row as {
      texts_purchased?: number;
      texts_remaining?: number;
      purchased_at?: string | null;
      expires_at?: string | null;
    };
    return {
      purchased: r.texts_purchased ?? 0,
      remaining: r.texts_remaining ?? 0,
      purchasedAt: typeof r.purchased_at === "string" ? r.purchased_at : null,
      expiresAt: typeof r.expires_at === "string" ? r.expires_at : null
    };
  });
  const live = grants.filter((g) => {
    const exp = Date.parse(g.expiresAt ?? "");
    return !Number.isFinite(exp) || exp > nowMs;
  });
  const totals = sumUsageGrants(live);
  return {
    textsPurchased: totals.purchased,
    textsRemaining: totals.remaining,
    textsConsumed: totals.consumed,
    grants
  };
}

/** Unexpired, unvoided bonus texts remaining across all SMS grants. 0 on error. */
export async function getSmsBonusTextsRemaining(
  businessId: string,
  client?: SupabaseClient
): Promise<number> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db.rpc("sms_bonus_texts_remaining", {
    p_business_id: businessId
  });
  if (error) {
    console.error("getSmsBonusTextsRemaining", error.message);
    return 0;
  }
  const n = Number(data ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Expiry of the soonest-expiring SMS bonus grant that still HOLDS texts, i.e.
 * the next date the displayed bonus-text balance drops. Null when no live
 * grant has texts left, and null on error so a failed read shows no date
 * rather than a wrong one.
 *
 * Ordered + limited server-side rather than summarized in JS (the way the
 * voice snapshot does it, where the rows are already in hand for the
 * balance): this needs one row, and a `.limit(1)` cannot be truncated by
 * PostgREST's 1000-row cap the way an unbounded select can.
 */
export async function getSmsBonusSoonestExpiry(
  businessId: string,
  client?: SupabaseClient
): Promise<string | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("sms_bonus_grants")
    .select("expires_at")
    .eq("business_id", businessId)
    .is("voided_at", null)
    .gt("texts_remaining", 0)
    .gt("expires_at", new Date().toISOString())
    .order("expires_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (error) {
    console.error("getSmsBonusSoonestExpiry", error.message);
    return null;
  }
  return (data as { expires_at?: string | null } | null)?.expires_at ?? null;
}
