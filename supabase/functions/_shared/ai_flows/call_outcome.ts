/**
 * Resume a batch-flow run parked by a `place_ai_call` step (status
 * `awaiting_call`) with the call's outcome.
 *
 * Writers (status-guarded, so only the FIRST outcome lands):
 *   - telnyx-voice-call-end on the outbound leg's hangup ("transferred" /
 *     "answered" / "no_answer", derived from the session's transfer_initiated
 *     stamp, the reservation's answer_issued_at, and the caller-turn read:
 *     an answered leg with no caller speech scores "no_answer", while a
 *     missing transcript row is unknown and keeps "answered");
 *   - telnyx-voice-call-end on an inbound AI-intake hangup when a
 *     `wait_for_call` step stamped `flow_run` ("answered"). The bridge also
 *     writes this, after captured fields; hangup is the timely backstop when
 *     teardown never resumes. The wait step settles one beat if capture has
 *     not landed yet.
 *   - the VPS voice bridge the moment its live-transfer tool connects the
 *     callee to a human ("transferred", immediate, because a transferred
 *     human conversation can outlive the run's wait ceiling), and at inbound
 *     teardown ("answered"). The bridge is a separate Node codebase, so it
 *     carries its own copy of this write (see
 *     vps/voice-bridge/src/index.ts resumeFlowRunWithCallOutcome), keep the
 *     two in lockstep like the chat-spend-cap mirrors.
 *
 * The timeout sweep (resume_overdue_call_waits) is the no-webhook backstop.
 * Mirrors the wait_for_reply resume conventions: outcome into
 * context.vars[save_as], per-step marker stamped, waiting_call.result for the
 * run-detail audit view, revision-gated optimistic write. Never throws.
 */

import {
  callOutcomeAnsweredBy,
  callOutcomeAnsweredByAtVar,
  callOutcomeCompanionVars,
  callOutcomeLabel
} from "./call_outcome_meta.ts";

/** Outcomes a voice-path resume can deliver (sweep adds "no_answer" on timeout). */
export type PlaceCallOutcome = "transferred" | "answered" | "no_answer";

/**
 * Inputs for deriving the outcome a place_ai_call hangup resumes with.
 * `callerSpoke` is null when the transcript row is missing or unreadable:
 * the hangup raced the bridge finalize, so caller speech is UNKNOWN, not
 * silence, and the derivation must keep the current "answered".
 */
export type PlaceCallOutcomeInput = {
  transferInitiated: boolean;
  machine: boolean;
  answered: boolean;
  callerSpoke: boolean | null;
};

/**
 * Derive the outcome from the session stamps and the caller-turn read. A
 * connected leg with no caller speech is a no-answer for cadence purposes:
 * the lead never engaged (Pat Example, 15 s, AI greeting only, the
 * no-answer text skipped because the leg counted as "answered"). Transfer
 * and machine verdicts keep their existing precedence.
 */
export function derivePlaceCallOutcome(input: PlaceCallOutcomeInput): PlaceCallOutcome {
  if (input.transferInitiated) return "transferred";
  if (input.machine) return "no_answer";
  if (input.answered && input.callerSpoke === false) return "no_answer";
  return input.answered ? "answered" : "no_answer";
}

/**
 * Did the caller say anything on this leg? Reads the transcript row for
 * the call_control_id, then its caller turns. Returns null when the row is
 * missing or either read fails: unknown, never silence. Only a row with
 * status "completed" and zero non-empty caller turns is silence. A row
 * with status "errored" is unknown. A row still "in_progress" may not
 * have the caller's words saved yet (the bridge writes a turn only on
 * turnComplete and finalizes the row when the media stream stops, so a
 * hangup webhook can win that race), so it is re-read a few times with a
 * short pause: if it turns completed, the caller turns are read then and
 * decide; if it is still in_progress after the last read, unknown. Any
 * caller turn with non-empty content returns true right away, whatever
 * the status. The 1000 cap only bounds the read; no follow-up call has
 * that many caller turns.
 *
 * `opts.sleep` overrides the settle pause; tests pass an instant no-op so
 * the settle reads stay fast, production uses the real 1 s pause.
 */
export async function callerSpokeOnCall(
  supabase: AnyClient,
  callControlId: string,
  opts: { sleep?: (ms: number) => Promise<void> } = {}
): Promise<boolean | null> {
  const sleep =
    opts.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  try {
    const turns = await readSettledCallerTurns(supabase, callControlId, sleep);
    if (turns === null) return null;
    return hasCallerSpeech(turns);
  } catch (e) {
    console.error("call_outcome: caller spoke check threw", e);
    return null;
  }
}

/**
 * Phrases a live person uses to say the call reached the wrong household.
 * Matched against CALLER turns only: the AI's own script never says them,
 * and a machine greeting cannot. Deliberately narrow: "wrong time" and
 * "wrong address" are not wrong numbers, and "stop calling me" is a
 * do-not-contact request, not a wrong number. A bare "you have the wrong"
 * is left out on purpose: "you have the wrong address" would match it.
 * "Wrong name" is not a phrase: "You have the wrong name, it's Rae not
 * Ray" is a name correction, not a wrong number. "Wrong person" is gated
 * separately (see isWrongPersonClaim): "I'm the wrong person to talk to"
 * is a live lead redirecting, not a wrong number.
 */
const WRONG_PHRASE = /\bwrong (number|person)\b/g;

/**
 * True when a negation (not, no, n't) sits in the same clause just before a
 * wrong-phrase match, so the caller is denying it is a wrong number rather
 * than saying it is one. A negation in an earlier clause does not count:
 * "I'm not Ray, you have the wrong number" still flags, because the "not"
 * belongs to "I'm not Ray", not to "you have the wrong number". A denial
 * after a question mark denies the question too: "Wrong number? No, this
 * is Ray" is the caller saying it is NOT a wrong number.
 */
function isNegatedWrongPhrase(
  normalized: string,
  matchIndex: number,
  matchEnd: number
): boolean {
  const before = normalized.slice(Math.max(0, matchIndex - 25), matchIndex);
  const lastBoundary = Math.max(
    before.lastIndexOf(","),
    before.lastIndexOf("."),
    before.lastIndexOf("!"),
    before.lastIndexOf("?"),
    before.lastIndexOf(";"),
    before.lastIndexOf(":")
  );
  const clause = lastBoundary >= 0 ? before.slice(lastBoundary + 1) : before;
  if (/\bnot\b|\bno\b|n't/.test(clause)) return true;
  const after = normalized.slice(matchEnd);
  if (!after.startsWith("?")) return false;
  return /\bnot\b|\bno\b|n't/.test(after.slice(1));
}

/**
 * True when a "wrong person" match is the caller saying the call reached
 * the wrong person, rather than saying they are the wrong person to talk
 * to. Only two shapes count: addressed to the caller's side ("you have
 * the wrong person", "you've got the wrong person", "you called the wrong
 * person", "you must have the wrong person") or the whole short turn
 * ("wrong person", "sorry, wrong person"). It never counts when it
 * follows "I'm"/"I am"/"am the" or is followed by "to talk to", "to ask",
 * "for that" or "for this": "I'm the wrong person to talk to, my husband
 * handles this" is a live lead redirecting, not a wrong number.
 */
function isWrongPersonClaim(normalized: string, match: RegExpExecArray): boolean {
  const before = normalized.slice(0, match.index);
  const after = normalized.slice(match.index + match[0].length);
  if (/\b(i'?m|i am|am) the\s*$/.test(before)) return false;
  if (/^\s*(to talk to|to ask|for that|for this)\b/.test(after)) return false;
  if (/\b(you have|you'?ve got|you called|you must have) the\s*$/.test(before)) return true;
  const whole = normalized.replace(/^[.,!?\s]+|[.,!?\s]+$/g, "");
  return whole === "wrong person" || whole === "sorry, wrong person";
}

/** True when the turn asks whether this is a wrong number, rather than saying it is one. */
function isWrongNumberQuestionClause(clause: string): boolean {
  return /\bis (this|that) the wrong (number|person|name)\b/.test(clause);
}

/**
 * Drop the clauses that ask whether this is a wrong number, keeping the
 * delimiters so the remaining clauses keep their boundaries. A question
 * must not cancel a later confirmation in the same turn: "Is this the
 * wrong number? Yes, you have the wrong number." still flags, because
 * only the question clause is dropped. A bare question ("Is this the
 * wrong number?") leaves nothing behind and does not flag.
 */
function dropWrongNumberQuestionClauses(normalized: string): string {
  const parts = normalized.split(/([.,!?;:])/);
  const kept: string[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const clause = parts[i];
    const delimiter = i + 1 < parts.length ? parts[i + 1] : "";
    if (isWrongNumberQuestionClause(clause)) {
      kept.push(delimiter);
      continue;
    }
    kept.push(clause + delimiter);
  }
  return kept.join("");
}

/**
 * Patterns that say the call reached the wrong person without using the
 * words "wrong number" or "wrong person". The negation guard
 * does not apply to them: "not my number" is itself the claim.
 * "Not the right person" is gated separately (see
 * isNotTheRightPersonClaim): a live lead redirecting ("I'm not the
 * right person to talk to, my husband handles this") must not flag.
 */
const WRONG_PERSON_OTHER_PATTERNS: RegExp[] = [
  /\bnot the person (you'?re|you are) (looking for|trying to reach)\b/,
  /\bno one (here )?by that name\b/,
  /\bnobody (here )?by that name\b/,
  /\b(is not|isn'?t) (his|her|their|my|our) (number|phone)\b/,
  /\bnot my number\b/
];

const NOT_THE_RIGHT_PERSON = /\bnot the right person\b/g;

/**
 * Redirect cues: the caller is fetching the person ("let me get my
 * husband", "I'll get him"), asking the AI to wait ("hold on", "one
 * moment"), or naming the household member who can take the call ("my
 * husband", "he is here"). Any of these anywhere in the turn means the
 * caller is redirecting, not saying the call reached the wrong person.
 * "He's/she's/he is/she is not" is a cue too: the "not" belongs to
 * someone else, not the speaker.
 */
const NOT_THE_RIGHT_PERSON_REDIRECT_CUES: RegExp[] = [
  /\blet me get\b/,
  /\bi'?ll get\b/,
  /\bhold on\b/,
  /\bhang on\b/,
  /\bone moment\b/,
  /\bone sec(ond)?\b/,
  /\b(he|she)( is|'?s) not\b/,
  /\bmy (husband|wife|brother|son)\b/,
  /\bis here\b/,
  /\bis home\b/
];

/**
 * What else in the same turn makes "not the right person" a wrong-person
 * claim: the turn also says it is a wrong house, says "you've/you have
 * (got) (the|a) wrong" or "you called (the) wrong" with a wrong-number
 * noun after "wrong", or says nobody by that name is there. The noun
 * after "wrong" is a closed list (number|house|home|place|phone|
 * address): the cues used to accept any word after wrong, so scheduling
 * phrases ("you called the wrong time", "you've got the wrong day")
 * and other non-number nouns ("wrong idea", "wrong guy") flagged a live
 * lead, and the bare "you called wrong" matched too. "Address" counts
 * only here, in the co-claim arm: on a home-seller line, "you have the
 * wrong address" with "not the right person" is the caller saying we
 * reached the wrong household. A bare "you have the wrong address" must
 * stay false (a property-address correction), which is why the main
 * WRONG_PHRASE comment already leaves "wrong address" out of the
 * wrong-number phrases. The bare "you have" and "you called" are NOT
 * cues: "you have to talk to Ray" and "you called at a bad time" are
 * redirects, not wrong-number claims. Each cue is checked per match with
 * the same negation gate as the main loop (see isNegatedWrongPhrase): a
 * negated cue ("you don't have the wrong house", "it's not the wrong
 * house") does not count. The noun alternatives share no prefix that
 * lets one match the start of another ("house" vs "home" differ at the
 * third letter), and the group is not repeated, so there is no
 * backtracking blowup (see the whole-turn comment below). "Person" is
 * NOT in the list: un-negated "wrong person" already returns from the
 * main WRONG_PHRASE loop when isWrongPersonClaim accepts it, so the
 * co-claim arm only reaches "person" after that gate has rejected a
 * redirect suffix ("to talk to", "to ask", "for that", "for this"), and
 * combined with "not the right person" those rejected redirects still
 * flagged. A co-claim match on "person" would only fire for a case the
 * main gate already refused.
 */
const NOT_THE_RIGHT_PERSON_WRONG_NUMBER_CLAIMS: RegExp[] = [
  /\bwrong house\b/g,
  /\byou('ve| have) (got )?(the |a )?wrong (number|house|home|place|phone|address)\b/g,
  /\byou called (the )?wrong (number|house|home|place|phone|address)\b/g,
  /\b(no one|nobody) (here )?by that name\b/g
];

/**
 * The whole short turn is the claim, allowing leading filler ("sorry",
 * "oh", "no", "um", "hi") with the usual punctuation, as the wrong-person
 * arm already does for "sorry, wrong person". "Oh sorry" is covered as
 * two fillers ("oh" then "sorry"); it is NOT a separate alternative,
 * because a repeated group whose alternatives overlap ("oh sorry" vs
 * "oh") backtracks exponentially on repeated filler (CodeQL js/redos).
 * The remaining alternatives share no prefix, so each filler position
 * has exactly one way to match. "Sorry, not the right person." flags;
 * "Sorry, not the right person, you have to call Ray." does not,
 * because the turn does not end at the claim.
 */
const NOT_THE_RIGHT_PERSON_WHOLE_TURN =
  /^(?:(?:sorry|oh|no|um|hi)[.,!?\s]+)*not the right person$/;

/**
 * True when a "not the right person" match is the caller saying the call
 * reached the wrong person. The old "I'm"/"I am" prefix veto and "to talk
 * to"/"to ask"/"for that"/"for this" suffix veto apply first, per match:
 * a match preceded by "I'm"/"I am" or followed by one of those phrases
 * is skipped, and only a match that survives the veto can count. It
 * counts only when the whole short turn is the claim ("Not the right
 * person.", "Sorry, not the right person.") or the same turn also
 * carries a tight wrong-number claim ("you have the wrong number, I'm
 * not the right person", "you called the wrong house"). A co-claim
 * counts only when it is not negated in its own clause (see
 * isNegatedWrongPhrase): "it's not the wrong number" and "you don't
 * have the wrong house" do not count, and a negated match never cancels
 * an un-negated one later in the same turn. It never counts when the
 * turn has a redirect cue: a live lead redirecting ("Not the right
 * person, let me get my husband.", "He's not the right person, I'll
 * get him.") must not flag the number.
 */
function isNotTheRightPersonClaim(normalized: string): boolean {
  NOT_THE_RIGHT_PERSON.lastIndex = 0;
  let match: RegExpExecArray | null;
  let eligible = false;
  while ((match = NOT_THE_RIGHT_PERSON.exec(normalized)) !== null) {
    const before = normalized.slice(0, match.index);
    const after = normalized.slice(match.index + match[0].length);
    if (/\b(i'?m|i am)\s*$/.test(before)) continue;
    if (/^\s*(to talk to|to ask|for that|for this)\b/.test(after)) continue;
    eligible = true;
    break;
  }
  if (!eligible) return false;
  if (NOT_THE_RIGHT_PERSON_REDIRECT_CUES.some((cue) => cue.test(normalized))) return false;
  const whole = normalized.replace(/^[.,!?\s]+|[.,!?\s]+$/g, "");
  if (NOT_THE_RIGHT_PERSON_WHOLE_TURN.test(whole)) return true;
  for (const cue of NOT_THE_RIGHT_PERSON_WRONG_NUMBER_CLAIMS) {
    cue.lastIndex = 0;
    let cueMatch: RegExpExecArray | null;
    while ((cueMatch = cue.exec(normalized)) !== null) {
      if (
        isNegatedWrongPhrase(normalized, cueMatch.index, cueMatch.index + cueMatch[0].length)
      ) {
        continue;
      }
      return true;
    }
  }
  return false;
}

/** True when one line of caller speech says this is the wrong number. */
function isWrongPersonText(text: string): boolean {
  // iOS Smart Punctuation sends U+2019. The patterns are written with a
  // straight apostrophe, so a curly one used to miss "isn't his number".
  const normalized = text
    .toLowerCase()
    .replace(/[\u2018\u2019\u201B\u2032]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return false;
  // Drop the question clauses first, then evaluate what is left: a
  // question must not cancel a later confirmation in the same turn.
  const remaining = dropWrongNumberQuestionClauses(normalized);
  if (!remaining.replace(/^[.,!?;:\s]+|[.,!?;:\s]+$/g, "").trim()) return false;
  // A wrong-phrase match only counts when it is not negated in its own
  // clause. If every match is negated, the other patterns still get a say.
  // A "wrong person" match counts only when it is a claim the call
  // reached the wrong person (see isWrongPersonClaim).
  WRONG_PHRASE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = WRONG_PHRASE.exec(remaining)) !== null) {
    if (isNegatedWrongPhrase(remaining, match.index, match.index + match[0].length)) continue;
    if (match[1] === "person" && !isWrongPersonClaim(remaining, match)) continue;
    return true;
  }
  return (
    isNotTheRightPersonClaim(remaining) ||
    WRONG_PERSON_OTHER_PATTERNS.some((pattern) => pattern.test(remaining))
  );
}

/** True when any caller turn says this is the wrong number. */
function callerSaidWrongPerson(turns: Array<{ content?: string | null }>): boolean {
  return turns.some((turn) => isWrongPersonText(turn.content ?? ""));
}

/**
 * True when the caller said on this leg that the call reached the wrong
 * person. Null when the transcript cannot be read (missing row, failed
 * read, still in progress after the settle reads): unknown, never a
 * wrong number, so a racing hangup can never flag a good number. It has
 * its own settle read (see readSettledCallerTurnsForWrongPerson): a
 * wrong-number line racing the hangup is missed if an earlier "hello"
 * decides first, so the row is re-read until completed before deciding.
 * callerSpokeOnCall keeps the shared settle with its early return on
 * saved speech, because any caller turn already proves the caller spoke.
 */
export async function wrongPersonOnCall(
  supabase: AnyClient,
  callControlId: string,
  opts: { sleep?: (ms: number) => Promise<void> } = {}
): Promise<boolean | null> {
  // An explicit branch (not ??) so the default sleep is a covered path on
  // its own: the coverage gate counts both sides of this if.
  let sleep = opts.sleep;
  if (!sleep) {
    sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  }
  try {
    const turns = await readSettledCallerTurnsForWrongPerson(supabase, callControlId, sleep);
    if (turns === null) return null;
    return callerSaidWrongPerson(turns);
  } catch (e) {
    console.error("call_outcome: wrong person check threw", e);
    return null;
  }
}

/**
 * The caller turns for a call, settled for the wrong-person check: a
 * completed row's turns decide, an errored row is unknown, an in_progress
 * row is re-read until completed before deciding, and null when the row
 * never settles. Unlike readSettledCallerTurns there is no early return
 * on saved speech: a wrong-number line can still arrive while the row
 * is in progress, so only the final turns decide.
 */
async function readSettledCallerTurnsForWrongPerson(
  supabase: AnyClient,
  callControlId: string,
  sleep: (ms: number) => Promise<void>
): Promise<Array<{ content?: string | null }> | null> {
  const transcript = await readTranscriptRow(supabase, callControlId);
  if (!transcript) return null;
  if (transcript.status === "completed") {
    return await readCallerTurns(supabase, transcript.id);
  }
  if (transcript.status === "errored") return null;
  if (transcript.status !== "in_progress") return null;
  for (let attempt = 0; attempt < TRANSCRIPT_SETTLE_READS; attempt++) {
    await sleep(TRANSCRIPT_SETTLE_DELAY_MS);
    const settled = await readTranscriptRow(supabase, callControlId);
    if (!settled) return null;
    if (settled.status === "completed") {
      return await readCallerTurns(supabase, settled.id);
    }
    if (settled.status === "errored") return null;
  }
  return null;
}

/**
 * The caller turns for a call, settled the same way callerSpokeOnCall
 * always has: a completed row's turns decide, an errored row is unknown,
 * an in_progress row is re-read a few times and unknown if it never
 * settles. Null when the row is missing or a read fails.
 */
async function readSettledCallerTurns(
  supabase: AnyClient,
  callControlId: string,
  sleep: (ms: number) => Promise<void>
): Promise<Array<{ content?: string | null }> | null> {
  const transcript = await readTranscriptRow(supabase, callControlId);
  if (!transcript) return null;
  const turns = await readCallerTurns(supabase, transcript.id);
  if (turns === null) return null;
  if (hasCallerSpeech(turns)) return turns;
  if (transcript.status === "completed") return turns;
  if (transcript.status === "errored") return null;
  if (transcript.status !== "in_progress") return null;
  for (let attempt = 0; attempt < TRANSCRIPT_SETTLE_READS; attempt++) {
    await sleep(TRANSCRIPT_SETTLE_DELAY_MS);
    const settled = await readTranscriptRow(supabase, callControlId);
    if (!settled) return null;
    if (settled.status === "completed") {
      return await readCallerTurns(supabase, settled.id);
    }
    if (settled.status === "errored") return null;
  }
  return null;
}

/** How many times to re-read an in_progress transcript row before giving up. */
const TRANSCRIPT_SETTLE_READS = 3;
/** Pause between re-reads of an in_progress transcript row (ms). */
const TRANSCRIPT_SETTLE_DELAY_MS = 1000;

type TranscriptRow = { id: string; status: string | null };

/** Read the transcript row for a call, with its finalize status. Null when the row is missing or the read fails. */
async function readTranscriptRow(
  supabase: AnyClient,
  callControlId: string
): Promise<TranscriptRow | null> {
  const { data: transcript, error: transcriptErr } = await supabase
    .from("voice_call_transcripts")
    .select("id, status")
    .eq("call_control_id", callControlId)
    .maybeSingle();
  if (transcriptErr) {
    console.error("call_outcome: transcript lookup", transcriptErr);
    return null;
  }
  const row = transcript as { id?: string; status?: string | null } | null;
  if (!row?.id) return null;
  return { id: row.id, status: row.status ?? null };
}

/** Read the caller turns for a transcript. Null when the read fails. */
async function readCallerTurns(
  supabase: AnyClient,
  transcriptId: string
): Promise<Array<{ content?: string | null }> | null> {
  const { data: turns, error: turnsErr } = await supabase
    .from("voice_call_transcript_turns")
    .select("content")
    .eq("transcript_id", transcriptId)
    .eq("role", "caller")
    .limit(1000);
  if (turnsErr) {
    console.error("call_outcome: caller turns lookup", turnsErr);
    return null;
  }
  return (turns ?? []) as Array<{ content?: string | null }>;
}

/** True when at least one caller turn has non-empty content. */
function hasCallerSpeech(turns: Array<{ content?: string | null }>): boolean {
  return turns.some((t) => (t.content ?? "").trim().length > 0);
}

// Minimal structural client (matches the _shared convention).
// deno-lint-ignore no-explicit-any
type AnyClient = any;

/** The session context's flow_run link (see OutboundSessionContext.flow_run). */
export type FlowRunLink = {
  run_id?: unknown;
  save_as?: unknown;
  marker?: unknown;
  step_index?: unknown;
};

/**
 * Apply `outcome` to the linked parked run. Returns true when THIS write
 * resumed the run (false: no/invalid link, run not awaiting this call's step,
 * a racing writer won, or a read/write error, all safe to ignore because
 * the timeout sweep backstops a never-resumed run).
 *
 * `reason` sharpens the coarse outcome (a machine answering rides `no_answer`
 * with a voicemail reason, for instance). It is written alongside the outcome
 * as the companion vars every place_ai_call step declares, so a template
 * reading `{{vars.call_outcome_label}}` after a call that completed NORMALLY
 * sees the same thing it would after a refusal, rather than an empty string.
 *
 * `answeredBy` names the teammate who actually answered a live handoff when
 * the writer can prove it (the reach ladder's bridged rung). Without it a
 * transferred outcome still writes the exact "a teammate" fallback, so the
 * team alert never invents a name and never keeps a stale one.
 */
export async function resumeFlowRunWithCallOutcome(
  supabase: AnyClient,
  link: FlowRunLink | null | undefined,
  outcome: PlaceCallOutcome,
  reason?: string | null,
  answeredBy?: string | null
): Promise<boolean> {
  const runId = typeof link?.run_id === "string" ? link.run_id : "";
  if (!runId) return false;
  const saveAs =
    typeof link?.save_as === "string" && link.save_as.trim() ? link.save_as : "call_outcome";
  const marker =
    typeof link?.marker === "string" && link.marker.trim() ? link.marker : "__called_unknown";
  try {
    const { data, error } = await supabase
      .from("ai_flow_runs")
      .select("id, status, context, revision")
      .eq("id", runId)
      .maybeSingle();
    if (error || !data) {
      if (error) console.error("call_outcome: run lookup", error);
      return false;
    }
    const run = data as {
      id: string;
      status: string;
      context: Record<string, unknown> | null;
      revision: number;
    };
    if (run.status !== "awaiting_call") return false;
    // Belt-and-braces: the parked step must be the one this call was placed
    // for (a stale link from a re-run must never resolve a different wait).
    const waiting = (run.context?.waiting_call ?? {}) as { step_index?: unknown };
    if (
      typeof link?.step_index === "number" &&
      typeof waiting.step_index === "number" &&
      waiting.step_index !== link.step_index
    ) {
      return false;
    }
    const prevVars =
      run.context?.vars && typeof run.context.vars === "object"
        ? (run.context.vars as Record<string, unknown>)
        : {};
    const [reasonVar, labelVar, answeredByVar] = callOutcomeCompanionVars(saveAs);
    const nextContext = {
      ...(run.context ?? {}),
      vars: {
        ...prevVars,
        [saveAs]: outcome,
        // Always overwritten, never merged: a retry ladder can reuse one
        // outcome var across attempts, and a stale reason from the previous
        // attempt would be worse than none.
        [reasonVar]: reason ?? "",
        [labelVar]: callOutcomeLabel(outcome, reason),
        [answeredByVar]: callOutcomeAnsweredBy(outcome, answeredBy),
        // When this transfer landed, so a later alert holding several
        // transferred companions names the most recent answerer, never
        // whichever companion sits first in the vars object. Blanked
        // with the name on every non-transferred outcome.
        [callOutcomeAnsweredByAtVar(saveAs)]:
          outcome === "transferred" ? new Date().toISOString() : "",
        [marker]: "1"
      },
      waiting_call: {
        ...(run.context?.waiting_call as Record<string, unknown>),
        result: outcome
      }
    };
    const { data: updated, error: updErr } = await supabase
      .from("ai_flow_runs")
      .update({
        status: "queued",
        respond_by_at: null,
        claimed_at: null,
        context: nextContext,
        updated_at: new Date().toISOString()
      })
      .eq("id", run.id)
      .eq("revision", run.revision)
      .eq("status", "awaiting_call")
      .select("id");
    if (updErr) {
      console.error("call_outcome: run resume", updErr);
      return false;
    }
    return ((updated ?? []) as unknown[]).length > 0;
  } catch (e) {
    console.error("call_outcome: resume threw", e);
    return false;
  }
}
