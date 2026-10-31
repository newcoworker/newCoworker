/**
 * Drip pacing for bulk AiFlow enrollments.
 *
 * A flow with `definition.drip.intervalMinutes` spaces first sends at least
 * that far apart. The slot is written to `context.drip_slot_at` AND to
 * `earliest_claim_at`. The next enrollment anchors on the latest queued
 * step-0 slot of THIS flow. A marker wins. A row enrolled before the
 * marker existed anchors on `earliest_claim_at`.
 *
 * A follow-up hold (`context.follow_up_hold_until`) and any run past step 0
 * also write `earliest_claim_at`. Those used to become the anchor (one held
 * step-2 run pushed a 99-person tag batch days out). They are not anchors.
 * Canceled, failed, and done runs are excluded by `status = queued`.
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
  /** Latest queued step-0 slot (marker, otherwise claim time), or null. */
  anchorMs: number | null;
  /** Earliest of those same slots, or null when nothing is queued. */
  firstSlotMs: number | null;
  /** How many of those markers parsed to a finite instant. */
  queuedCount: number;
};

export type DripQueueEstimate = {
  queuedCount: number;
  /** When the first queued send can go out. */
  firstSendMs: number;
  /** When the last queued send can go out, after the window and the interval. */
  lastSendMs: number;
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

/**
 * Pull an instant into the flow window. A closed window waits until the
 * next open, the same decision the worker uses before a send. No window,
 * or a window that fails open, keeps the instant.
 */
function snapSendToWindow(ms: number, window?: DripWindow | null): number {
  if (!window) return ms;
  const decision = timeWindowDecision(ms, window);
  if (decision.allowed) return ms;
  // A 24h hop across the autumn clock change can land an hour before the
  // window actually opens. One more check pulls that instant forward.
  const again = timeWindowDecision(decision.resumeAtMs, window);
  return again.allowed ? decision.resumeAtMs : again.resumeAtMs;
}

/**
 * One interval later, unless that instant is outside the window. Then the
 * next send is the next time the window opens, not a slot the worker would
 * only defer.
 */
function stepDripSend(prevMs: number, intervalMs: number, window?: DripWindow | null): number {
  const candidate = prevMs + intervalMs;
  if (!window) return candidate;
  const decision = timeWindowDecision(candidate, window);
  if (decision.allowed) return candidate;
  const again = timeWindowDecision(decision.resumeAtMs, window);
  return again.allowed ? decision.resumeAtMs : again.resumeAtMs;
}

/**
 * When the queued drip sends will go out.
 *
 * The first send is the earliest slot, or now when that slot is already
 * claimable, then snapped into the window. The last send walks one interval
 * per remaining person. A step that would land outside the window jumps to
 * the next open instant. Returns null when drip is off or the queue is empty.
 */
export function estimateDripQueue(args: {
  nowMs: number;
  intervalMs: number;
  queuedCount: number;
  earliestSlotMs: number | null;
  window?: DripWindow | null;
}): DripQueueEstimate | null {
  if (!Number.isFinite(args.intervalMs) || args.intervalMs <= 0) return null;
  const count = Math.floor(args.queuedCount);
  if (!Number.isFinite(count) || count < 1) return null;
  const earliest =
    args.earliestSlotMs !== null && Number.isFinite(args.earliestSlotMs)
      ? args.earliestSlotMs
      : null;
  const startFrom = earliest === null ? args.nowMs : Math.max(earliest, args.nowMs);
  const firstSendMs = snapSendToWindow(startFrom, args.window);
  let lastSendMs = firstSendMs;
  for (let i = 1; i < count; i++) {
    lastSendMs = stepDripSend(lastSendMs, args.intervalMs, args.window);
  }
  return { queuedCount: count, firstSendMs, lastSendMs };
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

/** A follow-up start date, not a quiet-hours push and not a bare claim time. */
function isFollowUpHold(context: Record<string, unknown> | null | undefined): boolean {
  const hold = context?.[FOLLOW_UP_HOLD_UNTIL_KEY];
  return typeof hold === "string" && Number.isFinite(Date.parse(hold));
}

/**
 * Re-pace touches every queued step-0 run that is not a follow-up hold.
 *
 * The marker is optional. Rows enrolled before `drip_slot_at` existed are
 * included, and the rewrite stamps the marker. A hold, any later step, and
 * any non-queued status are left alone.
 */
export function isDripRepaceEligible(run: {
  status: string;
  current_step: number;
  /** Present on real rows. Eligibility does not read it: a missing marker still qualifies. */
  earliest_claim_at?: string | null;
  context?: Record<string, unknown> | null;
}): boolean {
  if (run.status !== "queued" || run.current_step !== 0) return false;
  return !isFollowUpHold(run.context);
}

type AnchorRow = {
  earliest_claim_at?: string | null;
  context?: Record<string, unknown> | null;
};

/**
 * The instant this queued step-0 row occupies in the drip chain, or null
 * when it is a follow-up hold or has no usable time.
 *
 * A marker wins over earliest_claim_at, so a later quiet-hours push on a
 * marked run does not become the anchor. A legacy row has no marker: its
 * claim time is the slot the old pacer wrote.
 */
function dripAnchorInstantMs(row: AnchorRow): number | null {
  const context = row.context ?? undefined;
  if (isFollowUpHold(context)) return null;
  const slot = context?.drip_slot_at;
  if (typeof slot === "string") {
    const slotMs = Date.parse(slot);
    if (Number.isFinite(slotMs)) return slotMs;
  }
  if (typeof row.earliest_claim_at === "string") {
    const claimMs = Date.parse(row.earliest_claim_at);
    if (Number.isFinite(claimMs)) return claimMs;
  }
  return null;
}

/** Same rule the ai_flow_drip_anchor SQL function applies, for tests and mocks. */
export function summarizeDripAnchor(rows: readonly AnchorRow[]): DripAnchor {
  const slots: number[] = [];
  for (const row of rows) {
    const ms = dripAnchorInstantMs(row);
    if (ms !== null) slots.push(ms);
  }
  if (slots.length === 0) return { anchorMs: null, firstSlotMs: null, queuedCount: 0 };
  return {
    anchorMs: Math.max(...slots),
    firstSlotMs: Math.min(...slots),
    queuedCount: slots.length
  };
}

type DripAnchorRpcRow = {
  anchor?: string | null;
  first_slot?: string | null;
  queued_count?: number | string | null;
};

/**
 * Latest drip slot and how many queued step-0 drip sends this flow has.
 *
 * One aggregate (`ai_flow_drip_anchor`), not a page of context blobs.
 * A bulk enrollment used to re-read every earlier marker, once per new
 * run. The function returns the max slot, the min slot, and the count.
 *
 * Filters, applied in SQL:
 *   status = queued (canceled / failed / done never anchor)
 *   current_step = 0 (a later step waiting on a delay never anchors)
 * A missing drip_slot_at does not drop the row. Legacy first sends anchor
 * on earliest_claim_at. A follow_up_hold_until row is not an anchor.
 *
 * Throws on a read error so the caller can fail open (enqueue now, no
 * marker) instead of pacing off an empty answer that is really a failure.
 */
type DripAnchorRpcResult = {
  data?: unknown;
  error?: { message?: string } | null;
};

export async function readDripAnchor(
  // The service client returns a thenable builder, not a bare Promise.
  supabase: {
    rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<DripAnchorRpcResult>;
  },
  flowId: string,
  businessId: string
): Promise<DripAnchor> {
  const { data, error } = await supabase.rpc("ai_flow_drip_anchor", {
    p_flow_id: flowId,
    p_business_id: businessId
  });
  if (error) throw new Error(error.message);
  const row = (Array.isArray(data) ? data[0] : data) as DripAnchorRpcRow | null;
  const countRaw = row?.queued_count;
  const queuedCount = typeof countRaw === "number" ? countRaw : Number(countRaw);
  const anchorMs = row?.anchor ? Date.parse(row.anchor) : Number.NaN;
  const firstMs = row?.first_slot ? Date.parse(row.first_slot) : Number.NaN;
  return {
    anchorMs: Number.isFinite(anchorMs) ? anchorMs : null,
    firstSlotMs: Number.isFinite(firstMs) ? firstMs : null,
    queuedCount: Number.isFinite(queuedCount) ? queuedCount : 0
  };
}
