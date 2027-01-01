/**
 * A named "1, <lead>" that missed every live offer and the 24-hour late
 * claim. The Oct 2026 incident: the owner replied "1, Fred Stewart" about
 * 36 hours after "Reply 1 and I'll call you, then connect Fred". Nothing
 * was live, the late window had closed, and the text was relayed to Fred.
 *
 * This matcher searches expired offer and warm-call runs from the last 7
 * days. A warm call that can still be rewound tells the owner to reply
 * CALL. CALL (see findArmedWarmCallRestart / applyWarmCallRestart) queues
 * the warm-call step again with last_event claim, which is the worker's
 * call-owner-then-connect path.
 */
import { looksLikeTimeframe } from "./claim_timeframe.ts";
import {
  askBackLabels,
  leadLabelFromVars,
  leadPhoneFromVars,
  isOfferAnswerText,
  matchNamedOfferReply,
  normalizeLeadName,
  type OfferCandidate
} from "./offer_identity.ts";
import { routingOfContext, type OfferRouting } from "./routing.ts";

/** How far back an expired offer can still be named. */
export const EXPIRED_CLAIM_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Offers younger than this still belong to the late-claim matcher. This
 * search is the gap after that window. Equal to the webhook's 24h constant.
 */
export const EXPIRED_CLAIM_AFTER_MS = 24 * 60 * 60 * 1000;

/** How long a "Reply CALL" arm stays usable. */
export const EXPIRED_CALL_PROMPT_FRESHNESS_MS = 24 * 60 * 60 * 1000;

export type ExpiredClaimRun = {
  id: string;
  context: Record<string, unknown> | null;
  awaiting_agent_e164: string | null;
  updated_at: string;
  revision: number;
};

export type ExpiredClaimHit = {
  run: ExpiredClaimRun;
  label: string;
  /** Digits only, "" when the run never captured a phone. */
  phone: string;
  expiredAtMs: number;
  /** True when CALL can rewind this run onto the warm-call step. */
  warmRestart: boolean;
  stepIndex: number;
  /**
   * The parked step asked "did you speak". Name matching for it keeps
   * the strict full first-name or full-name rule, so a prefix or
   * surname the live strict matcher rejected cannot resolve the same
   * lead here (Bugbot, PR #2599 round 4).
   */
  spokeCheck: boolean;
};

export type ExpiredClaimResolution =
  | { outcome: "warm"; hit: ExpiredClaimHit }
  | { outcome: "closed"; hit: ExpiredClaimHit }
  | { outcome: "ambiguous"; labels: string[] }
  | { outcome: "none" };

export function isWarmCallRestartCommand(body: string): boolean {
  const command = body.trim().replace(/^[*'"]+|[*'"]+$/g, "").trim();
  return /^call[.!]?$/i.test(command);
}

export function formatExpiredClaimDate(expiredAtMs: number): string {
  if (!Number.isFinite(expiredAtMs)) return "earlier";
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC"
  }).format(new Date(expiredAtMs));
}

export function expiredWarmCallNotice(name: string, expiredAtMs: number): string {
  const who = name.trim() || "that lead";
  return `That 'Reply 1' for ${who} expired ${formatExpiredClaimDate(expiredAtMs)}. Reply CALL to start the warm call now.`;
}

export function expiredOfferClosedNotice(name: string, expiredAtMs: number): string {
  const who = name.trim() || "that lead";
  return `That 'Reply 1' for ${who} expired ${formatExpiredClaimDate(expiredAtMs)}.`;
}

export function expiredClaimUnmatchedText(query: string): string {
  const name = query.trim() || "that";
  return `I didn't catch what you meant by "1, ${name}". What did you want me to do?`;
}

export function armExpiredWarmCallPrompt(
  routing: OfferRouting,
  from: string,
  nowMs: number
): void {
  routing.expired_call_prompt_at_ms = nowMs;
  routing.expired_call_owner_e164 = from;
}

/**
 * Stamp the routing the worker's warm-call step reads as "the owner just
 * claimed": last_event claim dials the owner, then connects the lead.
 * late_claim is set so the booking text, already sent when the 5-minute
 * window closed, is not sent again. Returns the rewind step, or null when
 * this run cannot be restarted.
 */
export function applyWarmCallRestart(routing: OfferRouting, from: string): number | null {
  if (routing.warm_call !== true) return null;
  if (typeof routing.step_index !== "number" || routing.step_index < 0) return null;
  routing.last_event = "claim";
  routing.late_claim = true;
  routing.reply_from = from;
  routing.offered = from;
  delete routing.claim_timeframe;
  delete routing.claim_named;
  delete routing.pass_reason;
  delete routing.expired_call_prompt_at_ms;
  delete routing.expired_call_owner_e164;
  return routing.step_index;
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function expiryMs(routing: OfferRouting, nowMs: number): number | null {
  const deadline = finite(routing.offer_deadline_ms);
  if (deadline != null && deadline > nowMs) return null;
  const ended = finite(routing.offer_ended_at_ms);
  if (ended != null) return ended;
  if (deadline != null && deadline <= nowMs) return deadline;
  return null;
}

function includesPhone(list: string[] | undefined, from: string): boolean {
  return Array.isArray(list) && list.includes(from);
}

function wasOfferedTo(routing: OfferRouting, row: ExpiredClaimRun, from: string): boolean {
  if (routing.offered === from) return true;
  if (includesPhone(routing.offered_log, from)) return true;
  if (includesPhone(routing.offered_all, from)) return true;
  if (includesPhone(routing.tried, from)) return true;
  if (row.awaiting_agent_e164 === from) return true;
  return false;
}

function varsOf(context: Record<string, unknown>): Record<string, unknown> | undefined {
  const raw = context.vars;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  return raw as Record<string, unknown>;
}

function leadLabel(context: Record<string, unknown>, routing: OfferRouting): string {
  const fromVars = leadLabelFromVars(varsOf(context));
  if (fromVars) return fromVars;
  return (routing.warm_call_lead ?? "").trim();
}

function candidateOf(
  row: ExpiredClaimRun,
  from: string,
  nowMs: number
): ExpiredClaimHit | null {
  const context = row.context;
  if (!context) return null;
  const routing = routingOfContext(context);
  if (!routing) return null;
  if (!wasOfferedTo(routing, row, from)) return null;
  const expiredAtMs = expiryMs(routing, nowMs);
  if (expiredAtMs == null) return null;
  const age = nowMs - expiredAtMs;
  if (age < 0 || age <= EXPIRED_CLAIM_AFTER_MS || age > EXPIRED_CLAIM_WINDOW_MS) return null;
  const label = leadLabel(context, routing);
  if (!label) return null;
  const stepIndex =
    typeof routing.step_index === "number" && routing.step_index >= 0 ? routing.step_index : -1;
  return {
    run: row,
    label,
    phone: leadPhoneFromVars(varsOf(context)).replace(/\D/g, ""),
    expiredAtMs,
    warmRestart: routing.warm_call === true && stepIndex >= 0,
    stepIndex,
    spokeCheck: routing.spoke_check === true
  };
}

function better(a: ExpiredClaimHit, b: ExpiredClaimHit): ExpiredClaimHit {
  if (a.warmRestart !== b.warmRestart) return a.warmRestart ? a : b;
  if (a.expiredAtMs !== b.expiredAtMs) return a.expiredAtMs > b.expiredAtMs ? a : b;
  return a;
}

function collapseHits(hits: readonly ExpiredClaimHit[]): ExpiredClaimHit[] {
  const byName = new Map<string, ExpiredClaimHit[]>();
  for (const hit of hits) {
    const key = normalizeLeadName(hit.label);
    const group = byName.get(key);
    if (group) group.push(hit);
    else byName.set(key, [hit]);
  }
  const out: ExpiredClaimHit[] = [];
  for (const group of byName.values()) {
    const phones = new Set(group.map((hit) => hit.phone).filter((phone) => phone !== ""));
    if (phones.size <= 1) {
      out.push(group.reduce((a, b) => better(a, b)));
      continue;
    }
    const byPhone = new Map<string, ExpiredClaimHit[]>();
    for (const hit of group) {
      const bucket = byPhone.get(hit.phone);
      if (bucket) bucket.push(hit);
      else byPhone.set(hit.phone, [hit]);
    }
    for (const bucket of byPhone.values()) {
      out.push(bucket.reduce((a, b) => better(a, b)));
    }
  }
  return out;
}

/** Stored first name "Fred" answers a typed "Fred Stewart". */
function storedNameIsPrefix(label: string, query: string): boolean {
  const stored = normalizeLeadName(label);
  const typed = normalizeLeadName(query);
  if (!stored || !typed) return false;
  return typed.startsWith(`${stored} `);
}

function toOffer(hit: ExpiredClaimHit): OfferCandidate {
  return {
    runId: hit.run.id,
    leadLabel: hit.label,
    leadPhone: hit.phone,
    spokeCheck: hit.spokeCheck
  };
}

function pickNamed(
  list: readonly ExpiredClaimHit[],
  typed: string
):
  | { kind: "one"; hit: ExpiredClaimHit }
  | { kind: "ambiguous"; labels: string[] }
  | { kind: "none" } {
  const named = matchNamedOfferReply(
    list.map((hit, index) => ({ ...toOffer(hit), runId: String(index) })),
    typed,
    "1"
  );
  if (named.kind === "ambiguous") return { kind: "ambiguous", labels: named.labels };
  if (named.kind === "one") {
    return { kind: "one", hit: list[Number(named.runId)] };
  }
  const extended = list.filter((hit) => storedNameIsPrefix(hit.label, typed));
  if (extended.length > 1) {
    return { kind: "ambiguous", labels: askBackLabels(extended.map(toOffer)) };
  }
  if (extended.length === 1) return { kind: "one", hit: extended[0] };
  return { kind: "none" };
}

/**
 * Resolve "1, <name>" against expired offers. Digit other than "1", a blank
 * tail, and anything that reads as an ETA return "none" so the caller can
 * leave those replies alone. "none" is also "no lead answered to that name".
 */
export function matchExpiredClaimReply(args: {
  runs: readonly ExpiredClaimRun[];
  from: string;
  digit: string;
  timeframe: string;
  nowMs: number;
  /**
   * Reversed "<name>, <digit>" replies only: the candidate ids the
   * whole-word live match identified. When set, ONLY those runs may match;
   * the typed name must never rematch through matchOfferByLeadName, whose
   * punctuation flattening can close or arm a different lead than the
   * whole-word match picked after the matched run vanished between reads.
   */
  matchedRunIds?: readonly string[] | null;
}): ExpiredClaimResolution {
  if (args.digit !== "1") return { outcome: "none" };
  const typed = args.timeframe.trim();
  if (!typed || looksLikeTimeframe(typed) || isOfferAnswerText(typed)) {
    return { outcome: "none" };
  }
  const matchedIds = args.matchedRunIds;
  const runs = matchedIds ? args.runs.filter((row) => matchedIds.includes(row.id)) : args.runs;
  const hits: ExpiredClaimHit[] = [];
  for (const row of runs) {
    const hit = candidateOf(row, args.from, args.nowMs);
    if (hit) hits.push(hit);
  }
  if (hits.length === 0) return { outcome: "none" };
  const collapsed = collapseHits(hits);
  // Reversed reply: resolve directly from the filtered eligible hits and
  // never rematch the typed name through pickNamed, whose punctuation
  // flattening could close or arm a different lead, or collapse a real
  // ambiguity onto an exact flattened hit.
  if (matchedIds) {
    if (collapsed.length > 1) {
      return { outcome: "ambiguous", labels: askBackLabels(collapsed.map(toOffer)) };
    }
    const hit = collapsed[0];
    return hit.warmRestart ? { outcome: "warm", hit } : { outcome: "closed", hit };
  }
  const picked = pickNamed(collapsed, typed);
  if (picked.kind === "ambiguous") return { outcome: "ambiguous", labels: picked.labels };
  if (picked.kind === "none") return { outcome: "none" };
  return picked.hit.warmRestart
    ? { outcome: "warm", hit: picked.hit }
    : { outcome: "closed", hit: picked.hit };
}

/** The armed warm call CALL should reopen, newest arm first. */
export function findArmedWarmCallRestart(args: {
  runs: readonly ExpiredClaimRun[];
  from: string;
  nowMs: number;
}): ExpiredClaimRun | null {
  let best: { run: ExpiredClaimRun; at: number } | null = null;
  for (const run of args.runs) {
    const routing = routingOfContext(run.context);
    if (!routing) continue;
    if (routing.warm_call !== true) continue;
    if (routing.expired_call_owner_e164 !== args.from) continue;
    const at = finite(routing.expired_call_prompt_at_ms);
    if (at == null) continue;
    if (args.nowMs - at > EXPIRED_CALL_PROMPT_FRESHNESS_MS || args.nowMs < at) continue;
    if (typeof routing.step_index !== "number" || routing.step_index < 0) continue;
    if (!best || at > best.at) best = { run, at };
  }
  return best ? best.run : null;
}
