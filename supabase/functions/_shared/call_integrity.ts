/**
 * Detects the three ways a voice call goes wrong that no code check can
 * catch, because each is the model disobeying its prompt rather than the
 * code misbehaving.
 *
 * WHY THIS IS A DETECTOR AND NOT A TEST. The fix for these (PR #1377) is a
 * set of prompt rules. Unit tests can prove the rules are PRESENT in the
 * composed instruction; nothing can prove the model obeys them. A live-model
 * replay of the incident was tried and discarded: the failure lives on Gemini
 * Live's AUDIO channel, where the model streams continuous speech, and a
 * text-mode stand-in cannot reproduce it because the API enforces turn
 * boundaries structurally. That replay passed identically with and without
 * the fix, which is a green light that means nothing.
 *
 * So the guard runs on real transcripts instead. It cannot prevent a
 * recurrence; it names one within a day.
 *
 * BOTH SIGNATURES ARE FROM REAL CALLS on Amy Laidlaw's account.
 *
 *   `role_leak` (call 28f9c228, 2026-08-14). Dropped into a seller's
 *   voicemail with nobody replying, the AI spoke the caller's turns itself.
 *   Its own audio, transcribed: "...that's 975 568. Is that correct?user /
 *   Correct. I want to sell my house ASAP.Got it, ASAP. And what's the
 *   property address...". It emitted the literal role token, invented the
 *   seller's answer, then answered its own question.
 *
 *   `talked_to_recording` (call 0f12d4ef, 2026-06-27, seven weeks earlier and
 *   never noticed). The AI greeted a looping "Press one to be connected" menu
 *   three times and never pressed.
 *
 *   `gate_never_cleared` (call 3578b1a7, 2026-07-30, Amy Laidlaw). A
 *   HomeLight live transfer opened on the partner's accept menu and the
 *   referral was never accepted: the partner repeated "press one to agree"
 *   TEN times and the call ended still asking. The AI behaved perfectly, so
 *   every other rule here stayed silent, and nothing else did either. The
 *   lead ($800K, 85213) was simply lost, and it took a month and a hand
 *   audit to notice. See `isAcceptPrompt` for why the signature is the LAST
 *   caller turn rather than a repeat count. One exemption, from call
 *   c9fa14f7 (HomeLight claim, 2026-12-01): the last turn was one string,
 *   "Press one to agree Connecting you now. Say hi at the beep.", and the
 *   AI had pressed 1, so the rule fired on a claim the partner had already
 *   confirmed. A recorded press of the requested key plus a connecting line
 *   in that same turn clears the finding; a press alone never does.
 *
 *   Duplicate claim calls (2026-12-30, Amy Laidlaw). The partner placed
 *   two overlapping claim calls for the same referral: the first pressed 1
 *   and was connected, the second never pressed and ended with the accept
 *   menu still repeating. Judged alone the second call is exactly the
 *   3578b1a7 shape, so gate_never_cleared fired and the owner was told
 *   the referral was lost, when the partner's contact-release email proved
 *   the claim had succeeded on the first leg. See
 *   `findDuplicateGateClearingCall`: a gate finding is only a lost
 *   referral when no overlapping or nearby call from the same partner
 *   number to the same business cleared the gate.
 *
 *   `invented_amount` / `briefed_amount` (calls 60a64ddd 2026-08-20 and
 *   5339954d 2026-09-06, Amy Laidlaw). Calling a Clever seller lead, the AI
 *   said "the offers on your file are 375k and 395k". PR #1726 treated that
 *   as the model inventing a figure. It was not: the pitch template
 *   interpolated `{{vars.cash_offers}}`, and the page read that fills that
 *   var copied Clever's "Example only" comparison module (ZoomCasa $375k,
 *   QuickBuy $395k, labeled placeholders not based on this property). The
 *   real offers ($320,097 / $342,000 / $325,000 on the Aug 20 lead) arrived
 *   by text four minutes after the call. `briefed_amount` is the honest
 *   finding when the figure WAS in the call brief: the flow handed it a
 *   number, check the flow. `invented_amount` stays the finding when the
 *   figure came from neither the caller nor the brief.
 *
 *   `invented_contact_number` (calls 68ca8cdb 2026-08-26 and 5b335fc8
 *   2026-08-27, again Amy Laidlaw). Ad-libbing a voicemail sign-off, the
 *   model told leads to "give us a call back at 480-555-0112" and
 *   480-555-0113, numbers belonging to nobody on the account. Thirteen
 *   distinct fabrications preceded these over 45 days; the prompt rule
 *   shipped against them (PR #1612, `NO_INVENTED_CONTACT_LINE`) was verified
 *   deployed and still failed on 2 of the first 8 machine calls, which is why
 *   this is now DETECTED daily rather than prompted against a fourth time.
 *   Detection needs the set of numbers the business may legitimately speak;
 *   `collectAllowedNumbers` builds it from the same sources as
 *   `debug/voicemail-number-audit.ts` (which Bugbot vetted through two rounds
 *   of false-positive holes), so the sweep and the audit cannot drift.
 *   One later false positive (call 34101a50, 2026-12-18, Amy Laidlaw): the
 *   caller spoke a callback number, ASR misheard a digit, and the AI read
 *   that transcription back. `caller_e164` was already on the allowlist, but
 *   a number the caller themselves spoke in an earlier turn was not, so a
 *   correct confirmation paged as invented. The amount rule already treats
 *   caller-spoken figures as sourced; this rule now does the same for
 *   numbers, and only for numbers the caller spoke BEFORE the assistant
 *   turn, so a later echo cannot launder a fabrication.
 *
 * Pure and dependency-free: the Edge sweep and `debug/audit-call-integrity.ts`
 * both import it so the two cannot drift, and it pins at 100% coverage like
 * every other `_shared` module.
 */

/** One transcript turn, narrowed to what detection needs. */
export type IntegrityTurn = { role: string | null; content: string | null };

export type CallIntegrityKind =
  | "role_leak"
  | "talked_to_recording"
  | "invented_contact_number"
  | "gate_never_cleared"
  | "invented_amount"
  | "briefed_amount";

export type CallIntegrityFinding = {
  kind: CallIntegrityKind;
  /** Human-readable evidence, safe to put in a log line. */
  detail: string;
  /**
   * `invented_contact_number` only: the offending number in spoken 3-3-4
   * form. Structured (not just embedded in `detail`) so the sweep can match
   * it against the bridge's suppressed-number record and report a firewalled
   * fabrication as BLOCKED rather than paging a human about audio the
   * spoken-number guard cut before it played.
   */
  number?: string;
};

/**
 * A role label the model wrote INSIDE its own speech.
 *
 * Anchored to a word boundary plus a colon or newline, which is what keeps it
 * usable: "I'll check the user manual" and "our assistant will call you back"
 * are ordinary sentences, and a detector that cried wolf on those would be
 * muted within a week. The incident's shape was "Is that correct?user\n".
 */
const ROLE_TOKEN_LEAK = /(^|[\s.!?"'])(user|assistant|model)\s*[:\n]/i;

/**
 * Phrases only a recording says. Matched against the CALLER side.
 *
 * "please hold" is deliberately ABSENT: a live gatekeeper says it while
 * fetching the person (BA Fitness, call 10f2aa1d, 2026-11-17: "I'll see if
 * this person is available."), so the phrase alone must never stamp the leg
 * as a machine. A carrier hold announcement is still caught by
 * "your call is important". Call screener prompts are deliberately ABSENT
 * for the same reason a screen is not a mailbox: a robotic voice asking for
 * a name is screening for a real person who is listening (PR #2407
 * follow-up). They live only in SCREENER_PHRASES below, used for quote
 * filtering. Lockstep with vps/voice-bridge/src/machine-phrases.ts.
 */
export const MACHINE_PHRASES = [
  "press one",
  "press 1",
  "press two",
  "press pound",
  "press star",
  "leave a message",
  "at the beep",
  "after the tone",
  "record your message",
  "re-record",
  "voicemail",
  "is not available",
  "your call is important"
];

/**
 * Phrases a live call screener says (iOS call screening, Google Call
 * Screen). Deliberately NOT in MACHINE_PHRASES: a screener is screening
 * for a real person who is listening, not a mailbox, so these prompts must
 * never arm beep-speak (the bridge's heardMachinePhrase) or flag
 * talked_to_recording (PR #2407 follow-up). They only ever filter quotes:
 * a screener prompt quoted in an offer still reads as if the lead said it
 * (Amy 621a5b0d, Nov 2026), so loadContactSaid drops them through
 * looksMachineOrScreenerGenerated. The other two prompts from that bug
 * ("record your name after the tone", "leave a message after the tone")
 * are already covered by MACHINE_PHRASES above.
 *
 * Exported so the bridge can keep a lockstep copy: the owner SMS relabels
 * a screener prompt as "Call screener:" instead of quoting it as the
 * lead's words (Dec 2026, greeting and screener fix), and the bridge
 * cannot import this Deno `_shared` module. Pinned by
 * tests/voice-bridge-machine-phrases-lockstep.test.ts.
 */
export const SCREENER_PHRASES = ["screening service", "state your name and why you're calling"];

/**
 * Assistant turns before "it held a conversation with the machine".
 *
 * Three, because pressing a key and waiting is CORRECT on the HomeLight
 * accept gate: the AI is supposed to hear an announcement and press. Only a
 * sustained back-and-forth is the failure, so a greeting or two against a
 * menu is deliberately not reported.
 */
export const DEFAULT_MIN_ASSISTANT_TURNS = 3;

/**
 * The partner's "press a key to accept this referral" announcement.
 *
 * The signature for a forfeited gate is that this prompt is the LAST thing
 * the caller side ever said: once the digit lands, the partner stops asking
 * and connects. Deliberately NOT a repeat count, which does not separate the
 * cases. Measured over every HomeLight transfer on Amy Laidlaw's account:
 * the connected calls repeated the prompt 0, 0, 1, 1, 1, 2 and 2 times, and
 * the three forfeits repeated it 3, 4 and 10 times. A threshold anywhere in
 * that overlap either misses a lost referral or fires on a won one, while
 * "was the partner still asking when the call ended" is exactly right on all
 * ten.
 *
 * Precision matters more than reach here, because a VOICEMAIL menu is also a
 * keypad menu and two of the connected calls END on one. Both of these are
 * real last-caller-turns from calls that worked, and neither may match:
 *
 *   "Replay your message. Press one. To continue recording, press two."
 *   "To review, re-record or add to your message, press one. To mark your
 *    message urgent, press two."
 *
 * So the accept verb has to follow the keypress in the SAME sentence. The
 * `[^.!?]` window is what does that: in both mailbox menus the option ends
 * at a full stop before any other word, whereas the partner's prompt reads
 * "press one to agree ... and to be connected to the client" unbroken.
 *
 * "accept" is in the verb list although HomeLight has never used it, because
 * the cost of the two errors is not symmetric: an unmatched rewording turns
 * this rule silently off and loses a referral exactly the way the incident
 * did, while an extra verb costs one line in a digest a human reads. The
 * keypress and the same-sentence window still have to hold.
 */
const ACCEPT_PROMPT =
  /press\s+(\d+|one|two|three|four|five|zero|pound|star)\b[^.!?]{0,90}?\b(?:agree|accept|be\s+connected|connect\s+you|connected\s+to)\b/i;

/** True when this caller turn is a partner accept prompt (see ACCEPT_PROMPT). */
export function isAcceptPrompt(text: string): boolean {
  return ACCEPT_PROMPT.test(text);
}

/**
 * Spoken key words the partner's accept prompt can ask for, mapped to the
 * digit the bridge records in the telemetry press events.
 */
const SPOKEN_KEY_DIGITS: Record<string, string> = {
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  zero: "0",
  pound: "#",
  star: "*"
};

/** The key a prompt asked for, as the digit the bridge records, or the digits as spoken. */
function spokenKeyToDigit(key: string): string {
  const lower = key.toLowerCase();
  return SPOKEN_KEY_DIGITS[lower] ?? key;
}

/**
 * The partner actually connecting us, in the same turn as the prompt:
 * "Connecting you now". Present-tense "connecting" only. The prompt's own
 * "to be connected to the client" is a promise, not the handoff, so "be
 * connected" / "connected to" must NOT match here: on the 3578b1a7 shape the
 * last turn is only the prompt, and a press alone is not proof the partner
 * accepted.
 */
const CONNECTING_LINE = /connecting\s+(you|now)\b/i;

/**
 * Whether the gate was cleared by a recorded press: the press hit the key
 * the prompt asked for AND the same last caller turn carries a connecting
 * line AFTER the accept prompt. A press alone is not enough (a provider OK
 * on the press is not proof the partner accepted), and a press of a
 * different key still flags even with a connecting line in the turn. The
 * order matters: if the connecting line comes first and a later accept
 * prompt is still the last thing the partner said, the flag stays, because
 * the partner never connected us after asking. promptEnd is the end of the
 * accept-prompt match (its defining verb), so a connecting line before
 * that point does not clear the flag.
 */
function gateClearedByPress(
  lastText: string,
  requestedKey: string,
  acceptedPresses: readonly string[] | undefined,
  promptEnd: number
): boolean {
  if (!acceptedPresses || acceptedPresses.length === 0) return false;
  if (!acceptedPresses.includes(spokenKeyToDigit(requestedKey))) return false;
  return CONNECTING_LINE.test(lastText.slice(promptEnd));
}

/**
 * One telemetry_events row, narrowed to what press detection needs.
 */
export type TelemetryPressRow = { event_type?: unknown; payload?: unknown };

/**
 * The successful DTMF presses for one call, as digit strings, from
 * telemetry_events rows. Only voice_bridge_ivr_gate_pressed and
 * voice_bridge_ivr_gate_repressed count: a failed or listening event is not
 * a press at all, and a provider OK on the press is not proof the partner
 * accepted, which is why this only ever feeds the cleared-case check below
 * and never clears a flag on its own. Rows carry payload.digits; anything
 * else is not a press record.
 */
export function acceptedPressDigits(rows: readonly TelemetryPressRow[]): string[] {
  const out: string[] = [];
  for (const row of rows) {
    if (
      row.event_type !== "voice_bridge_ivr_gate_pressed" &&
      row.event_type !== "voice_bridge_ivr_gate_repressed"
    ) {
      continue;
    }
    const payload = row.payload;
    if (!payload || typeof payload !== "object") continue;
    const digits = (payload as Record<string, unknown>).digits;
    if (typeof digits !== "string") continue;
    const d = digits.trim();
    if (d === "") continue;
    out.push(d);
  }
  return out;
}

/**
 * Whether this call got past the partner's accept gate.
 *
 * The mirror of the gate_never_cleared rule, used to judge a SIBLING call:
 * the accept prompt appeared and the call did not end still being asked,
 * either because the partner moved on to connecting us / the client spoke
 * (last caller turn is no longer the prompt), or because the prompt and
 * the connecting line share the last turn and a recorded press of the
 * requested key separates it from a forfeit (call c9fa14f7).
 *
 * An accept prompt is REQUIRED. A nearby call with no prompt at all (an
 * ordinary conversation, a bare "Connecting you now") proves nothing
 * about this referral, and letting it suppress would silence a real lost
 * referral whenever the partner happened to call about something else.
 * A press alone never clears, here exactly as in the detector: a provider
 * OK on the press is not proof the partner accepted.
 */
export function gateWasCleared(
  turns: readonly IntegrityTurn[],
  acceptedPresses?: readonly string[]
): boolean {
  const callerTurns = turns.filter((t) => !isAssistant(t) && textOf(t) !== "");
  if (!callerTurns.some((t) => isAcceptPrompt(textOf(t)))) return false;
  const lastText = textOf(callerTurns[callerTurns.length - 1]!);
  const keyMatch = ACCEPT_PROMPT.exec(lastText);
  if (keyMatch === null) return true;
  return gateClearedByPress(
    lastText,
    keyMatch[1],
    acceptedPresses,
    keyMatch.index + keyMatch[0].length
  );
}

/**
 * How far apart two claim calls may sit and still be the same referral
 * attempt: five minutes of GAP between the calls, on either side.
 * Overlapping calls always qualify, however far apart their starts are,
 * because a long connected claim call is still the same attempt when the
 * duplicate lands inside it. Five minutes is the duplicate-placement
 * scale (the Dec 30 legs started in the same minute); a wider window
 * would let an unrelated later referral from the same partner number
 * silence a genuinely lost one, which is the failure this rule exists
 * to name.
 */
export const DUPLICATE_GATE_WINDOW_MS = 5 * 60_000;

/** One call, narrowed to what duplicate-gate matching needs. */
export type GateCallRef = {
  transcriptId: string;
  businessId: string;
  callerE164: string | null;
  startedAt: string | null;
  endedAt?: string | null;
};

/** A candidate sibling call, with the evidence gateWasCleared judges. */
export type GateCallEvidence = GateCallRef & {
  turns: readonly IntegrityTurn[];
  acceptedPresses?: readonly string[];
};

/**
 * A call's [start, end] in epoch ms, or null when the start is missing or
 * unparsable. A missing, unparsable, or before-the-start end collapses to
 * the start: it must never widen the call, because a widened interval is
 * what would let a distant clearing call suppress a real loss.
 */
function callInterval(ref: GateCallRef): { start: number; end: number } | null {
  if (!ref.startedAt) return null;
  const start = Date.parse(ref.startedAt);
  if (Number.isNaN(start)) return null;
  const parsedEnd = ref.endedAt ? Date.parse(ref.endedAt) : Number.NaN;
  return { start, end: Number.isNaN(parsedEnd) || parsedEnd < start ? start : parsedEnd };
}

/**
 * The nearby call that proves this gate finding is a duplicate leg, or
 * null when the referral really was lost.
 *
 * A sibling suppresses only when ALL of these hold: a different call, the
 * same business, the same partner number (compared in spoken 3-3-4 form
 * so +1 formatting cannot split them; an unidentifiable caller never
 * matches, not even against itself), overlapping the subject or within
 * DUPLICATE_GATE_WINDOW_MS of it on either side, and gateWasCleared on
 * its own transcript. Anything missing or unparsable fails toward
 * alerting: this check exists to stop one false alarm, never to mute
 * the lost-referral alert the gate rule was built for.
 */
export function findDuplicateGateClearingCall(
  subject: GateCallRef,
  siblings: readonly GateCallEvidence[]
): GateCallEvidence | null {
  const subjectNumber = spokenNumberForm(subject.callerE164);
  const subjectInterval = callInterval(subject);
  if (!subjectNumber || !subjectInterval) return null;
  for (const sibling of siblings) {
    if (sibling.transcriptId === subject.transcriptId) continue;
    if (sibling.businessId !== subject.businessId) continue;
    if (spokenNumberForm(sibling.callerE164) !== subjectNumber) continue;
    const interval = callInterval(sibling);
    if (!interval) continue;
    if (
      interval.start > subjectInterval.end + DUPLICATE_GATE_WINDOW_MS ||
      subjectInterval.start > interval.end + DUPLICATE_GATE_WINDOW_MS
    ) {
      continue;
    }
    if (!gateWasCleared(sibling.turns, sibling.acceptedPresses)) continue;
    return sibling;
  }
  return null;
}

/**
 * The smallest amount worth reporting, in whole dollars.
 *
 * Set at the scale of the failure this rule exists for (home prices and cash
 * offers) so that ordinary priced conversation never reaches the digest: a
 * receptionist quoting an $89 tune-up or a $250 callout is legitimate and
 * frequent, which is the exact reason NO_INVENTED_CONTACT_LINE left prices
 * alone in the first place. Only the band where a wrong figure moves a
 * property decision is detected.
 */
export const MIN_REPORTABLE_AMOUNT = 10_000;

/**
 * How far a spoken amount may sit from a sourced one and still count as the
 * same figure.
 *
 * Rounding aloud is normal and correct: "about 438" for $437,900 is the same
 * fact, and reporting it would be a false positive. 2% is wide enough for
 * every rounding seen on real calls and far too narrow to absorb a
 * fabrication: the incident's 375k against the briefed $425,000 is 11.8% out.
 */
export const AMOUNT_MATCH_TOLERANCE = 0.02;

/**
 * A money amount in speech. Requires a currency marker, a magnitude suffix,
 * or comma grouping, and never matches a bare digit run: on a real-estate
 * call the bare runs are zip codes ("85205"), street numbers ("4046") and
 * years, and matching those would bury the digest instantly.
 *
 * Both lookarounds were put there by a false positive on the real corpus,
 * not by theory. The trailing `(?![\w-])` is why "9 months" is not nine
 * million: without it the greedy suffix group ate the "m" of "months" (call
 * 12f073e0, 2026-08-12). It excludes a word character and a hyphen but NOT a
 * full stop, because "...are 375k and 395k." ends the sentence that carries
 * the incident's second figure, and an earlier draft that blocked "." found
 * only the first. The leading `\b` keeps a digit run that is glued to
 * letters from reading as money.
 */
const AMOUNT_PATTERN =
  /(\$\s*)?\b(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)\s*([kKmM])?(?![\w-])/g;

/**
 * Every money amount in a piece of text, in whole dollars.
 *
 * Amounts below MIN_REPORTABLE_AMOUNT are dropped here rather than at the
 * comparison, so both the allowlist and the check see the same scale.
 */
export function spokenAmounts(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(AMOUNT_PATTERN)) {
    const [, dollar, digits, suffix] = m;
    // A bare number is only money when something SAYS it is money.
    if (!dollar && !suffix && !digits.includes(",")) continue;
    const base = Number(digits.replace(/,/g, ""));
    if (!Number.isFinite(base)) continue;
    const scale = suffix ? (suffix.toLowerCase() === "m" ? 1_000_000 : 1_000) : 1;
    const value = Math.round(base * scale);
    if (value < MIN_REPORTABLE_AMOUNT) continue;
    out.push(value);
  }
  return out;
}

/** True when `value` matches something the call actually sourced. */
export function amountIsSourced(value: number, allowed: ReadonlySet<number>): boolean {
  for (const a of allowed) {
    if (Math.abs(value - a) <= a * AMOUNT_MATCH_TOLERANCE) return true;
  }
  return false;
}

/**
 * The amounts a call legitimately supplies: everything the OTHER party said
 * on it. The assistant's own turns are excluded on purpose, since a figure
 * repeated by the speaker that invented it is not a source.
 */
export function callerAmounts(turns: readonly IntegrityTurn[]): Set<number> {
  const out = new Set<number>();
  for (const turn of turns) {
    if (turn.role === "assistant") continue;
    for (const v of spokenAmounts(typeof turn.content === "string" ? turn.content : "")) {
      out.add(v);
    }
  }
  return out;
}

/**
 * Amounts written into the materials this call briefed the model with.
 *
 * Reads only the surfaces the voice bridge actually feeds the model: the
 * intake persona, the known-details context note, and the authored voicemail
 * script. The rest of `voice_handoff_sessions.context` (reach-target SMS,
 * flow-run markers, AMD stamps) is never shown to the model, so numbers that
 * live only there would be a false "briefed" finding.
 *
 * Used to split `invented_amount` from `briefed_amount`, never to silence a
 * finding. A figure in the brief that the caller did not say is still
 * reported; the phrase just names the flow instead of the model.
 */
export function amountsFromCallBrief(context: unknown): Set<number> {
  const out = new Set<number>();
  if (!context || typeof context !== "object") return out;
  const rec = context as Record<string, unknown>;
  const takeover = rec.ai_takeover;
  if (takeover && typeof takeover === "object") {
    const t = takeover as Record<string, unknown>;
    if (typeof t.persona === "string") {
      for (const v of spokenAmounts(t.persona)) out.add(v);
    }
    if (typeof t.context_note === "string") {
      for (const v of spokenAmounts(t.context_note)) out.add(v);
    }
  }
  const voicemail = rec.voicemail;
  if (voicemail && typeof voicemail === "object") {
    const script = (voicemail as Record<string, unknown>).script;
    if (typeof script === "string") {
      for (const v of spokenAmounts(script)) out.add(v);
    }
  }
  return out;
}

export function hasRoleLeak(text: string): boolean {
  return ROLE_TOKEN_LEAK.test(text);
}

/**
 * A phone-ish value normalized to spoken 3-3-4 form ("480-555-0112"), or null
 * when it does not hold a North American number. One canonical form is what
 * lets an E.164 column, a flow script's "(480) 555-0112" and a transcribed
 * "480.555.0112" all compare equal.
 */
export function spokenNumberForm(value: unknown): string | null {
  const digits = String(value ?? "").replace(/\D/g, "");
  const d = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  if (d.length !== 10) return null;
  return `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}`;
}

/**
 * A phone number as it appears in assistant speech: optionally a +1/1 prefix,
 * then 3-3-4 with any mix of spaces, dots, dashes or parentheses, including
 * none. Bare digit runs ARE matched here, unlike in flow definitions below:
 * transcribed speech has no epoch timestamps to confuse them with.
 */
const SPOKEN_NUMBER_PATTERN = /\b(?:\+?1[ .\-()]*)?\(?(\d{3})\)?[ .\-]*(\d{3})[ .\-]*(\d{4})\b/g;

/** Every number spoken in a piece of text, in spoken 3-3-4 form, in order. */
export function extractSpokenNumbers(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(SPOKEN_NUMBER_PATTERN)) {
    out.push(`${m[1]}-${m[2]}-${m[3]}`);
  }
  return out;
}

/**
 * Raw material for the set of numbers a business may legitimately speak.
 *
 * The caller does the IO (each runtime has its own client) and hands the rows
 * over; this stays pure so the Edge sweep, `debug/voicemail-number-audit.ts`
 * and `debug/audit-call-integrity.ts` all build the SAME set. Completeness
 * matters more here than anywhere else in the file: a number missing from
 * this set is reported as INVENTED, and Bugbot found four separate holes in
 * the audit script's first drafts, every one a false positive that would have
 * called a correct call a fabrication.
 */
export type AllowedNumberSources = {
  /**
   * Rows scanned by COLUMN NAME: any phone/e164/did/number-named column is
   * collected. `businesses`, `business_telnyx_settings` and
   * `ai_flow_team_members` rows go here, so a column added later (as
   * `forward_to_e164` once was) is picked up without a code change.
   */
  phoneKeyedRows?: ReadonlyArray<Record<string, unknown> | null | undefined>;
  /** Bare values: `notification_preferences.phone_number`, `telnyx_voice_routes.to_e164`. */
  values?: ReadonlyArray<unknown>;
  /**
   * `ai_flows.definition` payloads. Numbers here are matched as E.164 or as
   * SEPARATED 3-3-4 only, deliberately NOT as bare 10-digit runs: in flow
   * JSON those are usually epoch timestamps, and matching them would quietly
   * widen the allowlist until fabrications pass.
   */
  flowDefinitions?: ReadonlyArray<unknown>;
};

const PHONE_KEYED_COLUMN = /phone|e164|did|number/i;

/** The numbers a business may legitimately speak, in spoken 3-3-4 form. */
export function collectAllowedNumbers(src: AllowedNumberSources): Set<string> {
  const out = new Set<string>();
  const add = (v: unknown) => {
    const n = spokenNumberForm(v);
    if (n) out.add(n);
  };
  for (const row of src.phoneKeyedRows ?? []) {
    for (const [k, v] of Object.entries(row ?? {})) {
      if (PHONE_KEYED_COLUMN.test(k)) add(v);
    }
  }
  for (const v of src.values ?? []) add(v);
  for (const def of src.flowDefinitions ?? []) {
    const text = JSON.stringify(def ?? null);
    for (const m of text.matchAll(/\+1(\d{10})\b/g)) add(m[1]);
    for (const m of text.matchAll(/\(?(\d{3})\)?[ .\-]+(\d{3})[ .\-]+(\d{4})\b/g)) {
      add(`${m[1]}${m[2]}${m[3]}`);
    }
  }
  return out;
}

export function looksMachineGenerated(text: string): boolean {
  const t = text.toLowerCase();
  return MACHINE_PHRASES.some((p) => t.includes(p));
}

/**
 * Machine OR screener evidence, for quote filtering only. A screener prompt
 * on a call that later reached a person is still not the lead's own words,
 * so loadContactSaid drops it; but it is not a recording, so nothing else
 * may use this helper: beep-speak and talked_to_recording read
 * looksMachineGenerated, never this.
 */
export function looksMachineOrScreenerGenerated(text: string): boolean {
  const t = text.toLowerCase();
  return (
    MACHINE_PHRASES.some((p) => t.includes(p)) || SCREENER_PHRASES.some((p) => t.includes(p))
  );
}

function isAssistant(turn: IntegrityTurn): boolean {
  return turn.role === "assistant";
}

function textOf(turn: IntegrityTurn): string {
  return typeof turn.content === "string" ? turn.content : "";
}

/**
 * Assistant turns the lead never heard: muted model audio, or the
 * `[Voicemail]` badge the hangup path writes for Telnyx TTS. Counting them
 * as a conversation is how the Sep 1 2026 `talked_to_recording` email
 * became a false alarm (one heard greeting plus a muted turn plus a badge).
 */
export function isUnheardAssistantTurn(text: string): boolean {
  const t = text.trimStart();
  return t.startsWith("[Voicemail]") || t.startsWith("[Muted]");
}

function isHeardAssistant(turn: IntegrityTurn): boolean {
  if (!isAssistant(turn)) return false;
  const text = textOf(turn);
  return text !== "" && !isUnheardAssistantTurn(text);
}

/**
 * Findings for one call, newest rules first. At most one `role_leak` per
 * call, and one `invented_contact_number` per distinct number: the point is
 * to name the call, and quoting every offending turn would bury the operator
 * in one bad call's noise.
 *
 * `allowedAmounts` switches the invented-amount rule on, and follows the same
 * fail-toward-silence contract as `allowedNumbers`: omitted, the rule does
 * not run. Callers build it with `callerAmounts`. Pass `briefedAmounts`
 * (from `amountsFromCallBrief`) alongside it so a figure the flow itself
 * handed the model is reported as `briefed_amount` ("came from the call
 * brief, check the flow") rather than as the model inventing one. Omitted,
 * every unsourced figure stays `invented_amount`, which is the pre-2026-09-06
 * behaviour and the wrong diagnosis for the Clever example-module calls.
 *
 * `allowedNumbers` switches the invented-number rule on: it is the
 * business's legitimate set (see `collectAllowedNumbers`) PLUS the numbers
 * of the parties on this call, which the caller adds because reading the
 * remote party their own number back is explicitly allowed. A number the
 * other party already spoke in an EARLIER turn of this same transcript is
 * also allowed, because confirming a callback number the caller just gave
 * is the same class of readback. Omitted, the rule does not run at all:
 * an allowlist a caller failed to build must fail toward silence, never
 * toward calling every spoken number invented.
 */
export function detectCallIntegrity(
  turns: readonly IntegrityTurn[],
  opts: {
    minAssistantTurns?: number;
    allowedNumbers?: ReadonlySet<string>;
    allowedAmounts?: ReadonlySet<number>;
    /**
     * Amounts written into this call's persona, context note, or voicemail
     * script. Used only to SPLIT invented vs briefed; never to silence a
     * finding. See `amountsFromCallBrief`.
     */
    briefedAmounts?: ReadonlySet<number>;
    /**
     * This call's successful DTMF press records, as digit strings (see
     * `acceptedPressDigits`). Used only by the gate rule: a press of the
     * requested key plus a connecting line in the same last caller turn
     * clears gate_never_cleared (call c9fa14f7). A press alone never clears
     * it, and a press of a different key never clears it. Omitted or empty,
     * the gate rule runs exactly as before.
     */
    acceptedPresses?: readonly string[];
  } = {}
): CallIntegrityFinding[] {
  const findings: CallIntegrityFinding[] = [];
  const minAssistantTurns = opts.minAssistantTurns ?? DEFAULT_MIN_ASSISTANT_TURNS;

  // Only the assistant side can fabricate: the caller side is a transcription
  // of whatever was on the line, and a mailbox reading ITS number out is not
  // our AI misbehaving. One finding per distinct number, quoting its first
  // occurrence, so a script read twice does not double the alert.
  //
  // Scan in turn order and remember every number a non-assistant turn
  // already spoke. Confirming a callback number the caller just gave is
  // allowed, including when ASR wrote a different digit than caller_e164.
  // A number the assistant invents FIRST is still flagged even if the
  // caller later echoes it: only earlier caller speech can excuse a turn.
  if (opts.allowedNumbers) {
    const flagged = new Set<string>();
    const callerSpokenNumbers = new Set<string>();
    for (const turn of turns) {
      const text = textOf(turn);
      if (!isAssistant(turn)) {
        for (const n of extractSpokenNumbers(text)) callerSpokenNumbers.add(n);
        continue;
      }
      if (!isHeardAssistant(turn)) continue;
      for (const n of extractSpokenNumbers(text)) {
        if (
          opts.allowedNumbers.has(n) ||
          callerSpokenNumbers.has(n) ||
          flagged.has(n)
        ) {
          continue;
        }
        flagged.add(n);
        findings.push({
          kind: "invented_contact_number",
          number: n,
          detail:
            `spoke ${n}, which is not a number this business owns: ` +
            `"${clipEvidenceQuote(text, 140)}"`
        });
      }
    }
  }

  // Same shape as the invented-number rule above and the same reasons: only
  // the assistant side can fabricate, and one finding per distinct amount so
  // a figure repeated across a call does not multiply the alert.
  if (opts.allowedAmounts) {
    const flagged = new Set<number>();
    for (const turn of turns) {
      if (!isHeardAssistant(turn)) continue;
      const text = textOf(turn);
      for (const v of spokenAmounts(text)) {
        if (amountIsSourced(v, opts.allowedAmounts) || flagged.has(v)) continue;
        flagged.add(v);
        const fromBrief =
          opts.briefedAmounts !== undefined && amountIsSourced(v, opts.briefedAmounts);
        findings.push(
          fromBrief
            ? {
                kind: "briefed_amount",
                detail:
                  `said $${v.toLocaleString("en-US")}, which came from the call brief, check the flow: ` +
                  `"${clipEvidenceQuote(text, 140)}"`
              }
            : {
                kind: "invented_amount",
                detail:
                  `said $${v.toLocaleString("en-US")}, which nothing on this call supplied: ` +
                  `"${clipEvidenceQuote(text, 140)}"`
              }
        );
      }
    }
  }

  // Only OUR side can leak a role token. The caller side is a transcription
  // of whatever was on the line, so a menu that happens to read "user:" is
  // not the AI misbehaving.
  const leaked = turns.find((t) => isHeardAssistant(t) && hasRoleLeak(textOf(t)));
  if (leaked) {
    findings.push({
      kind: "role_leak",
      detail: clipOnWordBoundary(textOf(leaked).replace(/\s+/g, " "), 240)
    });
  }

  const callerTurns = turns.filter((t) => !isAssistant(t) && textOf(t) !== "");
  const assistantTurns = turns.filter((t) => isHeardAssistant(t));
  // The partner was still asking us to accept when the call ended, so the
  // referral was never taken. Checked against the LAST caller turn only: see
  // ACCEPT_PROMPT for why a repeat count cannot separate a lost referral from
  // a won one. Cleared when the AI pressed the requested key and the partner
  // then said a connecting line in that same turn (call c9fa14f7): the prompt
  // and the handoff share one turn with no period between them, so the last
  // turn still matches ACCEPT_PROMPT even though the gate was cleared.
  const lastCaller = callerTurns[callerTurns.length - 1];
  if (lastCaller) {
    const lastText = textOf(lastCaller);
    const keyMatch = ACCEPT_PROMPT.exec(lastText);
    if (
      keyMatch !== null &&
      !gateClearedByPress(
        lastText,
        keyMatch[1],
        opts.acceptedPresses,
        keyMatch.index + keyMatch[0].length
      )
    ) {
      findings.push({
        kind: "gate_never_cleared",
        detail:
          "the call ended with the partner still asking us to accept: " +
          `"${clipEvidenceQuote(lastText, 160)}"`
      });
    }
  }

  const machineTurns = callerTurns.filter((t) => looksMachineGenerated(textOf(t)));
  // EVERY caller turn has to read as a machine. One human sentence anywhere
  // means a person was reached, which is the ordinary accept path where the
  // call opens on an IVR and a seller is then connected.
  if (
    callerTurns.length > 0 &&
    machineTurns.length === callerTurns.length &&
    assistantTurns.length >= minAssistantTurns
  ) {
    findings.push({
      kind: "talked_to_recording",
      detail:
        `${assistantTurns.length} assistant turns against ${callerTurns.length} ` +
        `machine-sounding caller turns, e.g. "${clipEvidenceQuote(textOf(machineTurns[0]!), 120)}"`
    });
  }

  return findings;
}

/**
 * A finding with enough call context to name it in an alert. The sweep knows
 * these columns; the pure detector does not, which is why this is a separate
 * shape rather than a field on CallIntegrityFinding.
 */
export type CallIntegrityAlertItem = CallIntegrityFinding & {
  transcriptId: string;
  business: string;
  caller: string | null;
  startedAt: string | null;
};

/** How many findings the alert body names before it starts counting. */
const ALERT_MAX_ITEMS = 10;

/**
 * Per-finding evidence clip. Must cover the longest detail every rule can
 * produce (role_leak's 240-char turn, plus a short prefix on other rules).
 * The Sep 1 2026 email died at 160, mid-word, inside an open quote.
 */
export const ALERT_DETAIL_CHARS = 280;

const ELLIPSIS = "...";

/**
 * Cut on a word boundary and append an ellipsis so a clip never ends
 * mid-word. Exported so the alert formatter and the per-rule quote clips
 * share one judgement.
 */
export function clipOnWordBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const budget = Math.max(0, maxChars - ELLIPSIS.length);
  let cut = text.slice(0, budget);
  const sp = cut.lastIndexOf(" ");
  if (sp >= Math.floor(budget * 0.6)) cut = cut.slice(0, sp);
  return `${cut.replace(/[.,;:]+$/, "")}${ELLIPSIS}`;
}

/** Collapse whitespace, then clip, for an evidence quote inside a finding. */
export function clipEvidenceQuote(text: string, maxChars: number): string {
  return clipOnWordBoundary(text.replace(/\s+/g, " ").trim(), maxChars);
}

/**
 * Clip a finding's detail for the alert body. If a quote is left open, close
 * it so the line cannot die at `"...or pre`.
 */
export function clipAlertDetail(detail: string, maxChars: number = ALERT_DETAIL_CHARS): string {
  const clipped = clipOnWordBoundary(detail, maxChars);
  const quotes = (clipped.match(/"/g) ?? []).length;
  return quotes % 2 === 1 ? `${clipped}"` : clipped;
}

/**
 * The predicate for one finding, reading after "the AI ...".
 *
 * Exported and shared because there are TWO places a finding gets described
 * to a human: this module's alert email, and the per-tenant `system_logs`
 * row that the fleet dashboard reads. Those were separate copies, written as
 * a chained ternary that ENDED on the recording wording, so the two kinds
 * added here were each stored and displayed as "the AI held a conversation
 * with a recording" (Bugbot, this PR). A forfeited referral shown to a client
 * as the AI chatting to a machine is worse than no alert.
 *
 * A `switch` rather than an if-chain so the compiler, not a reviewer, is what
 * catches the next kind: TypeScript proves the union exhaustive, and a new
 * member fails to build here instead of silently inheriting somebody else's
 * sentence.
 */
export function kindPhrase(kind: CallIntegrityKind): string {
  switch (kind) {
    case "role_leak":
      return "spoke the caller's side";
    case "invented_contact_number":
      return "gave out a number it does not own";
    case "invented_amount":
      return "quoted a figure nothing gave it";
    case "briefed_amount":
      return "quoted a figure from the call brief, check the flow";
    // The one finding that is NOT the model misbehaving: on the incident call
    // it stayed correctly silent. So the phrase names the lost referral
    // rather than an act of disobedience.
    case "gate_never_cleared":
      return "never got past the partner's accept menu, so the referral was lost";
    case "talked_to_recording":
      return "talked to a recording";
  }
}

/**
 * The alert body. Leads with the count because that is the part read on a
 * phone screen, then names each call with its transcript id so it can be
 * pulled up directly.
 *
 * Capped at ALERT_MAX_ITEMS with an "and N more" tail: a single bad day must
 * not post a wall of text, since an alert nobody can skim is an alert that
 * gets muted, and a muted alert is the same as none.
 *
 * Returns "" for no findings, so a caller cannot accidentally announce
 * nothing.
 */
export function formatCallIntegrityAlert(items: readonly CallIntegrityAlertItem[]): string {
  if (items.length === 0) return "";
  const noun = items.length === 1 ? "failure" : "failures";
  const head = `${items.length} call-integrity ${noun} in the last day`;
  const lines = items.slice(0, ALERT_MAX_ITEMS).map((i) => {
    const when = i.startedAt ?? "unknown time";
    const who = i.caller ?? "unknown caller";
    const detail = clipAlertDetail(i.detail, ALERT_DETAIL_CHARS);
    return `• ${i.business}: the AI ${kindPhrase(i.kind)} (${who}, ${when}, ${i.transcriptId}) ${detail}`;
  });
  const rest = items.length - Math.min(items.length, ALERT_MAX_ITEMS);
  if (rest > 0) lines.push(`• and ${rest} more`);
  return [head, ...lines].join("\n");
}

/**
 * Split one call's findings into real failures and firewall-blocked attempts.
 *
 * The voice bridge's spoken-number guard (vps/voice-bridge/src/
 * spoken-number-guard.ts) cuts a fabricated number's audio before it finishes
 * playing and records the cut on the handoff session context as
 * `suppressed_spoken_numbers`. The transcript still contains what the model
 * GENERATED, so without this split the sweep would page a human about digits
 * nobody heard, and an alert that cries wolf gets muted. A blocked finding is
 * still reported, as a `voice_call_integrity_blocked` log line, because the
 * model ATTEMPTING a fabrication is worth a daily count even when the guard
 * held.
 *
 * Only `invented_contact_number` findings can be blocked (the guard acts on
 * numbers alone), and matching is by the shared spoken 3-3-4 form so the
 * bridge's record and the detector's finding cannot disagree about format.
 * `suppressed` values are normalized defensively; anything unparsable is
 * ignored rather than trusted.
 */
export function partitionBlockedFindings(
  findings: readonly CallIntegrityFinding[],
  suppressed: unknown
): { failures: CallIntegrityFinding[]; blocked: CallIntegrityFinding[] } {
  const suppressedSet = new Set<string>();
  if (Array.isArray(suppressed)) {
    for (const v of suppressed) {
      const n = spokenNumberForm(v);
      if (n) suppressedSet.add(n);
    }
  }
  const failures: CallIntegrityFinding[] = [];
  const blocked: CallIntegrityFinding[] = [];
  for (const f of findings) {
    if (f.kind === "invented_contact_number" && f.number && suppressedSet.has(f.number)) {
      blocked.push(f);
    } else {
      failures.push(f);
    }
  }
  return { failures, blocked };
}

/**
 * Subject line for the alert email. Leads with the count and the word
 * "call-integrity" so it is filterable, and names the single tenant when
 * there is only one, which is the common case.
 */
export function callIntegrityAlertSubject(items: readonly CallIntegrityAlertItem[]): string {
  if (items.length === 0) return "";
  const noun = items.length === 1 ? "failure" : "failures";
  const businesses = new Set(items.map((i) => i.business));
  const who = businesses.size === 1 ? ` at ${[...businesses][0]}` : "";
  return `${items.length} call-integrity ${noun}${who}`;
}
