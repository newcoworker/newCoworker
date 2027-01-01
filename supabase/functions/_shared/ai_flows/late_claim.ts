/**
 * Pure matcher for a teammate's "1" claim reply against recent routed runs:
 * the precedence engine behind live claims, true late (retroactive) claims,
 * the first-to-claim yank, and the idempotent "already yours" re-ack.
 *
 * The webhook (telnyx-sms-inbound tryLateClaim) pre-fetches the candidate
 * rows and EXECUTES the decision `matchInboundLateClaim` returns. That
 * function also loads the claim surfaces that are not run rows (unowned-lead
 * alerts, booking invites, live offers outside this scan) and passes them in,
 * so a bare "1" cannot confirm the only grace lead while another surface is
 * still pending. Eligibility, bucket precedence, and the bare-"1"-only yank
 * rule live here where vitest can pin them down. Same pattern as stale_offer.ts.
 *
 * This path also honors a NAMED claim ("1, Aurora Anthony"). The live-offer
 * path in the webhook has read names since PR #1270, but it only looks at runs
 * still parked at the route step, so once an offer lapses the name had nowhere
 * to be read and fell through to the ETA reading. Observed on Amy Laidlaw
 * 2026-08-17: a teammate answered "1, Aurora Anthony" three hours after
 * Aurora's offer had completed, and the reply claimed an unrelated lead whose
 * run a sleep step had touched more recently, then texted the owner
 * "ETA to contact lead: Aurora Anthony". Recency is not a safe tiebreak when
 * the sender told us which lead they meant.
 */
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
import { looksLikeTimeframe } from "./claim_timeframe.ts";
import { OWNER_DIRECT_ACK_WINDOW_MS } from "./owner_direct.ts";
import { lookupLiveUnownedAlertsFor } from "../unowned_lead_alerts.ts";
import { lookupLiveBookingClaimsFor } from "../booking_claims.ts";
import { offerReplyPromptAtMs, timeOf } from "./reply_binding.ts";

// deno-lint-ignore no-explicit-any
type AnyClient = any;

/**
 * Cap on the sender's own parked offers, matching the webhook's live-offer
 * list. The late-claim scan is a different, wider query.
 */
const SENDER_LIVE_OFFER_LIMIT = 10;

/** The run-row shape the webhook fetches for the late-claim scan. */
export type LateClaimCandidate = {
  id: string;
  status: string;
  context: Record<string, unknown> | null;
  awaiting_agent_e164: string | null;
  current_step: number | null;
  updated_at: string;
  /**
   * Single-offer claim deadline column. Used as the offer-end clock only
   * while the run is still parked on the route step: a later AI-call park
   * reuses the column and must not refresh late-claim eligibility.
   */
  respond_by_at?: string | null;
  /** Optimistic-concurrency counter (bumped by DB trigger on every update). */
  revision: number;
};

export type LateClaimMatch = {
  /**
   * live, the sender's own active offer (any "1" form claims);
   * owner_ack, a finished keep-for-owner park: the owner's "1" is an
   *            acknowledgement, nothing re-opens (Jason Ellis, 2026-09-02);
 * late, the offer ended and the run is still in the grace window (re-open,
 *        claim/notify only, no step replay). Closed after owner fallback
 *        or once the flow has moved on;
   * yank, first-to-claim: an offer live with ANOTHER teammate that this
   *        sender was texted earlier; bare "1" only;
   * mine, the sender already holds this lead (idempotent re-ack).
   */
  kind: "live" | "owner_ack" | "late" | "yank" | "mine";
  row: LateClaimCandidate;
  /** Rewind target (routing.step_index); -1 for "mine" (nothing re-opens). */
  stepIndex: number;
  /**
   * Set when the comma'd text resolved to THIS lead's name instead of an ETA.
   * The caller must not stamp it as `routing.claim_timeframe`: doing so texts
   * the owner "ETA to contact lead: <a person's name>" and zeroes
   * `claimed_agent_eta_minutes`, which also disables the first-to-claim yank.
   */
  namedLabel?: string;
};

/**
 * What a "1" reply resolved to. Ambiguity is its own outcome rather than a
 * null: naming two leads that both answer to what was typed must ASK, and a
 * null would instead fall through to the stale-offer ack.
 */
export type LateClaimResolution =
  | {
      outcome: "match";
      match: LateClaimMatch;
      /**
       * Lead name to confirm back ("Got it, <name> is yours"). Set only when
       * the sender NAMED a lead and had more than one to choose from, which
       * is the live path's rule too: with a single candidate they already
       * know what they took, and acking every claim would add a text per lead
       * per tenant.
       */
      ackLabel?: string;
    }
  | {
      outcome: "ambiguous";
      labels: string[];
      /**
       * Bare-digit ambiguity only. Offer-text times of the leads and
       * surfaces that made the "1" ambiguous. A null entry is a lapsed
       * lead with no send stamp. Named ambiguity omits these fields.
       */
      offerPromptAtMs?: (number | null)[];
      /**
       * True when an alert, booking, or outside live offer could not be
       * timed, or that read failed. The caller must not yield to an
       * approval in that case. Omitted for a named ambiguity.
       */
      unknownOfferClock?: boolean;
    }
  /**
   * The sender named a lead that is not among the ones they can claim, and
   * the text does not read as an ETA either. Distinct from "none" because
   * nothing may be claimed on their behalf: falling through would stamp the
   * name as a timeframe and take whichever run was touched last.
   */
  | {
      outcome: "unmatched";
      /** What they typed, echoed back so they can see what we looked for. */
      query: string;
      /** Display labels of what they COULD still claim, newest first. */
      labels: string[];
      /** Set when the named lead is one a teammate took first. */
      claimedElsewhere?: { label: string; claimedName: string };
    }
  | { outcome: "none" };

/** Bucket precedence as a sortable rank: live → owner_ack → late → yank → mine. */
const KIND_RANK: Record<LateClaimMatch["kind"], number> = {
  live: 0,
  owner_ack: 1,
  late: 2,
  yank: 3,
  mine: 4
};

function finiteMs(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Still sitting on the route step itself. A later AI-call park reuses
 * respond_by_at, so that column is only a clock while this is true.
 * Quiet hours defer the route step in place: current_step stays here.
 */
function stillParkedOnRoute(
  row: LateClaimCandidate,
  routing: NonNullable<ReturnType<typeof routingOfContext>>
): boolean {
  const stepIndex = routing.step_index;
  if (typeof stepIndex !== "number") return false;
  const current = typeof row.current_step === "number" ? row.current_step : stepIndex;
  return (
    current === stepIndex &&
    (row.status === "awaiting_agent" || row.status === "queued")
  );
}

/**
 * When the offer this teammate received ended, for the late-claim window.
 * Preference: offer_deadline_ms, then the once-stamped offer_ended_at_ms,
 * then the last offer SMS time, then respond_by_at while the run is still
 * parked on the route step. Never ai_flow_runs.updated_at.
 */
function offerEndMs(row: LateClaimCandidate, routing: OfferRouting | null): number | null {
  if (!routing) return null;
  const deadline = finiteMs(routing.offer_deadline_ms);
  if (deadline != null) return deadline;
  const ended = finiteMs(routing.offer_ended_at_ms);
  if (ended != null) return ended;
  const sent = finiteMs(routing.last_offer_sms_at_ms);
  if (sent != null) return sent;
  if (!stillParkedOnRoute(row, routing) || !row.respond_by_at) return null;
  const parsed = Date.parse(row.respond_by_at);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * The offer is no longer in its live countdown. A send timestamp alone does
 * not count: the SMS goes out while the deadline is still in the future.
 * A deadline still in the future wins over a stale offer_ended_at_ms, so a
 * new park or reminder clears the lapse.
 */
function offerHasEnded(
  row: LateClaimCandidate,
  routing: NonNullable<ReturnType<typeof routingOfContext>>,
  nowMs: number
): boolean {
  const deadline = finiteMs(routing.offer_deadline_ms);
  if (deadline != null) return deadline <= nowMs;
  if (finiteMs(routing.offer_ended_at_ms) != null) return true;
  if (!stillParkedOnRoute(row, routing) || !row.respond_by_at) return false;
  const parsed = Date.parse(row.respond_by_at);
  return Number.isFinite(parsed) ? parsed <= nowMs : false;
}

/**
 * Late claim is closed once owner fallback fired, a post-route AI/action
 * step started, or the run has moved past the route step. A quiet-hours
 * park of the route step itself leaves current_step on that step, so it
 * does not close the grace window. Status "done" alone does not close:
 * a run can finish while still sitting on the route step.
 */
function lateClaimHardClosed(
  row: LateClaimCandidate,
  routing: NonNullable<ReturnType<typeof routingOfContext>>
): boolean {
  if (finiteMs(routing.owner_fallback_at_ms) != null) return true;
  if (finiteMs(routing.post_route_ai_at_ms) != null) return true;
  if (typeof row.current_step !== "number" || typeof routing.step_index !== "number") return false;
  return row.current_step > routing.step_index;
}

/** Newest-within-bucket key: offer end or offer send. Not updated_at. */
function offerRecencyMs(row: LateClaimCandidate): number {
  const routing = routingOfContext(row.context);
  const end = offerEndMs(row, routing);
  return end ?? 0;
}

/**
 * Eligibility for ONE candidate, independent of what else is pending.
 *
 * The yank bucket is decided here WITHOUT the no-ETA guard; selection applies
 * it, because the guard exists to stop an ETA ("not right now") from
 * preempting someone's live countdown, and a resolved lead NAME is not an ETA.
 */
function classifyCandidate(args: {
  row: LateClaimCandidate;
  from: string;
  digit: string;
  nowMs: number;
  windowMs: number;
}): LateClaimMatch | null {
  const { row, from, digit, nowMs, windowMs } = args;
  const routing = routingOfContext(row.context);
  if (!routing) return null;
  // "1" is the universal claim digit; no other digit ever (late-)claims.
  if (digit !== "1") return null;
  const claimedBy = routing.claimed_by ?? "";
  // Claimed by someone else → not available to this teammate.
  if (claimedBy && claimedBy !== from) return null;
  // Already this teammate's lead (claimed via an earlier "1"): re-ack without
  // re-opening. The worker clears routing.step_index when it finalizes a
  // claim, so this idempotent path must NOT require step_index. The re-ack
  // stays on updated_at: it is not a late claim, and a months-old "mine"
  // should not answer a stray "1".
  if (claimedBy === from) {
    if (nowMs - Date.parse(row.updated_at) > windowMs) return null;
    return { kind: "mine", row, stepIndex: -1 };
  }
  // Owner-direct ack after the park finished. finalize() already deleted
  // step_index, which is why today's matcher skipped the run and a stray
  // "1" late-claimed Jason Ellis (Amy Laidlaw, 2026-09-02). This branch
  // MUST run before the step_index < 0 return.
  if (
    routing.owner_direct === true &&
    routing.owner_direct_done === true &&
    routing.owner_direct_e164 === from &&
    nowMs - Date.parse(row.updated_at) <= OWNER_DIRECT_ACK_WINDOW_MS
  ) {
    return { kind: "owner_ack", row, stepIndex: -1 };
  }
  // A fresh claim needs the rewind target the worker stamped on park.
  // Hard-close is evaluated first so a row with no step_index still exercises
  // the stamp checks (owner fallback / post-route AI) the same way.
  const stepIndex = routing.step_index ?? -1;
  // A warm call's 5-minute window is the live countdown. The booking text
  // is supposed to go out when it lapses, which advances current_step and
  // stamps post_route_ai. That must not hard-close the offer: a "1" inside
  // the 24-hour claim window still dials. step_index stays until the dial.
  const closed = routing.warm_call === true ? false : lateClaimHardClosed(row, routing);
  if (stepIndex < 0) return null;
  const offered = routing.offered ?? "";
  // Broadcast fan-out (route_to_team agentNames): the live offerees are in
  // offered_all (routing.offered stays unset until a claim is consumed).
  const offeredAll = routing.offered_all ?? [];
  // offered_log covers the gap between a broadcast pass (webhook removes the
  // passer from offered_all) and the worker retiring them into tried,
  // everyone actually TEXTED an offer stays eligible here.
  const offeredLog = routing.offered_log ?? [];
  const tried = routing.tried ?? [];
  const everOffered =
    offered === from ||
    row.awaiting_agent_e164 === from ||
    tried.includes(from) ||
    offeredAll.includes(from) ||
    offeredLog.includes(from);
  if (!everOffered) return null;
  if (closed) return null;
  const ended = offerHasEnded(row, routing, nowMs);
  const end = offerEndMs(row, routing);
  // end != null is independent of ended: a future deadline has a clock and
  // has not ended, which is what keeps the offer live.
  const inLateWindow = end != null && nowMs - end <= windowMs && ended;
  // Still a LIVE offer: the sender is an offeree and the countdown has not
  // ended. A deadline in the past is grace, not live, so the claim takes the
  // late path and does not replay post-route steps.
  if (!closed && !ended && (offered === from || offeredAll.includes(from))) {
    return { kind: "live", row, stepIndex };
  }
  // Grace late claim: the offer ended, owner fallback has not fired, and no
  // post-route AI/action step has started. Worker touches after that must
  // not put the row back in this bucket.
  if (!closed && inLateWindow) return { kind: "late", row, stepIndex };
  // First-to-claim yank: the offer is still live with someone else.
  // offered_log only (`tried` also collects skips), and never when the flow
  // opted out. An ended offer is not a countdown to preempt.
  const liveWithOther =
    (offered !== "" && offered !== from) ||
    (offeredAll.length > 0 && !offeredAll.includes(from));
  if (!closed && !ended && offeredLog.includes(from) && routing.first_to_claim !== false && liveWithOther) {
    return { kind: "yank", row, stepIndex };
  }
  return null;
}

/**
 * The lead a candidate run is about, for name matching. `leadPhone` is always
 * a string here (the var readers return "" when a flow captured no phone), so
 * callers never need a fallback.
 */
function offerCandidateOf(m: LateClaimMatch): OfferCandidate & { leadPhone: string } {
  const vars = (m.row.context?.vars ?? {}) as Record<string, unknown>;
  return {
    runId: m.row.id,
    leadLabel: leadLabelFromVars(vars),
    leadPhone: leadPhoneFromVars(vars),
    // Carry the spoke flag into name matching: a spoke check resolves
    // only on a full first-name or full-name match here too, so a
    // prefix or surname the live strict matcher rejected cannot claim
    // or spoke-confirm the same lead through the late path (Bugbot,
    // PR #2599 round 4). An ordinary claim keeps partial matching.
    spokeCheck: routingOfContext(m.row.context)?.spoke_check === true
  };
}

/**
 * Collapse runs that are about the SAME lead down to the best single run.
 *
 * Amy's networks chain several flows per lead (the Clever filing run, the
 * reply-reaction run, the follow-up run), and each one that carries a route
 * step stamps `context.routing`, so one lead routinely owns two or three
 * eligible rows. Without this, naming that lead reports an ambiguity whose
 * question is unanswerable ("Which one? Aurora Anthony or Aurora Anthony?").
 *
 * Grouping is by folded NAME first, and the phone only splits a group when it
 * actually can. Keying on name+phone directly looked tidier but broke on the
 * real data: the flows in a chain do not all capture a phone (the no-phone
 * guard path leaves `lead_phone` empty or "none"), so one lead's runs would
 * land under different keys and produce the very question this exists to
 * prevent, now half-labelled: "Aurora Anthony (...0022) or Aurora Anthony".
 *
 * So, within one name:
 * - zero or one distinct phone → one lead, collapse it,
 * - two or more distinct phones → genuinely different people sharing a name,
 *   split by phone so the last four digits can tell them apart, and keep the
 *   phone-less runs as one further entry, because they could belong to either
 *   and guessing is the failure being avoided.
 */
function collapseByLead(matches: readonly LateClaimMatch[]): LateClaimMatch[] {
  /** Input position, kept so the output stays in newest-first order. */
  type Placed = { at: number; match: LateClaimMatch; phone: string };
  const unnamed: Placed[] = [];
  const byName = new Map<string, Placed[]>();
  matches.forEach((match, at) => {
    const c = offerCandidateOf(match);
    const placed: Placed = { at, match, phone: c.leadPhone.replace(/\D/g, "") };
    const folded = normalizeLeadName(c.leadLabel);
    // An unnamed run can never answer to a name, so it is never merged with
    // another unnamed one: keep it distinct.
    if (!folded) {
      unnamed.push(placed);
      return;
    }
    const group = byName.get(folded);
    if (group) group.push(placed);
    else byName.set(folded, [placed]);
  });

  // Best of a bucket: the strongest claim shape, then the newest offer-end
  // (not updated_at). Equal clocks keep the earlier input row.
  const best = (bucket: Placed[]): Placed =>
    bucket.reduce((a, b) => {
      const rankA = KIND_RANK[a.match.kind];
      const rankB = KIND_RANK[b.match.kind];
      if (rankB !== rankA) return rankB < rankA ? b : a;
      const recentA = offerRecencyMs(a.match.row);
      const recentB = offerRecencyMs(b.match.row);
      if (recentB !== recentA) return recentB > recentA ? b : a;
      return a;
    });

  const picked: Placed[] = [...unnamed];
  for (const group of byName.values()) {
    const phones = new Set(group.map((p) => p.phone).filter((p) => p !== ""));
    if (phones.size <= 1) {
      picked.push(best(group));
      continue;
    }
    const byPhone = new Map<string, Placed[]>();
    for (const p of group) {
      const bucket = byPhone.get(p.phone);
      if (bucket) bucket.push(p);
      else byPhone.set(p.phone, [p]);
    }
    for (const bucket of byPhone.values()) picked.push(best(bucket));
  }
  return picked.sort((a, b) => a.at - b.at).map((p) => p.match);
}

/**
 * Resolve a "1" reply against the candidate runs (newest-first, same set the
 * stale classifier scans).
 *
 * Two ways a reply resolves:
 *
 * 1. **By NAME.** When the comma'd text names one of the leads the sender
 *    could claim, that lead wins outright, whatever its bucket and whatever
 *    was touched most recently. Naming two different leads that both answer
 *    to the text asks instead of guessing. A text that names nothing is an
 *    ETA and falls through to (2) unchanged, so "1, 20 min" keeps its meaning.
 * 2. **By PRECEDENCE**, not raw recency: live → owner_ack → late → yank →
 *    mine. Within a bucket the newest candidate wins.
 *
 * Returns outcome "none" when nothing is claimable so the caller can fall
 * through (stale-offer ack → normal inbound path).
 *
 * Rules pinned here (see tests):
 * - Only digit "1" ever matches, the universal claim digit.
 * - A run claimed by someone else never matches; claimed by the sender is
 *   the "mine" re-ack.
 * - A fresh claim needs routing.step_index (the worker's rewind stamp).
 * - live: the sender IS routing.offered (or one of the broadcast offerees in
 *   routing.offered_all) and the offer countdown has not ended.
 * - late: the offer ended, owner fallback has not fired, the flow has not
 *   moved past the route step, and the end is inside the window. The clock
 *   is the offer end, never ai_flow_runs.updated_at.
 * - yank: the offer is live with another teammate; the sender is in
 *   routing.offered_log (actually TEXTED an offer, `tried` also collects
 *   skips); the flow didn't opt out (routing.first_to_claim === false); and
 *   the reply carries no ETA. A NAMED reply may yank, because the guard is
 *   about ETAs ("not right now") and naming a lead is the opposite: it says
 *   this exact lead, now.
 */
export function matchLateClaimReply(args: {
  candidates: readonly LateClaimCandidate[];
  from: string;
  digit: string;
  /** Comma'd free text of the reply, "" for a bare digit. */
  timeframe: string;
  nowMs: number;
  windowMs: number;
  /**
   * True when a live offer, unowned-lead alert, or booking invite for a
   * different lead is still pending (or that lookup just failed). A bare "1"
   * must not attach a late offer in that case. Production sets this from
   * `matchInboundLateClaim`. A grace run that is still parked does not count:
   * the live-offer query returns it too, and it is the same lead.
   */
  otherPendingSurfaces?: boolean;
  /**
   * Send times of alerts, bookings, or live offers outside this scan.
   * A null entry has no readable clock. Omit the array and set
   * otherPendingSurfaces when the other surface is pending but untimed.
   */
  otherSurfacePromptAtMs?: readonly (number | null)[];
  /**
   * Reversed "<name>, <digit>" replies only: the candidate ids the
   * whole-word live match identified. When set, ONLY those runs may match
   * here. The typed name must never rematch through matchOfferByLeadName,
   * whose punctuation flattening can claim a different lead than the
   * whole-word match picked ("Mary-Jane, 1" flattening onto a lapsed
   * "Mary Jane" after the matched "Mary-Jane Smith" vanished between the
   * webhook's two candidate reads). Alert/booking prefixed ids simply
   * match no run row.
   */
  matchedRunIds?: readonly string[] | null;
  /**
   * The webhook already judged this named reply against the sender's
   * live offers and it matched none (namedNoMatch). The late path may
   * still resolve a DIFFERENT lapsed lead by name, but when it cannot,
   * it must decline ("none") instead of consuming the reply with its
   * own unmatched text or ranking the newest live offer: the webhook's
   * ask-again text owns that case, in pass or spoke wording.
   */
  liveNamedNoMatch?: boolean;
}): LateClaimResolution {
  const { from, digit, timeframe, nowMs, windowMs, otherPendingSurfaces } = args;
  const matchedIds = args.matchedRunIds;
  const candidates = matchedIds
    ? args.candidates.filter((row) => matchedIds.includes(row.id))
    : args.candidates;
  const surfaceClocks = args.otherSurfacePromptAtMs;
  // An answer word ("1, yes") names nobody and is not an ETA: it
  // behaves exactly like a bare "1" here, including the bare-digit
  // ambiguity ask when several lapsed leads or another surface are
  // pending, instead of late-claiming the newest lapsed lead and
  // stamping "yes" as the contact ETA (Bugbot, PR #2599 round 5).
  const typed = isOfferAnswerText(timeframe) ? "" : timeframe.trim();

  if (typed) {
    const eligible = collapseByLead(
      candidates
        .map((row) => classifyCandidate({ row, from, digit, nowMs, windowMs }))
        .filter((m): m is LateClaimMatch => m !== null)
    );
    // Reversed reply: the whole-word live match already identified the
    // candidate(s). Resolve directly from the filtered eligible set and
    // never rematch the typed name, whose punctuation flattening could
    // pick a different lead (an exact flattened hit) or collapse a real
    // ambiguity onto one lead.
    if (matchedIds && digit === "1") {
      if (eligible.length === 0) {
        // The matched run vanished (or was taken) between the webhook's two
        // candidate reads. Stay unmatched, never rematch or claim another
        // lead, but still tell the teammate which other leads are waiting
        // and whether someone else took the named one, exactly like the
        // digit-first named-no-match path below. The labels scan runs over
        // the unfiltered candidates: the remaining leads are by definition
        // not in matchedIds. claimedElsewhere must NOT: rematching the typed
        // name over every candidate lets punctuation flattening, a prefix,
        // or a shared first name report a different lead as taken, so it is
        // decided only from the matched rows themselves.
        const claimable = collapseByLead(
          args.candidates
            .map((row) => classifyCandidate({ row, from, digit, nowMs, windowMs }))
            .filter((m): m is LateClaimMatch => m !== null)
        ).filter((m) => m.kind !== "mine" && m.kind !== "owner_ack");
        const claimedElsewhere = findMatchedClaimedElsewhere({
          candidates,
          from,
          nowMs,
          windowMs
        });
        return {
          outcome: "unmatched",
          query: typed,
          labels: claimable.map(
            (m, i) => offerCandidateOf(m).leadLabel || `lead ${i + 1} (no name on file)`
          ),
          ...(claimedElsewhere ? { claimedElsewhere } : {})
        };
      }
      if (eligible.length > 1) {
        return {
          outcome: "ambiguous",
          labels: askBackLabels(eligible.map((m) => offerCandidateOf(m)))
        };
      }
      const hit = eligible[0];
      return {
        outcome: "match",
        match: { ...hit, namedLabel: offerCandidateOf(hit).leadLabel || typed }
      };
    }
    const named = matchNamedOfferReply(
      // The matcher treats the id as opaque, so the position in `eligible` is
      // the most useful thing to put there: it makes the lookup back a total
      // index rather than a search that would need an impossible miss handled.
      // matchNamedOfferReply, not the partial matcher: spoke-check
      // candidates in this scan (live or lapsed) keep the strict full
      // first-name or full-name rule the live path applied.
      eligible.map((m, i) => ({ ...offerCandidateOf(m), runId: String(i) })),
      typed,
      "1"
    );
    if (named.kind === "ambiguous") return { outcome: "ambiguous", labels: named.labels };
    if (named.kind === "one") {
      const hit = eligible[Number(named.runId)];
      return {
        outcome: "match",
        match: { ...hit, namedLabel: named.label },
        ...(eligible.length > 1 ? { ackLabel: named.label } : {})
      };
    }
    // The live strict matcher already judged this name and the webhook
    // owns the ask-again text. Decline rather than consume it here or
    // fall into the precedence ranking below, which would claim the
    // newest live offer the named form ruled out. One exception: when
    // the named lead was already claimed by someone else, say who took
    // it instead of "not found" (Bugbot, PR #2599 round 5), so return
    // the unmatched outcome carrying claimedElsewhere.
    if (args.liveNamedNoMatch) {
      const claimedElsewhere = findClaimedElsewhere({
        candidates,
        from,
        query: typed,
        nowMs,
        windowMs
      });
      if (!claimedElsewhere) return { outcome: "none" };
      const labels =
        digit === "2"
          ? livePendingLabels(candidates, from)
          : eligible
              .filter((m) => m.kind !== "mine" && m.kind !== "owner_ack")
              .map(
                (m, i) => offerCandidateOf(m).leadLabel || `lead ${i + 1} (no name on file)`
              );
      return { outcome: "unmatched", query: typed, labels, claimedElsewhere };
    }
    // Named nothing. Two very different replies land here: an ETA ("1, 20
    // min"), which must fall through and be stamped, and a lead name we
    // cannot offer them, which must NOT. Reading the second as an ETA is how
    // "1,Sandy" claimed an unrelated lead and told the owner the teammate had
    // spoken to someone they had never heard of (Amy Laidlaw, Aug 2026).
    if (!looksLikeTimeframe(typed) && !isOfferAnswerText(typed)) {
      // A lead the sender already holds is not on offer, so it never joins
      // the "here is what you can take" list.
      const claimable = eligible.filter((m) => m.kind !== "mine" && m.kind !== "owner_ack");
      const claimedElsewhere = findClaimedElsewhere({
        candidates,
        from,
        query: typed,
        nowMs,
        windowMs
      });
      // Refuse only when we can actually TELL they named something they
      // cannot have: some claimable lead has a name that did not fit, or the
      // named one is a lead someone else took first. When not a single
      // candidate has a name on file the named form carries no signal at all,
      // and precedence is as good an answer as it ever was.
      const anyNamed = claimable.some((m) => normalizeLeadName(offerCandidateOf(m).leadLabel));
      if (anyNamed || claimedElsewhere) {
        return {
          outcome: "unmatched",
          query: typed,
          labels: claimable.map(
            (m, i) => offerCandidateOf(m).leadLabel || `lead ${i + 1} (no name on file)`
          ),
          ...(claimedElsewhere ? { claimedElsewhere } : {})
        };
      }
    }
  }

  const ranked = rankMatches({ candidates, from, digit, timeframe: typed, nowMs, windowMs });
  // A bare "1" with only late leads does not say which one. Ask, unless
  // there is exactly one grace lead and no other claim surface is pending.
  const surfacesPending =
    otherPendingSurfaces === true || (surfaceClocks != null && surfaceClocks.length > 0);
  if (!typed && ranked.winner?.kind === "late" && (ranked.lateLabels.length > 1 || surfacesPending)) {
    const untimedSurface =
      (otherPendingSurfaces === true && surfaceClocks == null) ||
      (surfaceClocks ?? []).some((at) => at == null);
    return {
      outcome: "ambiguous",
      labels: ranked.lateLabels,
      offerPromptAtMs: [
        ...ranked.lateOfferPromptAtMs,
        ...(surfaceClocks ?? []).filter((at): at is number => typeof at === "number")
      ],
      unknownOfferClock: untimedSurface
    };
  }
  return ranked.winner ? { outcome: "match", match: ranked.winner } : { outcome: "none" };
}

/**
 * Live offers parked for this sender. An id already in the candidate list is
 * a run the matcher classifies, including a grace lead that is still
 * `awaiting_agent` with `offered` set. Only an id the scan did not see is
 * another surface.
 */
type LiveOfferPrompt = { id: string; promptAtMs: number | null };

function liveOfferPrompt(row: { id?: unknown; context?: unknown }): LiveOfferPrompt | null {
  if (typeof row?.id !== "string" || row.id.length === 0) return null;
  const context =
    row.context && typeof row.context === "object" && !Array.isArray(row.context)
      ? (row.context as Record<string, unknown>)
      : null;
  return {
    id: row.id,
    promptAtMs: offerReplyPromptAtMs({
      lastOfferSmsAtMs: routingOfContext(context)?.last_offer_sms_at_ms,
      updatedAt: null,
      kind: "live"
    })
  };
}

async function lookupSenderLiveOfferIds(
  supabase: AnyClient,
  businessId: string,
  from: string
): Promise<{ ok: true; rows: LiveOfferPrompt[] } | { ok: false }> {
  const base = () =>
    supabase
      .from("ai_flow_runs")
      .select("id, context")
      .eq("business_id", businessId)
      .in("status", ["awaiting_agent", "queued"])
      .order("updated_at", { ascending: false })
      .limit(SENDER_LIVE_OFFER_LIMIT);
  try {
    const single = await base().eq("context->routing->>offered", from);
    if (single.error) {
      console.error("late-claim live offer lookup", single.error);
      return { ok: false };
    }
    const broadcast = await base().filter(
      "context->routing->offered_all",
      "cs",
      JSON.stringify([from])
    );
    if (broadcast.error) {
      console.error("late-claim live offer lookup", broadcast.error);
      return { ok: false };
    }
    const byId = new Map<string, LiveOfferPrompt>();
    const rows = [...(single.data ?? []), ...(broadcast.data ?? [])] as Array<{
      id?: unknown;
      context?: unknown;
    }>;
    for (const row of rows) {
      const parsed = liveOfferPrompt(row);
      if (parsed && !byId.has(parsed.id)) byId.set(parsed.id, parsed);
    }
    return { ok: true, rows: [...byId.values()] };
  } catch (e) {
    console.error("late-claim live offer lookup threw", e);
    return { ok: false };
  }
}

/**
 * Production late-claim decision. Both `tryLateClaim` call sites (a comma'd
 * "1, <text>" and a bare digit) go through here, so neither can confirm a
 * lone grace lead without looking at the other claim surfaces.
 *
 * Alerts and bookings are not run rows, so the candidate scan cannot see
 * them. A failed read counts as pending: the ask-back paths treat a failed
 * read as "nothing there" and would otherwise fall through to this claim.
 */
export async function matchInboundLateClaim(args: {
  supabase: AnyClient;
  businessId: string;
  candidates: readonly LateClaimCandidate[];
  from: string;
  digit: string;
  timeframe: string;
  nowMs: number;
  windowMs: number;
  /** Reversed-reply constraint, see matchLateClaimReply. */
  matchedRunIds?: readonly string[] | null;
  /** Live named no-match, see matchLateClaimReply. */
  liveNamedNoMatch?: boolean;
}): Promise<LateClaimResolution> {
  const nowIso = new Date(args.nowMs).toISOString();
  const decide = (otherPendingSurfaces: boolean): LateClaimResolution =>
    matchLateClaimReply({
      candidates: args.candidates,
      from: args.from,
      digit: args.digit,
      timeframe: args.timeframe,
      nowMs: args.nowMs,
      windowMs: args.windowMs,
      matchedRunIds: args.matchedRunIds,
      liveNamedNoMatch: args.liveNamedNoMatch,
      otherPendingSurfaces
    });

  const alerts = await lookupLiveUnownedAlertsFor(
    args.supabase,
    args.businessId,
    args.from,
    nowIso
  );
  if (!alerts.ok) return decide(true);
  const bookings = await lookupLiveBookingClaimsFor(
    args.supabase,
    args.businessId,
    args.from,
    nowIso
  );
  if (!bookings.ok) return decide(true);
  const live = await lookupSenderLiveOfferIds(args.supabase, args.businessId, args.from);
  if (!live.ok) return decide(true);
  const seen = new Set(args.candidates.map((c) => c.id));
  const surfacePrompts: (number | null)[] = [];
  for (const alert of alerts.alerts) surfacePrompts.push(timeOf(alert.promptedAt));
  for (const booking of bookings.claims) surfacePrompts.push(timeOf(booking.promptedAt));
  for (const row of live.rows) {
    if (!seen.has(row.id)) surfacePrompts.push(row.promptAtMs);
  }
  return matchLateClaimReply({
    candidates: args.candidates,
    from: args.from,
    digit: args.digit,
    timeframe: args.timeframe,
    nowMs: args.nowMs,
    windowMs: args.windowMs,
    matchedRunIds: args.matchedRunIds,
    liveNamedNoMatch: args.liveNamedNoMatch,
    otherSurfacePromptAtMs: surfacePrompts
  });
}

/**
 * Precedence pick for a bare "1" and for a comma'd text that named no lead.
 * Within a bucket the newest offer-end (or offer-send) time wins. Input
 * order breaks ties, which is what a scan that used to assume newest-first
 * updated_at relied on when two rows share a clock.
 */
function rankMatches(args: {
  candidates: readonly LateClaimCandidate[];
  from: string;
  digit: string;
  timeframe: string;
  nowMs: number;
  windowMs: number;
}): { winner: LateClaimMatch | null; lateLabels: string[]; lateOfferPromptAtMs: (number | null)[] } {
  const { candidates, from, digit, timeframe, nowMs, windowMs } = args;
  // Computed for every row, including ones with no routing, so the clock
  // helper stays total. Ineligible rows simply never win a bucket.
  const clocks = candidates.map((row) => offerRecencyMs(row));

  let live: { m: LateClaimMatch; at: number } | null = null;
  let ownerAck: { m: LateClaimMatch; at: number } | null = null;
  let late: { m: LateClaimMatch; at: number } | null = null;
  let yank: { m: LateClaimMatch; at: number } | null = null;
  let mine: { m: LateClaimMatch; at: number } | null = null;
  const lates: LateClaimMatch[] = [];
  const lateOfferPromptAtMs: (number | null)[] = [];

  const keep = (
    current: { m: LateClaimMatch; at: number } | null,
    next: LateClaimMatch,
    at: number
  ): { m: LateClaimMatch; at: number } => {
    if (!current) return { m: next, at };
    const recentCurrent = clocks[current.at];
    const recentNext = clocks[at];
    if (recentNext !== recentCurrent) return recentNext > recentCurrent ? { m: next, at } : current;
    return current;
  };

  for (let at = 0; at < candidates.length; at++) {
    const row = candidates[at];
    const m = classifyCandidate({ row, from, digit, nowMs, windowMs });
    if (!m) continue;
    if (m.kind === "mine") mine = keep(mine, m, at);
    else if (m.kind === "late") {
      lates.push(m);
      lateOfferPromptAtMs.push(
        offerReplyPromptAtMs({
          lastOfferSmsAtMs: routingOfContext(row.context)?.last_offer_sms_at_ms,
          updatedAt: row.updated_at,
          kind: "late"
        })
      );
      late = keep(late, m, at);
    } else if (m.kind === "live") live = keep(live, m, at);
    else if (m.kind === "owner_ack") ownerAck = keep(ownerAck, m, at);
    else if (timeframe === "") {
      // An ETA means "not right now" and must not preempt another teammate's
      // active countdown. Only a bare "1" yanks here; a NAMED reply is
      // resolved before this function is reached.
      yank = keep(yank, m, at);
    }
  }

  const winner = live?.m ?? ownerAck?.m ?? late?.m ?? yank?.m ?? mine?.m ?? null;
  const lateLabels = collapseByLead(
    [...lates].sort((a, b) => offerRecencyMs(b.row) - offerRecencyMs(a.row))
  ).map((m, i) => offerCandidateOf(m).leadLabel || `lead ${i + 1} (no name on file)`);
  return { winner, lateLabels, lateOfferPromptAtMs };
}

/**
 * A new live offer (single, broadcast, or reminder re-park). The deadline
 * is the window clock. A previous lapse stamp must not survive into the
 * new countdown.
 */
export function stampOfferPark(routing: OfferRouting, nowMs: number, deadlineMs: number): void {
  routing.offer_deadline_ms = deadlineMs;
  routing.last_offer_sms_at_ms = nowMs;
  delete routing.offer_ended_at_ms;
}

/**
 * Remember when the offer ended. Once only: later worker writes (fallback
 * SMS, ladder dials, quiet-hours deferrals) must not move the clock.
 * Prefer the deadline the teammate was actually given.
 */
export function stampOfferEnded(routing: OfferRouting, nowMs: number): void {
  if (typeof routing.offer_ended_at_ms === "number") return;
  routing.offer_ended_at_ms =
    typeof routing.offer_deadline_ms === "number" ? routing.offer_deadline_ms : nowMs;
}

/** Owner fallback fired. Closes late claim, and freezes the offer-end clock. */
export function stampOwnerFallback(
  routing: OfferRouting,
  nowMs: number,
  ownerE164?: string
): void {
  stampOfferEnded(routing, nowMs);
  if (typeof routing.owner_fallback_at_ms !== "number") routing.owner_fallback_at_ms = nowMs;
  const e164 = (ownerE164 ?? "").trim();
  if (e164 && !routing.owner_fallback_e164) routing.owner_fallback_e164 = e164;
}

/**
 * The first post-route AI or outward action step has actually started.
 * A quiet-hours defer returns before this is called.
 */
export function stampPostRouteAi(routing: Record<string, unknown>, nowMs: number): void {
  if (typeof routing.post_route_ai_at_ms === "number") return;
  routing.post_route_ai_at_ms = nowMs;
}

/**
 * Owner notice for a claim that arrived after the live countdown. Neutral
 * on purpose: "confirmed they spoke" is only true for an on-time spoke-check
 * claim, and a late "1" does not mean that conversation happened.
 */
export function lateClaimOwnerNotice(claimerLabel: string, leadLabel: string): string {
  const who = claimerLabel.trim() || "A teammate";
  const lead = leadLabel.trim();
  if (!lead) return `${who} claimed this lead.`;
  return `${who} claimed ${lead}.`;
}

/**
 * Did a teammate take the lead this sender just named? Scans the RAW
 * candidates rather than the eligible ones, because a run claimed by someone
 * else is exactly what `classifyCandidate` filters out, and it is the single
 * most common reason a named claim finds nothing: they answered a few minutes
 * after someone beat them to it.
 *
 * Returns null when the name fits two claimed leads: the ask-back's generic
 * wording is better than naming the wrong one.
 */
function claimedTaken(args: {
  candidates: readonly LateClaimCandidate[];
  from: string;
  nowMs: number;
  windowMs: number;
}): LateClaimMatch[] {
  const { candidates, from, nowMs, windowMs } = args;
  const claimedRows: LateClaimCandidate[] = [];
  for (const row of candidates) {
    if (nowMs - Date.parse(row.updated_at) > windowMs) continue;
    const routing = routingOfContext(row.context);
    if (!routing) continue;
    const claimedBy = routing.claimed_by ?? "";
    if (!claimedBy || claimedBy === from) continue;
    claimedRows.push(row);
  }
  // Collapsed for the same reason the eligible set is: Amy's networks chain
  // several routed runs per lead, and without this one lead showing up twice
  // reads as two leads answering to the name, which silences the explanation.
  // The synthetic "late" kind is inert here, every row shares it.
  return collapseByLead(
    claimedRows.map((row) => ({ kind: "late" as const, row, stepIndex: -1 }))
  );
}

/**
 * Reversed replies only: was the lead the whole-word match identified
 * claimed by someone else? Decided from the matched rows alone, never by
 * rematching the typed name, whose flattening could report a different
 * lead as taken. Exactly one distinct matched lead taken reports it;
 * zero or several omit it rather than guess.
 */
function findMatchedClaimedElsewhere(args: {
  candidates: readonly LateClaimCandidate[];
  from: string;
  nowMs: number;
  windowMs: number;
}): { label: string; claimedName: string } | null {
  const taken = claimedTaken(args);
  if (taken.length !== 1) return null;
  const routing = routingOfContext(taken[0].row.context);
  return {
    label: offerCandidateOf(taken[0]).leadLabel,
    claimedName: routing?.claimed_name ?? ""
  };
}

/**
 * Labels of the sender's live pending offers, for the claimed-elsewhere
 * answer on a named pass ("2, Jane"): the eligible set is empty for a
 * "2" because only a "1" ever (late-)claims, but the teammate still
 * has those leads waiting and the ask-again text lists them.
 */
function livePendingLabels(
  candidates: readonly LateClaimCandidate[],
  from: string
): string[] {
  const live = candidates.filter((row) => {
    if (row.status !== "awaiting_agent" && row.status !== "queued") return false;
    const routing = routingOfContext(row.context);
    if (!routing || routing.claimed_by) return false;
    return routing.offered === from || (routing.offered_all ?? []).includes(from);
  });
  return collapseByLead(
    live.map((row) => ({ kind: "late" as const, row, stepIndex: -1 }))
  ).map((m, i) => offerCandidateOf(m).leadLabel || `lead ${i + 1} (no name on file)`);
}

function findClaimedElsewhere(args: {
  candidates: readonly LateClaimCandidate[];
  from: string;
  query: string;
  nowMs: number;
  windowMs: number;
}): { label: string; claimedName: string } | null {
  const { candidates, from, query, nowMs, windowMs } = args;
  const taken = claimedTaken({ candidates, from, nowMs, windowMs });
  const hit = matchNamedOfferReply(
    // The matcher treats the id as opaque, so the position is the most useful
    // thing to put there, exactly as the eligible-set lookup does. Strict
    // for spoke checks, same as the eligible set: a prefix must not even
    // report a spoke-check lead as taken by someone else.
    taken.map((m, i) => ({ ...offerCandidateOf(m), runId: String(i) })),
    query,
    "1"
  );
  if (hit.kind !== "one") return null;
  const routing = routingOfContext(taken[Number(hit.runId)].row.context);
  return { label: hit.label, claimedName: routing?.claimed_name ?? "" };
}
