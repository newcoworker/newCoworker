/**
 * Drip pacing for bulk AiFlow enrollments.
 *
 * A flow with `definition.drip.intervalMinutes` spaces first sends at least
 * that far apart. The slot is written to `context.drip_slot_at` AND to
 * `earliest_claim_at`. The next enrollment anchors on the latest of those
 * markers among THIS flow's queued step-0 runs, and on nothing else.
 *
 * A follow-up hold, a quiet-hours deferral, and any run past step 0 also
 * write `earliest_claim_at`. Those used to become the anchor (one held
 * step-2 run pushed a 99-person tag batch days out). They are not markers,
 * so they cannot move the queue. Canceled, failed, and done runs are
 * excluded by the `status = queued` filter.
 *
 * Node (`src/lib/ai-flows/db.ts`) and Edge (contact events, the birthday
 * sweep) both call this module so the two paths cannot drift.
 */
import { timeWindowDecision, type FlowTimeWindowConfig } from "./quiet_hours.ts";

/** Context key written when a drip slot is assigned. ISO-8601 UTC. */
export const DRIP_SLOT_AT_KEY = "drip_slot_at";

/**
 * Context key written when a follow-up start date holds the run past its
 * drip slot. Re-pace skips these. The hold is not an anchor.
 */
export const FOLLOW_UP_HOLD_UNTIL_KEY = "follow_up_hold_until";

/**
 * A queued marker further out than (queued drip-slotted count x interval)
 * plus this slack is ignored. The queue then starts at now, or at the next
 * open window. 15 minutes covers clock skew without letting a multi-day
 * hold survive the cap.
 */
export const DRIP_ANCHOR_SLACK_MS = 15 * 60_000;

/** Page size for the anchor read. Matches the API's 1000-row cap. */
export const DRIP_ANCHOR_PAGE = 1000;

export type DripWindow = FlowTimeWindowConfig;

export type DripPlan = {
  /** Written to earliest_claim_at. Null means claimable immediately. */
  earliestClaimAt: string | null;
  /** Written to context.drip_slot_at. Null means this run is not an anchor. */
  dripSlotAt: string | null;
  /** Written to context.follow_up_hold_until when a start date holds the run. */
  followUpHoldUntil: string | null;
};

export type DripAnchor = {
  /** Latest finite drip_slot_at among the queued step-0 markers, or null. */
  anchorMs: number | null;
  /** How many of those markers parsed to a finite instant. */
  queuedCount: number;
};

/** Interval in ms, or null when drip is off or the value is not a real minute count. */
export function dripIntervalMs(intervalMinutes: unknown): number | null {
  if (typeof intervalMinutes !== "number" || !Number.isFinite(intervalMinutes) || intervalMinutes < 1) {
    return null;
  }
  return intervalMinutes * 60_000;
}

/**
 * The earliest instant a new first send may use: now when the flow window
 * is open (or there is no window), otherwise the next time it opens.
 * A bad window fails open inside timeWindowDecision, same as the worker.
 */
export function dripFloorMs(nowMs: number, window?: DripWindow | null): number {
  if (!window) return nowMs;
  const decision = timeWindowDecision(nowMs, window);
  return decision.allowed ? nowMs : decision.resumeAtMs;
}

/**
 * Next first-send slot.
 *
 * The anchor counts only when it is at or before floor + count * interval
 * + slack. A marker days out (a hold that was wrongly stamped, or a queue
 * poisoned before this rule) is dropped and the batch starts at the floor.
 * The floor is now during an open window and the next open otherwise, so a
 * legitimate overnight queue (slots sitting at tomorrow's open) stays
 * inside the cap.
 */
export function nextDripSlotMs(args: {
  nowMs: number;
  intervalMs: number;
  anchorMs: number | null;
  queuedCount: number;
  window?: DripWindow | null;
  slackMs?: number;
}): number {
  const floor = dripFloorMs(args.nowMs, args.window);
  if (!Number.isFinite(args.intervalMs) || args.intervalMs <= 0) return floor;
  const slack = args.slackMs ?? DRIP_ANCHOR_SLACK_MS;
  const count = Number.isFinite(args.queuedCount) ? Math.max(0, args.queuedCount) : 0;
  const cap = floor + count * args.intervalMs + slack;
  const anchor = args.anchorMs;
  const usable = anchor !== null && Number.isFinite(anchor) && anchor <= cap ? anchor : null;
  if (usable === null) return floor;
  return Math.max(floor, usable + args.intervalMs);
}

/**
 * Decide the claim time and whether this enrollment is itself an anchor.
 *
 * An explicit caller slot (lead-backlog drip) wins and, when the flow has
 * drip configured, is the marker. A follow-up start date later than the
 * drip slot holds THIS run and does not mark it, so the next enrollment
 * does not wait out that person's delay. When the drip slot is already
 * later, the slot wins (the delay is not pulled forward, and neither is
 * the slot).
 */
export function planDripEnrollment(args: {
  nowMs: number;
  intervalMinutes: unknown;
  anchorMs: number | null;
  queuedCount: number;
  window?: DripWindow | null;
  notBeforeIso?: string | null;
  explicitClaimIso?: string | null;
}): DripPlan {
  const explicitMs = args.explicitClaimIso ? Date.parse(args.explicitClaimIso) : Number.NaN;
  const intervalMs = dripIntervalMs(args.intervalMinutes);
  if (Number.isFinite(explicitMs)) {
    const iso = new Date(explicitMs).toISOString();
    return {
      earliestClaimAt: iso,
      dripSlotAt: intervalMs ? iso : null,
      followUpHoldUntil: null
    };
  }
  const notBeforeMs = args.notBeforeIso ? Date.parse(args.notBeforeIso) : Number.NaN;
  if (!intervalMs) {
    if (!Number.isFinite(notBeforeMs)) {
      return { earliestClaimAt: null, dripSlotAt: null, followUpHoldUntil: null };
    }
    const iso = new Date(notBeforeMs).toISOString();
    return { earliestClaimAt: iso, dripSlotAt: null, followUpHoldUntil: iso };
  }
  const slotMs = nextDripSlotMs({
    nowMs: args.nowMs,
    intervalMs,
    anchorMs: args.anchorMs,
    queuedCount: args.queuedCount,
    window: args.window
  });
  const slotIso = new Date(slotMs).toISOString();
  if (Number.isFinite(notBeforeMs) && notBeforeMs > slotMs) {
    const holdIso = new Date(notBeforeMs).toISOString();
    return { earliestClaimAt: holdIso, dripSlotAt: null, followUpHoldUntil: holdIso };
  }
  return { earliestClaimAt: slotIso, dripSlotAt: slotIso, followUpHoldUntil: null };
}

/** Context keys to merge onto a new run. Empty when this enrollment is unmarked. */
export function dripContextFields(plan: DripPlan): Record<string, string> {
  const fields: Record<string, string> = {};
  if (plan.dripSlotAt) fields[DRIP_SLOT_AT_KEY] = plan.dripSlotAt;
  if (plan.followUpHoldUntil) fields[FOLLOW_UP_HOLD_UNTIL_KEY] = plan.followUpHoldUntil;
  return fields;
}

/**
 * Drop the drip marker and record the hold, keeping every other context key
 * (the trigger payload included). A held run must not stay in the anchor set.
 */
export function contextAfterFollowUpHold(
  context: Record<string, unknown> | null | undefined,
  holdIso: string
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(context ?? {}) };
  delete next[DRIP_SLOT_AT_KEY];
  next[FOLLOW_UP_HOLD_UNTIL_KEY] = holdIso;
  return next;
}

/**
 * Re-pace touches queued step-0 drip sends only.
 *
 * Eligible: a drip marker whose claim time was not pushed past the slot,
 * or a legacy queued step-0 row that has a claim time and no follow-up
 * hold (the rows written before the marker existed). A hold, a claim
 * pushed past the slot (quiet hours, a follow-up delay), any later step,
 * and any non-queued status are left alone.
 */
export function isDripRepaceEligible(run: {
  status: string;
  current_step: number;
  earliest_claim_at?: string | null;
  context?: Record<string, unknown> | null;
}): boolean {
  if (run.status !== "queued" || run.current_step !== 0) return false;
  const ctx = run.context ?? {};
  const hold = ctx[FOLLOW_UP_HOLD_UNTIL_KEY];
  if (typeof hold === "string" && Number.isFinite(Date.parse(hold))) return false;
  const claimMs = run.earliest_claim_at ? Date.parse(run.earliest_claim_at) : Number.NaN;
  const slot = ctx[DRIP_SLOT_AT_KEY];
  if (typeof slot === "string") {
    const slotMs = Date.parse(slot);
    if (!Number.isFinite(slotMs)) return Number.isFinite(claimMs);
    if (Number.isFinite(claimMs) && claimMs > slotMs + 1000) return false;
    return true;
  }
  return Number.isFinite(claimMs);
}

type AnchorRow = { context?: { drip_slot_at?: unknown } | null };

/**
 * Latest drip marker and how many queued step-0 markers this flow has.
 *
 * Filters, all required:
 *   status = queued (canceled / failed / done never anchor)
 *   current_step = 0 (a later step waiting on a delay never anchors)
 *   context.drip_slot_at is not null (holds and quiet-hours deferrals
 *   that only wrote earliest_claim_at never anchor)
 *
 * Throws on a read error so the caller can fail open (enqueue now, no
 * marker) instead of pacing off an empty answer that is really a failure.
 */
export async function readDripAnchor(
  // deno-lint-ignore no-explicit-any
  supabase: { from: (table: string) => any },
  flowId: string,
  businessId: string
): Promise<DripAnchor> {
  const slots: number[] = [];
  for (let offset = 0; ; offset += DRIP_ANCHOR_PAGE) {
    const { data, error } = await supabase
      .from("ai_flow_runs")
      .select("context")
      .eq("flow_id", flowId)
      .eq("business_id", businessId)
      .eq("status", "queued")
      .eq("current_step", 0)
      .not(`context->>${DRIP_SLOT_AT_KEY}`, "is", null)
      .order("id", { ascending: true })
      .range(offset, offset + DRIP_ANCHOR_PAGE - 1);
    if (error) throw new Error(error.message);
    const batch = (data ?? []) as AnchorRow[];
    for (const row of batch) {
      const raw = row.context?.drip_slot_at;
      const ms = typeof raw === "string" ? Date.parse(raw) : Number.NaN;
      if (Number.isFinite(ms)) slots.push(ms);
    }
    if (batch.length < DRIP_ANCHOR_PAGE) break;
  }
  if (slots.length === 0) return { anchorMs: null, queuedCount: 0 };
  return { anchorMs: Math.max(...slots), queuedCount: slots.length };
}
