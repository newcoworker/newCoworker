/**
 * Shared chat-model spend cap helpers for the SMS inbound worker.
 *
 * Background: inbound SMS replies now run on Gemini (the workflow `Coworker`
 * agent was repointed off local Qwen), so SMS bills per token. The owner picked
 * a single SHARED monthly pool across owner-dashboard chat + SMS: spend is
 * recorded into `owner_chat_model_spend` (period-keyed) and both surfaces fall
 * back to the local Qwen agent once the COMBINED spend crosses the cap for the
 * period. The fuse auto-resets each billing period (spend is keyed by the Stripe
 * period start).
 *
 * Spend RECORDING moved to the per-tenant llm-router sidecar (the only component
 * that sees Gemini's exact `usage`), which POSTs billed tokens to
 * /api/internal/meter-gemini-spend. This module now only provides the cap READ
 * + turn-routing decision (`resolveSmsChatCap`, `pickSmsTurn`) plus the pricing
 * table shared with the platform meter. The pure functions are unit-tested; the
 * IO helpers take a minimal structural Supabase client so they can be stubbed
 * without importing the supabase-js types (same approach as
 * _shared/telemetry.ts's RpcSupabase).
 */

import { deriveMonthlyQuotaWindow } from "./billing_period_window.ts";

// Per-model Google list prices (USD per 1M tokens, standard tier). Unknown
// models fall back to the priciest text rate in the table so the fuse never
// undercounts. Mirrors src/lib/billing/ai-spend-meter.ts on the Next side.
// The voice `voice_task` text model (gemini-3.8-flash) is metered into the
// SAME shared AI budget as chat/SMS. This TEXT-rate table is used by the SMS/
// AiFlow cap read + the AiFlow worker's own cost calc; the audio-native Live
// models (gemini-live-1, gemini-3.8-live, and the previous preview id) are priced
// modality-aware in ai-spend-meter.ts (the only place that sees the audio
// token split), so their entries here are a defensive text-rate floor only.
export const GEMINI_PRICES_PER_1M: Record<string, { in: number; out: number }> = {
  "gemini-2.5-flash-lite": { in: 0.1, out: 0.4 },
  "gemini-2.5-flash": { in: 0.3, out: 2.5 },
  "gemini-3-flash": { in: 0.5, out: 3.0 },
  "gemini-3-flash-preview": { in: 0.5, out: 3.0 },
  // GA May 2026, $0.25/$1.50 Google list. Priced ahead of use: 3.x models
  // are blocked on the SMS path until Rowboat's AI SDK round-trips
  // thought_signature on tool calls (see deploy-client.sh SMS_CHAT_MODEL).
  "gemini-3.1-flash-lite": { in: 0.25, out: 1.5 },
  "gemini-3.1-flash": { in: 0.5, out: 3.0 },
  "gemini-3.1-flash-live-preview": { in: 0.5, out: 3.0 },
  // Voice-bridge default since the 3.8 Live cutover. Text floor only;
  // audio rates live on the platform meter. Same published text rates
  // as the 3.1 preview ($0.75/$4.50), not the older $0.50/$3.00 floor.
  "gemini-3.8-live": { in: 0.75, out: 4.5 },
  // Gemini Live 1 (GA 2026-12-16). Text floor only; audio and cached-input
  // rates live on the platform meter, which sees the modality split.
  "gemini-live-1": { in: 0.75, out: 4.5 },
  // Gemini 3.5 Flash (GA May 2026), the voice `voice_task` Rowboat model.
  // Missing here until Jul 2026: an AIFLOW_EXTRACT_MODEL/SMS pin to 3.5-flash
  // would have priced at the old $0.5/$3.0 default, a 3x undercount.
  "gemini-3.5-flash": { in: 1.5, out: 9.0 },
  // GA Jul 21 2026, the tenant chat + mid-tier default after the 3.6
  // migration (same list price as gemini-2.5-flash).
  "gemini-3.5-flash-lite": { in: 0.3, out: 2.5 },
  // GA Jul 21 2026: replaces 3.5-flash as the flagship default (cheaper
  // output AND ~17% fewer output tokens).
  "gemini-3.6-flash": { in: 1.5, out: 7.5 },
  // GA Aug 13 2026: replaces 3.6-flash as the flagship default. Post-intro
  // list rate on purpose (intro is $0.75/$3.75 through Dec 31 2026): never
  // undercount the fuse when the promo lapses.
  "gemini-3.7-flash": { in: 1.5, out: 7.5 },
  // On models.list by 2026-09-03: replaces 3.7-flash as the flagship
  // default. Same post-intro list rate as 3.7. Never meter a launch promo.
  "gemini-3.8-flash": { in: 1.5, out: 7.5 },
  // Gemini Helium and Hydrogen Standard list price, verified against
  // Google's pricing page 2026-12-30. models.list returns the
  // gemini-4-helium alias; Google prices the unversioned gemini-helium id.
  // Priced ahead of any adoption decision so the eval and meter use the
  // real Standard rate, not Priority or grounding figures.
  "gemini-helium": { in: 1.5, out: 7.5 },
  "gemini-4-helium": { in: 1.5, out: 7.5 },
  "gemini-4-hydrogen": { in: 1.5, out: 7.5 }
};
// Unknown model → the priciest text rate in the table (the gemini-3.5-flash
// row, at or above every tier we deploy), so the fuse never undercounts.
// Must stay in lockstep with
// src/lib/billing/ai-spend-meter.ts's DEFAULT_GEMINI_PRICE_PER_1M.
export const DEFAULT_GEMINI_PRICE_PER_1M = { in: 1.5, out: 9.0 };

// Tier-derived shared spend cap. Starter gets a lower included AI budget ($5)
// than Standard/Enterprise ($10). Kept as a pure helper so the SMS worker (and
// its unit test) and the platform/VPS mirrors all trip the shared fuse at the
// same total. Must stay in lockstep with src/lib/db/chat-usage.ts
// (chatSpendBaseCapMicrosForTier) and vps/chat-worker/worker.mjs.
export const STARTER_CHAT_SPEND_CAP_MICROS = 5_000_000; // $5
export const DEFAULT_CHAT_SPEND_CAP_MICROS = 10_000_000; // $10

export function capMicrosForTier(
  tier: string | null | undefined,
  baseCapMicros: number,
  starterCapMicros: number = STARTER_CHAT_SPEND_CAP_MICROS
): number {
  return tier === "starter" ? starterCapMicros : baseCapMicros;
}

/**
 * Exact cost (micro-USD) from billed token counts (`usageMetadata`).
 * `outputTokens` must already include thinking tokens, Google bills them at
 * the output rate. Negative inputs clamp to 0.
 */
export function geminiCostMicrosFromTokens(
  model: string,
  promptTokens: number,
  outputTokens: number
): number {
  const price = GEMINI_PRICES_PER_1M[model.trim()] ?? DEFAULT_GEMINI_PRICE_PER_1M;
  return Math.ceil(
    Math.max(0, promptTokens) * price.in + Math.max(0, outputTokens) * price.out
  );
}

export type SmsTurnPlan = {
  /** Agent to enter for this turn (null → omit startAgent, use workflow default). */
  startAgent: string | null;
  /** Force a stateless Rowboat call (drop conversationId/state) so startAgent is honored. */
  stateless: boolean;
  /** Whether this turn should be metered (Gemini turns yes, local $0 turns no). */
  meter: boolean;
  /**
   * True when the turn must NOT run at all: the tenant is over cap AND has no
   * local fallback agent (kvm1 hardware ships no Ollama). Running Gemini
   * anyway would defeat the fuse (unbounded spend), so the caller completes
   * the job without an AI reply. The fuse-tripped owner alert has already
   * fired from the spend meter, so the owner knows why replies stopped.
   */
  refuse: boolean;
};

/**
 * Decide how to run this SMS turn given the cap decision.
 *
 * Under cap: resume normally on the Gemini-backed agent. Continued threads are
 * already bound to it (and new threads default to it), so we keep the call
 * STATEFUL (caller passes the stored conversationId) and meter the turn.
 *
 * Over cap: Rowboat IGNORES `startAgent` whenever a conversationId is supplied,
 * it resumes the agent the thread was first bound to, so the only way to switch
 * an existing thread to the local agent is to drop the continuation. We force a
 * STATELESS turn on the local agent; it is $0 (not metered) and intentionally
 * degraded (relies on the customer preamble for context). This is a rare safety
 * state, and we deliberately do NOT persist the local turn's conversationId so
 * the thread resumes on Gemini once the period resets.
 *
 * Over cap with NO local agent (kvm1 hardware, see `tenantHasLocalModel`):
 * refuse the turn entirely. Continuing on Gemini would silently disable the
 * fuse; degrading is impossible because the local model was never installed.
 */
export function pickSmsTurn(opts: {
  overCap: boolean;
  geminiAgent: string | null;
  localAgent: string | null;
}): SmsTurnPlan {
  if (opts.overCap && opts.localAgent) {
    return { startAgent: opts.localAgent, stateless: true, meter: false, refuse: false };
  }
  if (opts.overCap) {
    return { startAgent: null, stateless: false, meter: false, refuse: true };
  }
  return { startAgent: opts.geminiAgent || null, stateless: false, meter: true, refuse: false };
}

/**
 * Whether this tenant's VPS hardware carries a local Ollama model the SMS
 * path can degrade to over cap (mirrors `vpsSizeHasLocalModel` in
 * src/lib/vps/size.ts: only kvm1 ships without Ollama).
 *
 * Deliberately keyed on the EXPLICIT `businesses.vps_size` pin only, a null
 * pin means the tenant predates pin persistence and was provisioned on
 * legacy kvm2/kvm8 hardware that DOES have the local model, so the refuse
 * path must not fire for them. Every kvm1 box is provisioned after the
 * orchestrator started persisting the resolved size (see
 * src/lib/provisioning/orchestrate.ts), so kvm1 tenants always carry the
 * explicit pin.
 */
export function tenantHasLocalModel(vpsSize: string | null | undefined): boolean {
  return vpsSize !== "kvm1";
}

/** Start of the current UTC month, ISO, fallback period key when no subscription. */
export function monthStartIso(now: Date = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

// --- IO helpers (minimal structural Supabase client; see telemetry.ts) -------

type DbResult = { data: unknown; error: { message: string } | null };

// Mirrors supabase-js's two-stage builder: `from()` exposes the table verbs
// (select/update), and only the result of those exposes the row filters. Modeling
// it this way (rather than a single flat QueryBuilder) lets the real
// PostgrestQueryBuilder satisfy this interface structurally, it has no
// eq/is/order directly on the from() result either.
interface FilterBuilder extends PromiseLike<DbResult> {
  eq(col: string, val: unknown): FilterBuilder;
  is(col: string, val: unknown): FilterBuilder;
  order(col: string, opts: { ascending: boolean }): FilterBuilder;
  limit(n: number): FilterBuilder;
  maybeSingle(): PromiseLike<DbResult>;
}

interface QueryBuilder {
  select(cols?: string): FilterBuilder;
  update(values: Record<string, unknown>): FilterBuilder;
}

export interface SpendSupabase {
  from(table: string): QueryBuilder;
  // PromiseLike (not Promise) so supabase-js's thenable PostgrestFilterBuilder
  // satisfies the interface structurally (same approach as _shared/cap_alerts.ts).
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<DbResult>;
}

/**
 * Billing-period key for chat spend: the current MONTH-window within the
 * subscription's Stripe period, so the fuse resets monthly even on prepaid
 * 12/24-month plans (whose Stripe period spans the whole term). For monthly
 * subs the window equals the period, so existing tenants' keys are unchanged.
 * Falls back to the start of the current UTC month when there's no
 * subscription row. Never throws.
 */
export async function resolveChatPeriodStart(
  supabase: SpendSupabase,
  businessId: string
): Promise<string> {
  try {
    const { data } = await supabase
      .from("subscriptions")
      .select("stripe_current_period_start")
      .eq("business_id", businessId)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    const row = data as { stripe_current_period_start?: string } | null;
    if (row?.stripe_current_period_start) {
      return deriveMonthlyQuotaWindow(row.stripe_current_period_start, Date.now()).startIso;
    }
  } catch {
    // fall through to month-start
  }
  return monthStartIso();
}

/** Combined chat spend (micro-USD) for this tenant + period. Throws on hard read error. */
export async function readChatSpendMicros(
  supabase: SpendSupabase,
  businessId: string,
  periodStart: string
): Promise<number> {
  const { data, error } = await supabase
    .from("owner_chat_model_spend")
    .select("spend_micros")
    .eq("business_id", businessId)
    .eq("period_start", periodStart)
    .maybeSingle();
  if (error) throw new Error(error.message);
  const row = data as { spend_micros?: number | string } | null;
  return Number(row?.spend_micros ?? 0);
}

/**
 * Purchased spend credit currently active for this business (micro-USD).
 * Comes from `chat_spend_credit_grants` via the `chat_active_credit_micros`
 * RPC; credit RAISES the period cap (base + credits) rather than being
 * consumed per turn. Returns 0 on any failure, the base cap still applies,
 * so a read blip can never mint free headroom.
 */
export async function readActiveChatCreditMicros(
  supabase: SpendSupabase,
  businessId: string
): Promise<number> {
  try {
    const { data, error } = await supabase.rpc("chat_active_credit_micros", {
      p_business_id: businessId
    });
    if (error) return 0;
    const n = Number(data ?? 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

/**
 * Effective shared AI budget for one business: the tier base ($5 starter,
 * otherwise `baseCapMicros`, usually the $10 standard cap) plus active
 * purchased credit (`chat_spend_credit_grants`). AiFlow's spend gate,
 * image-generation headroom check, and `owner_chat_record_spend`'s
 * `p_cap_micros` all use this number, the same total `resolveSmsChatCap`
 * trips against once the caller has applied the tier base.
 *
 * Never throws. A businesses read that throws or returns no tier uses the
 * caller-supplied base (not the starter cap). Credit failures return 0
 * inside `readActiveChatCreditMicros`, so a blip cannot mint headroom.
 */
async function readBusinessTier(
  supabase: SpendSupabase,
  businessId: string
): Promise<string | null> {
  try {
    const { data } = await supabase
      .from("businesses")
      .select("tier")
      .eq("id", businessId)
      .maybeSingle();
    const raw = (data as { tier?: unknown } | null)?.tier;
    return typeof raw === "string" ? raw : null;
  } catch {
    return null;
  }
}

export async function effectiveChatCapMicros(
  supabase: SpendSupabase,
  businessId: string,
  baseCapMicros: number
): Promise<number> {
  const tier = await readBusinessTier(supabase, businessId);
  const credits = await readActiveChatCreditMicros(supabase, businessId);
  return capMicrosForTier(tier, baseCapMicros) + credits;
}

/** What the tenant chose for over-cap turns. Default 'local'. */
export type OverCapBehavior = "local" | "pause";

/**
 * Parse a stored over_cap_behavior value. Null (a pre-migration row) means
 * the migration default, 'local'. An unknown string falls back to 'local'
 * (Brian's default): local mode sends the short handoff line once per
 * conversation per cap period instead of a flat refusal, so a corrupt
 * value must never silently pause a tenant that never chose pause. Mirrors
 * parseOverCapBehavior in src/lib/dashboard-chat/local-gate.ts and
 * supabase/functions/_shared/local_gate.ts.
 */
export function parseOverCapBehavior(value: unknown): OverCapBehavior {
  if (value === null || value === undefined) return "local";
  if (value === "local") return "local";
  if (value === "pause") return "pause";
  return "local";
}

/**
 * Read one tenant's over-cap choice from businesses.over_cap_behavior.
 * Callers only read this once the cap is actually hit, so under-cap turns
 * pay no extra read. Never throws: on any read error it falls back to
 * 'local', Brian's default, so a DB blip can never silently pause a tenant
 * that never chose pause.
 */
export async function resolveOverCapBehavior(
  supabase: SpendSupabase,
  businessId: string
): Promise<OverCapBehavior> {
  try {
    const { data, error } = await supabase
      .from("businesses")
      .select("over_cap_behavior")
      .eq("id", businessId)
      .maybeSingle();
    if (error) return "local";
    const raw = (data as { over_cap_behavior?: unknown } | null)?.over_cap_behavior;
    return parseOverCapBehavior(raw);
  } catch {
    return "local";
  }
}

export type CapDecision = {
  periodStart: string | null;
  overCap: boolean;
  /** Base cap + active purchased credit; what the meter should trip against. */
  effectiveCapMicros: number;
};

/**
 * Resolve the cap decision for the SMS turn about to run. Never throws, on any
 * read failure it fails OPEN (overCap=false → Gemini), and returns the period it
 * resolved so post-turn metering can reuse it without a second subscription read.
 * The cap compared against is `base cap + active purchased credit`
 * (chat_spend_credit_grants), so a Gemini pack purchase immediately restores
 * cloud-model replies.
 */
export async function resolveSmsChatCap(
  supabase: SpendSupabase,
  businessId: string,
  opts: { capMicros: number; enabled: boolean }
): Promise<CapDecision> {
  if (!opts.enabled) {
    return { periodStart: null, overCap: false, effectiveCapMicros: opts.capMicros };
  }
  try {
    const periodStart = await resolveChatPeriodStart(supabase, businessId);
    const spent = await readChatSpendMicros(supabase, businessId, periodStart);
    const credits = await readActiveChatCreditMicros(supabase, businessId);
    const effectiveCapMicros = opts.capMicros + credits;
    return { periodStart, overCap: spent >= effectiveCapMicros, effectiveCapMicros };
  } catch {
    return { periodStart: null, overCap: false, effectiveCapMicros: opts.capMicros };
  }
}

// NOTE: SMS spend is no longer metered in this module. Exact billed tokens for
// every Gemini turn (owner chat / SMS / summarizers) are recorded by the
// llm-router sidecar → /api/internal/meter-gemini-spend → owner_chat_model_spend,
// and the cap-tripped owner alert fires there too (via _shared/cap_alerts.ts).
// This module now only provides the cap READ (resolveSmsChatCap) the SMS worker
// uses to route Gemini→local once the shared period cap is hit.
