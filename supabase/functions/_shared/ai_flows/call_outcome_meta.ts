/**
 * The vocabulary around a `place_ai_call` outcome: WHY it landed that way, and
 * how to say it to a person.
 *
 * The outcome token alone stopped being enough once the dial path grew guards
 * and answering-machine detection. `not_placed` now covers several distinct
 * refusals and `no_answer` three distinct endings, and a flow that alerts an
 * owner needs the difference while a flow that just retries does not. Rather
 * than grow the outcome union (which would mean auditing every existing flow
 * that branches on `no_answer`, including live tenant flows), the outcome
 * stays coarse and two COMPANION vars carry the detail:
 *
 *   {{vars.call_outcome}}         transferred | answered | no_answer |
 *                                 not_placed | failed
 *   {{vars.call_outcome_reason}}  a stable token for gating and telemetry
 *   {{vars.call_outcome_label}}   the same fact as a human phrase, because
 *                                 these get templated into texts a teammate
 *                                 reads, and "Result: no_answer" is not
 *                                 something to send a person
 *   {{vars.call_outcome_answered_by}}
 *                                 who actually answered the live handoff,
 *                                 for the team alert that follows. A name
 *                                 when the reach ladder proved who picked
 *                                 up, exactly "a teammate" when a transfer
 *                                 connected but the answerer is unknown,
 *                                 and empty when nobody was connected live
 *
 * This module is the single source of truth for all three, imported by the
 * authoring validator (src/lib/ai-flows), the run tree, the worker, and the
 * call-end webhook, so the names cannot drift between them.
 */

/** Coarse outcomes a `place_ai_call` can resolve to. */
export type PlaceCallOutcomeToken =
  | "transferred"
  | "answered"
  | "no_answer"
  | "not_placed"
  | "failed";

/**
 * Why the call ended the way it did.
 *
 * `voicemail_left` / `voicemail_no_message` both ride a `no_answer` outcome on
 * purpose: reaching a machine is, for retry purposes, the same as nobody
 * picking up, so a ladder written before AMD existed keeps working unchanged.
 */
export const CALL_REASON = {
  /** Machine answered and the AI spoke the step's voicemail script. */
  VOICEMAIL_LEFT: "voicemail_left",
  /** Machine answered but the step configured no voicemail script. */
  VOICEMAIL_NO_MESSAGE: "voicemail_no_message",
  /** The lead has texted STOP (or the owner flagged them). Never dial. */
  OPTED_OUT: "recipient_opted_out",
  /** The contact asked not to be contacted. Follow-up dials skip them. */
  DO_NOT_CONTACT: "do_not_contact",
  /** Too many dials to this number recently, across every flow. */
  DIAL_CAP: "dial_cap",
  /** Step has a callWindow with outside:"skip" and it is closed right now. */
  OUTSIDE_CALL_WINDOW: "outside_call_window",
  /** Business tier does not include outbound AI calls. */
  TIER_BLOCKED: "tier_blocked",
  /** No usable phone number in the step's toVar. */
  NO_CALLEE_PHONE: "no_callee_phone",
  /**
   * Telnyx refused the dial for concurrent-channel capacity (account,
   * profile, or connection channel limit) and the worker's bounded retries
   * were exhausted too. Terminal form of a transient condition: the step
   * deferred and re-dialed first (capacity_retry.ts), so by the time a flow
   * sees this reason the call genuinely could not go out for ~20 minutes.
   */
  CARRIER_CAPACITY: "carrier_capacity",
  /**
   * Telnyx 10010: the number has no valid LRN. Permanent. The step does
   * not retry, and later steps in the flow still run.
   */
  NUMBER_NOT_REACHABLE: "number_not_reachable",
  /**
   * The AI reached a live person who is not the contact (a wrong number).
   * Permanent for this number: the contact is flagged unreachable with
   * this reason, later dials skip it, and the owner is asked for a
   * correct number. Rides an "answered" outcome on purpose: a person did
   * pick up, and a ladder that stops on "answered" must not re-dial a
   * stranger because the reason was missing.
   */
  WRONG_NUMBER: "wrong_number",
  /**
   * A transfer to a teammate failed while the lead was confirmed live on
   * the line. The AI must never read the voicemail script to a live lead;
   * it apologizes and offers a callback time instead, and the call logs
   * with this reason so the summary and owner SMS say so.
   */
  TRANSFER_FAILED_LIVE_LEAD: "transfer_failed_live_lead",
  /**
   * The voice bridge hung the leg up after 30 s with no caller speech (or
   * 120 s after the last caller turn on a gatekeeper hold). The lead
   * answered the phone but never engaged, so for cadence purposes it is a
   * no-answer, and the reason tells the team (and the flow's own copy) the
   * line was silent rather than ringing out.
   */
  SILENT: "silent"
} as const;

export type CallOutcomeReason = (typeof CALL_REASON)[keyof typeof CALL_REASON];

/**
 * The vars a `place_ai_call` step produces alongside its outcome. Derived
 * from the step's own `saveAs` so two call steps in one flow with different
 * outcome vars also get their own reason/label/answered_by.
 */
export function callOutcomeCompanionVars(
  outcomeVar: string
): [string, string, string] {
  return [
    `${outcomeVar}_reason`,
    `${outcomeVar}_label`,
    `${outcomeVar}_answered_by`
  ];
}

/** The exact fallback when a transfer connected but nobody proved who answered. */
export const UNKNOWN_HANDOFF_ANSWERER = "a teammate";

/**
 * The answered_by companion value for an outcome. Only a transferred call
 * connected the lead to a person, so only it names anyone: the proven
 * answerer when one is supplied, the exact "a teammate" fallback when the
 * transfer connected but the answerer is unknown (a single-target transfer
 * resumes at initiation, before anyone has picked up). Every other outcome
 * is empty, so a retry attempt can never inherit a stale name.
 */
export function callOutcomeAnsweredBy(
  outcome: string,
  answeredBy?: string | null
): string {
  if (outcome !== "transferred") return "";
  const name = typeof answeredBy === "string" ? answeredBy.trim() : "";
  return name || UNKNOWN_HANDOFF_ANSWERER;
}

/**
 * Who answered the live handoff, from the reach ladder's session stamps:
 * `context.reach_bridged.attempt` indexes `context.reach_targets.targets`,
 * stamped by the bridge only when that teammate genuinely answered and was
 * bridged in. Null when the stamps cannot prove an answerer, never a guess
 * from the ladder order (the first rung is who rang first, not who picked
 * up).
 */
export function answeredByFromReachContext(
  context: Record<string, unknown> | null | undefined
): string | null {
  const bridged = context?.reach_bridged as { attempt?: unknown } | null | undefined;
  const attempt = bridged?.attempt;
  if (typeof attempt !== "number" || !Number.isInteger(attempt) || attempt < 0) {
    return null;
  }
  const reachTargets = context?.reach_targets as { targets?: unknown } | null | undefined;
  const targets = reachTargets?.targets;
  if (!Array.isArray(targets)) return null;
  const target = targets[attempt] as { name?: unknown } | null | undefined;
  const name = typeof target?.name === "string" ? target.name.trim() : "";
  return name || null;
}

/**
 * When a transferred outcome's answered_by was stamped, beside the
 * companion itself. Internal bookkeeping, not a declared template var: a
 * flow can hold more than one proven transfer under separate outcome
 * vars, and this stamp is what lets a later alert name the teammate from
 * the most recent handoff instead of whichever companion happens to sit
 * first in the vars object.
 */
export function callOutcomeAnsweredByAtVar(outcomeVar: string): string {
  return `${outcomeVar}_answered_by_at`;
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * The answered_by a wait_for_call finish writes. The finish only knows
 * the coarse outcome, but a linked inbound reach handoff may already
 * have resumed this run as "transferred" with the proven answerer (and
 * its stamp) stored beside saveAs: that name must survive the finish.
 * Only when no answerer was stored does the finish fall back to
 * "a teammate" (transferred) or blank (anything else, so a stale name
 * from an earlier attempt reusing saveAs is never repeated).
 */
export function waitFinishAnsweredBy(
  outcome: string,
  existing: unknown,
  existingAt: unknown,
  nowIso: string
): { answeredBy: string; answeredByAt: string } {
  if (outcome !== "transferred") return { answeredBy: "", answeredByAt: "" };
  const stored = typeof existing === "string" ? existing.trim() : "";
  const keepStamp = stored !== "" && parseTimestampMs(existingAt) !== null;
  return {
    answeredBy: stored || UNKNOWN_HANDOFF_ANSWERER,
    answeredByAt: keepStamp ? (existingAt as string) : nowIso
  };
}

/**
 * The proven answerer named in a run's vars, or null. The fallback
 * "a teammate" is not a name, and an answered_by beside any outcome
 * other than "transferred" is stale from an earlier attempt and must
 * not be repeated.
 *
 * A flow can keep more than one transferred companion, so the pick is
 * never object order: when the caller knows which outcome var the
 * current step or alert references, that companion alone decides (an
 * unknown answerer there names nobody, never an earlier teammate).
 * Otherwise the most recent transfer by its answered_by_at stamp
 * decides, and a latest transfer whose answerer is unknown also names
 * nobody. Several transfers with no usable stamp order are ambiguous,
 * so nobody is named rather than guessing the wrong teammate.
 */
export function liveHandoffAnsweredBy(
  vars: Record<string, unknown>,
  outcomeVar?: string
): string | null {
  const provenName = (value: unknown): string | null => {
    const name = typeof value === "string" ? value.trim() : "";
    return name && name !== UNKNOWN_HANDOFF_ANSWERER ? name : null;
  };
  if (outcomeVar !== undefined) {
    if (vars[outcomeVar] !== "transferred") return null;
    return provenName(vars[`${outcomeVar}_answered_by`]);
  }
  const candidates: { name: string | null; atMs: number | null }[] = [];
  for (const [key, value] of Object.entries(vars)) {
    if (!key.endsWith("_answered_by")) continue;
    const candidateVar = key.slice(0, -"_answered_by".length);
    if (vars[candidateVar] !== "transferred") continue;
    candidates.push({
      name: provenName(value),
      atMs: parseTimestampMs(vars[callOutcomeAnsweredByAtVar(candidateVar)])
    });
  }
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0].name;
  if (candidates.some((c) => c.atMs === null)) return null;
  const latestMs = Math.max(...candidates.map((c) => c.atMs as number));
  const winners = candidates.filter((c) => c.atMs === latestMs);
  const winnerNames = new Set(winners.map((c) => c.name));
  return winnerNames.size === 1 ? winners[0].name : null;
}

/** Companion suffixes that identify a call beside its outcome var. */
const CALL_COMPANION_SUFFIXES = [
  "_answered_by",
  "_continue",
  "_reason",
  "_label"
] as const;

/**
 * The single call outcome var an alert template references, or undefined
 * when it references none or several (recency then decides). Any
 * reference to the call counts: the bare outcome, any companion
 * ({{vars.<outcome>_label}}, _reason, _continue, _answered_by), and
 * dotted forms of either ({{vars.<outcome>_answered_by.first}}). A
 * reference only counts when that outcome's answered_by companion is
 * actually present in vars, so {{vars.lead_name}} never matches, and a
 * var that itself ends in a companion suffix keeps its own answerer
 * when referenced bare.
 */
function referencedOutcomeVar(
  template: string | undefined,
  vars: Record<string, unknown>
): string | undefined {
  const refs = new Set<string>();
  for (const match of template?.matchAll(
    /\{\{\s*vars\.([A-Za-z0-9_]+)(?:\.[A-Za-z0-9_]+)*\s*\}\}/g
  ) ?? []) {
    const ref = match[1];
    if (vars[`${ref}_answered_by`] !== undefined) {
      refs.add(ref);
      continue;
    }
    const suffix = CALL_COMPANION_SUFFIXES.find((s) => ref.endsWith(s));
    if (!suffix) continue;
    const base = ref.slice(0, -suffix.length);
    if (base && vars[`${base}_answered_by`] !== undefined) refs.add(base);
  }
  return refs.size === 1 ? [...refs][0] : undefined;
}

/**
 * Name the teammate who actually answered in a team alert. Flow offer copy
 * hardcodes "connected them LIVE to a teammate" (the Dec 19 alert that
 * prompted this), so the generic phrase is substituted in place when the
 * answerer is known; when the wording has no generic phrase, one factual
 * line is appended instead. Unknown answerer: the text is returned exactly
 * as authored, keeping the "a teammate" fallback.
 */
export function nameLiveHandoffTeammate(
  text: string,
  vars: Record<string, unknown>,
  template?: string
): string {
  const name = liveHandoffAnsweredBy(vars, referencedOutcomeVar(template, vars));
  if (!name) return text;
  const substituted = text.replace(
    /\b(connected(?:[^.\n]*?)\bto )a teammate\b/gi,
    (_match, prefix: string) => `${prefix}${name}`
  );
  if (substituted !== text) return substituted;
  // Skip the appended line only when the copy already names the answerer
  // as a whole name. A substring match is not a mention: the lead
  // "Gabrielle Motamed" contains "Gabrielle Mota", and skipping there
  // would leave the alert never saying who was connected. Hyphen and
  // apostrophe are name characters on both sides, so "Ann-Marie" is not
  // a mention of "Ann" (or of "Marie") and "O'Brien" is not a mention
  // of "Brien", while a name carrying that punctuation still matches
  // when it appears whole.
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const wholeName = new RegExp(
    `(?<![A-Za-z0-9_'\\u2019-])${escaped}(?![A-Za-z0-9_'\\u2019-])`,
    "i"
  );
  if (wholeName.test(text)) return text;
  return `${text}\nConnected live to ${name}.`;
}

/**
 * The human phrase for an outcome, sharpened by its reason when there is one.
 *
 * Written to be dropped mid-sentence after "The call:" or "We ", so every
 * phrase is lowercase and verb-first. Deliberately says what happened from the
 * READER's point of view (a teammate deciding whether to follow up), not the
 * dialer's: "connected you live" rather than "transfer initiated".
 */
export function callOutcomeLabel(
  outcome: string,
  reason?: string | null
): string {
  if (reason === CALL_REASON.VOICEMAIL_LEFT) return "left them a voicemail";
  if (reason === CALL_REASON.VOICEMAIL_NO_MESSAGE) return "reached their voicemail";
  if (reason === CALL_REASON.OPTED_OUT) return "did not call: they asked us to stop texting";
  if (reason === CALL_REASON.DO_NOT_CONTACT) return "did not call: they asked not to be contacted";
  if (reason === CALL_REASON.DIAL_CAP) return "did not call: already tried them several times today";
  if (reason === CALL_REASON.OUTSIDE_CALL_WINDOW) return "did not call: outside calling hours";
  if (reason === CALL_REASON.TIER_BLOCKED) return "did not call: outbound calling is not on this plan";
  if (reason === CALL_REASON.NO_CALLEE_PHONE) return "did not call: no usable phone number";
  if (reason === CALL_REASON.CARRIER_CAPACITY) {
    return "could not call: all phone lines were busy";
  }
  if (reason === CALL_REASON.NUMBER_NOT_REACHABLE) return "number not reachable";
  if (reason === CALL_REASON.WRONG_NUMBER) return "reached the wrong person";
  if (reason === CALL_REASON.TRANSFER_FAILED_LIVE_LEAD) {
    return "transfer failed, lead was live";
  }
  if (reason === CALL_REASON.SILENT) return "no answer: nobody spoke";
  switch (outcome) {
    case "transferred":
      return "connected you live";
    case "answered":
      return "spoke with them";
    case "no_answer":
      return "no answer yet";
    // wait_for_call's own timeout outcome. It shares the awaiting_call park
    // status and the timeout sweep with place_ai_call, so its outcome reaches
    // this map even though that step waits for a call rather than placing one.
    // Phrased from the waiter's side: nothing was dialed, so "no answer" would
    // describe a call that never happened.
    case "no_call":
      return "no call came in";
    case "not_placed":
      return "could not place the call";
    case "failed":
      return "the call failed";
    default:
      // An outcome this deploy predates. Say nothing confident about it
      // rather than rendering a raw token into a teammate's text.
      return "call outcome unknown";
  }
}
