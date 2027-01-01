/**
 * Spoken-text guard for the invented "out" filler before a transfer.
 *
 * Dec 21 2026, Amy Laidlaw Real Estate: a caller asked for Amy, there was
 * no time-off record, and the AI said "Amy is out right now, but I'm happy
 * to help you or get someone from the team to connect. I'm connecting you
 * with Amy." The transfer then succeeded. The model invented an
 * out/unavailable filler and then contradicted it in the same breath by
 * connecting the caller to the very person it had just called out.
 *
 * The prompt rule (TRANSFER_AVAILABILITY_LINE in call-integrity-lines.ts)
 * names the failure; this module is the deterministic half, mirroring the
 * protocol-leak firewall: a pure detector the root test suite can pin,
 * with enforcement (clear queued audio, suppress the rest of the turn,
 * cue the connecting line) in gemini-telnyx-bridge.ts. The check runs on
 * the accumulated assistant turn before the audio loop, so a
 * contradiction split across transcription fragments still fires and
 * same-message audio never reaches the wire.
 *
 * The match is deliberately narrow. It fires only on the contradiction:
 * a person-unavailability claim AND a connecting line to that same person
 * in one turn. That shape needs no availability record to judge, because
 * connecting the caller to someone is itself the statement that they are
 * being reached. Everything else is preserved:
 *
 *   - A plain availability statement with no connecting line ("Amy is out
 *     today, she will call you back tomorrow") is untouched, so a real
 *     availability or time-off record can still be spoken.
 *   - A reroute ("Amy is out today, let me connect you with Gabby") is
 *     untouched: the claim and the connecting target are different
 *     people. A generic team offer alone ("get someone from the team to
 *     connect") is not a named reroute, so the Dec 21 shape ending in
 *     "connecting you with her" still fires; only an explicit connect
 *     to the team or another named person reroutes a pronoun or a
 *     generic "connecting you now".
 *   - Refusals, modals, offers and questions ("I can't connect you
 *     with Amy", "I'm not connecting you with Amy", "would you like me
 *     to connect you with her?") never fire: only an affirmative
 *     present or immediate connect counts, because clearing live audio
 *     on a real time-off statement is the expensive error and a miss
 *     only leaves the prompt rule in charge.
 *   - Non-person availability ("that time is unavailable") never matches:
 *     the claim subject must be a name, a pronoun, or the owner.
 *
 * A claim in one turn and a connecting line in the next is not caught
 * here (the audio has already played); the prompt rule owns that shape.
 */

export type FalseOutViolation = {
  /** The person the claim named, as spoken ("Amy", "she", "the owner"). */
  subject: string;
  /** The assistant turn so far, for the diagnostic trail. */
  turnText: string;
};

/**
 * Assistant-turn tail kept for matching, same budget as the protocol-leak
 * firewall: transcription streams in fragments, and 4000 chars is minutes
 * of speech, far wider than a claim plus its connecting line.
 */
export const TRANSFER_AVAILABILITY_TURN_TAIL_CHARS = 4000;

/**
 * What the model is told after a suppression. It must produce the line
 * the caller should have heard (connecting, with no out claim) and then
 * carry on with the transfer; the transfer gate refuses a duplicate
 * `transfer_to_owner` while the first ladder rings, so re-calling is safe.
 */
export const FALSE_OUT_SUPPRESSED_CUE =
  "[Coordinator, speak aloud] Do not say that person is out or unavailable: you have no " +
  "availability or time-off record saying so, and you are connecting the caller to them. " +
  "Say only that you are connecting the caller with them now, then call transfer_to_owner " +
  "if you have not already.";

/**
 * Correction cue for the session state. Ordering transfer_to_owner is only
 * valid when this session actually has that tool and no transfer is in
 * progress right now. The caller passes transferInProgress true while a
 * transfer is in flight OR one already succeeded on this call: a success
 * clears the in-flight flag when Telnyx accepts it and starts no
 * cooldown, so a late transcript during the handoff must only say the
 * caller is being connected, never order a second transfer. A past
 * attempt that failed does not count: the gate decides whether a retry
 * is permitted, so the cue orders the call again. If transfer is not
 * enabled, use a neutral help line that claims neither availability nor
 * a transfer.
 */
export function falseOutSuppressedCue(opts: {
  transferEnabled: boolean;
  transferInProgress: boolean;
}): string {
  if (!opts.transferEnabled) {
    return (
      "[Coordinator, speak aloud] Do not say that person is out or unavailable: you have no " +
      "availability or time-off record saying so. Say only that you can help the caller here, " +
      "then continue helping them."
    );
  }
  if (opts.transferInProgress) {
    return (
      "[Coordinator, speak aloud] Do not say that person is out or unavailable: you have no " +
      "availability or time-off record saying so. Say only that you are connecting the caller " +
      "with them now."
    );
  }
  return FALSE_OUT_SUPPRESSED_CUE;
}

// A claim subject: a capitalized name (one or two words), a pronoun, or
// the owner. Sentence-initial words like "That" are capitalized too, so a
// small stoplist below rejects the non-person subjects that can precede
// "is unavailable" ("That time is unavailable" has subject "time" only if
// it were capitalized, which it is not; "It is unavailable" is excluded
// because "it" is not a subject here).
const NAME = "[A-Z][a-z]+(?:\\s+[A-Z][a-z]+)?";
const TITLE = "(?:Dr|Mr|Mrs|Ms|Miss)\\.?";
const CLAIM_PREDICATE =
  `(out\\b(?!\\s+(?:there|front|back|side)\\b)|unavailable\\b|not available\\b|away\\b|` +
  `not in\\b|in\\b|here\\b|not here\\b|available\\b|off today\\b|on vacation\\b|on leave\\b)`;
const CLAIM_RE = new RegExp(
  `\\b(?:([Ss]he|[Hh]e|[Tt]he owner|(?:${TITLE}\\s+)?${NAME})(?:'s|\\s+is|\\s+isn't|\\s+is not)|` +
    `([Tt]hey)(?:'re|\\s+are|\\s+aren't|\\s+are not))\\s+${CLAIM_PREDICATE}`,
  "g"
);

// "is in" and "is here" are only claims in the negative ("isn't in",
// "is not here"), so a bare positive match on those predicates is dropped
// in the scan below. "is not available" is a claim; "isn't available"
// reaches the same predicate through the isn't branch.

const NON_PERSON_SUBJECTS = new Set([
  "that",
  "this",
  "it",
  "there",
  "one",
  "someone",
  "everyone",
  "anyone",
  "nobody",
  "today",
  "tomorrow",
  // Capitalized conditionals are captured as two-word names ("If Amy"),
  // so the conditional check below never sees them; reject here instead.
  "if",
  "whether"
]);

type Claim = { subject: string; named: boolean };

/** "Dr. Amy" and "Miss Amy" compare as Amy, never as the title. */
function stripTitle(name: string): string {
  return name.replace(/^(?:Dr|Mr|Mrs|Ms|Miss)\.?\s+/i, "");
}

function firstToken(name: string): string {
  return stripTitle(name.trim()).split(/\s+/)[0]!.toLowerCase();
}

function claimsIn(text: string): Claim[] {
  const claims: Claim[] = [];
  for (const match of text.matchAll(CLAIM_RE)) {
    const subject = (match[1] ?? match[2])!;
    const predicate = match[3]!;
    const whole = match[0];
    // Negation flips both ways. "is in" / "is here" / "is available" is
    // presence, a claim only negated ("isn't in", "is not available",
    // the latter captured as predicate "not available" or as a negated
    // "available" depending on which copula branch matched). The absence
    // predicates are claims only unnegated: "Amy is not out" and "she
    // isn't away" say the person is here.
    const negated = /(?:n't|\bnot\b)/.test(whole);
    if (predicate === "in" || predicate === "here" || predicate === "available") {
      if (!negated) continue;
    } else if (!predicate.startsWith("not ") && negated) {
      continue;
    }
    const bareSubject = stripTitle(subject);
    const first = bareSubject.split(/\s+/)[0]!.toLowerCase();
    if (NON_PERSON_SUBJECTS.has(first)) continue;
    // A conditional ("if Amy is out, ...") is not an assertion.
    const before = text.slice(Math.max(0, match.index - 12), match.index);
    if (/\b(?:if|whether)\s+$/i.test(before)) continue;
    const named =
      /^[A-Z]/.test(bareSubject) && !/^(?:She|He|They|The owner)$/.test(bareSubject);
    claims.push({ subject: bareSubject, named });
  }
  return claims;
}

type Connect = { kind: "named" | "pronoun" | "generic" | "reroute"; target: string };

// Target alternatives are ordered pronoun/reroute first, then the
// case-sensitive NAME. The connect patterns deliberately do NOT use the i
// flag: under i, NAME matched any one or two words, so "her" and "the
// owner" were captured as named targets and the contradiction was missed.
// Keywords carry explicit case variants instead, keeping names capitalized.
const TARGET =
  `([Tt]he owner|[Hh]er|[Hh]im|[Tt]hem|[Ss]omeone(?:\\s+else)?|[Ss]omebody|` +
  `[Tt]he team|[Aa]nother\\s+\\w+|[Tt]he right person|(?:${TITLE}\\s+)?${NAME})`;
const CONNECT_RES: RegExp[] = [
  new RegExp(`\\b[Cc]onnect(?:ing)? you now (?:with|to) ${TARGET}`, "g"),
  new RegExp(`\\b[Cc]onnect(?:ing)? you (?:with|to) ${TARGET}`, "g"),
  new RegExp(`\\b[Gg]et ${TARGET} on the line`, "g"),
  new RegExp(`\\b[Tt]ransfer(?:ring)? you to ${TARGET}`, "g"),
  new RegExp(`\\b[Pp]ut(?:ting)? you through to ${TARGET}`, "g"),
  // Generic only when no target follows: "connecting you now with Gabby"
  // is a named reroute handled above, never a generic same-person line.
  /\b[Cc]onnect(?:ing)? you now\b(?!\s+(?:with|to)\b)/g
];

/**
 * Only an affirmative present or immediate connect counts. A refusal,
 * modal, offer or question governing the connect verb ("I can't connect
 * you with Amy", "would you like me to connect you with her?", "I could
 * connect you with Amy") is a real availability statement, and clearing
 * its audio would mute the truth and cue a transfer to someone who may
 * really be out. The governing words sit in the same sentence, either as
 * an offer phrase anywhere before the verb or as the modal or negation
 * immediately before it; an earlier "I can help" clause does not govern
 * a later "connecting you with her".
 *
 * Progressive and indirect refusals govern the verb just as directly,
 * with auxiliaries between the negation and the verb: "I'm not
 * connecting you", "I am not going to connect you", "I'm unable to put
 * you through", "there's no way to transfer you", "I won't be able to
 * connect you", "rather than connecting you". The refusal pattern is
 * anchored to the words immediately before the verb, so a negation
 * belonging to the availability claim ("Amy is not available, I'm
 * connecting you with Amy") does not silence a real contradiction.
 * When the shape is unsure, stay silent: a miss only leaves the prompt
 * rule in charge.
 */
const OFFER_BEFORE_CONNECT =
  /\b(?:would you (?:like|want|prefer)|do you want|want me to|like me to|can i|could i|shall i|should i|may i|if you (?:like|want|would)|not possible to)\b/i;
const MODAL_OR_NEGATION_BEFORE_CONNECT =
  /\b(?:can't|cannot|can not|couldn't|won't|will not|wouldn't|don't|do not|unable|not able|never|can|could|may|might|would|should)(?:\s+(?:to|really|just|now))?\s*$/i;
/**
 * Refusal check as simple word steps, never a repeated regex group: the
 * earlier pattern ended in a repeated filler group whose alternatives
 * could split the same spaces several ways, so a long run of "be able
 * to" after a negation backtracked exponentially on live spoken text
 * (CodeQL inefficient regular expression). Walking the governing words
 * backwards is linear: consume filler phrases and words off the tail,
 * then the words left standing at the tail must be a refusal head.
 * "not only ..." is not a refusal: "only" is neither filler nor head,
 * so the walk stops on it and no head matches.
 */
const REFUSAL_FILLER_WORDS = new Set([
  "gonna",
  "to",
  "be",
  "really",
  "just",
  "now",
  "ever"
]);
const REFUSAL_HEADS = new Set([
  "not",
  "never",
  "without",
  "unable",
  "impossible",
  "refuse",
  "refusing",
  "decline",
  "declining",
  "no way",
  "rather than",
  "instead of",
  "not able",
  "will not",
  "would not",
  "no longer",
  "no longer able"
]);

function refusalBeforeConnect(governing: string): boolean {
  const words = governing
    .toLowerCase()
    .split(/[^a-z']+/)
    .filter((word) => word.length > 0);
  let end = words.length;
  for (;;) {
    if (words.slice(end - 3, end).join(" ") === "be able to") {
      end -= 3;
    } else if (["able to", "going to"].includes(words.slice(end - 2, end).join(" "))) {
      end -= 2;
    } else if (end > 0 && REFUSAL_FILLER_WORDS.has(words[end - 1]!)) {
      end -= 1;
    } else {
      break;
    }
  }
  const lastWord = words[end - 1] ?? "";
  return (
    lastWord.endsWith("n't") ||
    REFUSAL_HEADS.has(lastWord) ||
    REFUSAL_HEADS.has(words.slice(end - 2, end).join(" ")) ||
    REFUSAL_HEADS.has(words.slice(end - 3, end).join(" "))
  );
}

function isAffirmativeConnect(text: string, match: RegExpMatchArray): boolean {
  const before = text.slice(0, match.index!);
  const sentenceStart = Math.max(
    before.lastIndexOf("."),
    before.lastIndexOf("!"),
    before.lastIndexOf("?"),
    before.lastIndexOf(";")
  );
  const governing = before.slice(sentenceStart + 1);
  if (OFFER_BEFORE_CONNECT.test(governing)) return false;
  if (MODAL_OR_NEGATION_BEFORE_CONNECT.test(governing)) return false;
  if (refusalBeforeConnect(governing)) return false;
  const after = text.slice(match.index! + match[0].length);
  // "Connecting you with Amy is not possible" and a bare question form
  // ("connecting you with her?") are not commitments either.
  if (/^\s*(?:\?|(?:isn't|is not|won't be|wouldn't be)\s+possible\b)/i.test(after)) {
    return false;
  }
  return true;
}

function connectsIn(text: string): Connect[] {
  const connects: Connect[] = [];
  for (const re of CONNECT_RES) {
    for (const match of text.matchAll(re)) {
      if (!isAffirmativeConnect(text, match)) continue;
      // Connecting to a voicemail box is not connecting to the person:
      // "Amy is out, connecting you with her voicemail" is consistent.
      const after = text.slice(match.index + match[0].length, match.index + match[0].length + 16);
      if (/^(?:'s)?\s+(?:voicemail|mailbox)\b/i.test(after)) continue;
      const target = match[1];
      if (target === undefined) {
        connects.push({ kind: "generic", target: "" });
        continue;
      }
      const lower = target.toLowerCase();
      if (
        lower.startsWith("someone") ||
        lower === "somebody" ||
        lower === "the team" ||
        lower.startsWith("another") ||
        lower === "the right person"
      ) {
        connects.push({ kind: "reroute", target });
      } else if (lower === "her" || lower === "him" || lower === "them" || lower === "the owner") {
        connects.push({ kind: "pronoun", target });
      } else {
        connects.push({ kind: "named", target });
      }
    }
  }
  return connects;
}

// A capitalized name presented as the helper is a reroute even when the
// bridge does not know that name: "Gabby can help" names who the pronoun
// or generic connect means. Any other capitalized word (a weekday, the
// business name, a greeted caller) proves nothing and no longer counts.
const HELPER_PRESENTATION_RE = new RegExp(
  `\\b(${NAME})\\s+(?:can help|can connect|will help|is available|is here)\\b`,
  "g"
);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Another person was named as the reroute in this turn, so a pronoun or
 * generic connect can mean them ("Amy is out, Gabby can help, connecting
 * you with her"). Evidence, in order: an explicit connect to someone
 * else or a different named person; a person the bridge actually knows
 * (owner, roster, transfer targets, caller) presented as helping; or a
 * capitalized name presented as the helper. A generic team offer is not
 * evidence: the Dec 21 filler offered someone from the team and still
 * connected the caller to Amy, so "her" after a team offer still means
 * the only named person. When in doubt this returns true and the guard
 * stays silent: a miss beats clearing live audio.
 */
function otherPersonNamed(
  text: string,
  claimFirst: string,
  knownNames: readonly string[],
  connects: Connect[]
): boolean {
  for (const connect of connects) {
    if (connect.kind === "reroute") return true;
    if (connect.kind === "named" && firstToken(connect.target) !== claimFirst) {
      return true;
    }
  }
  for (const known of knownNames) {
    const bare = stripTitle(known.trim());
    if (bare.length === 0) continue;
    if (firstToken(bare) === claimFirst) continue;
    for (const form of [bare, bare.split(/\s+/)[0]!]) {
      const presented = new RegExp(
        `\\b${escapeRegExp(form)}\\s+(?:can|will|is|said)\\b`,
        "i"
      );
      if (presented.test(text)) return true;
    }
  }
  for (const match of text.matchAll(HELPER_PRESENTATION_RE)) {
    const first = firstToken(match[1]!);
    if (first === claimFirst || NON_PERSON_SUBJECTS.has(first)) continue;
    return true;
  }
  return false;
}

/**
 * The invented-out contradiction in one assistant turn, or null. See the
 * module header for what is preserved and why.
 */
export function detectFalseOutBeforeTransfer(
  text: string,
  opts?: { knownNames?: readonly string[] }
): { subject: string } | null {
  const claims = claimsIn(text);
  if (claims.length === 0) return null;
  const connects = connectsIn(text);
  for (const claim of claims) {
    const claimFirst = firstToken(claim.subject);
    for (const connect of connects) {
      if (connect.kind === "reroute") continue;
      if (connect.kind === "generic" || connect.kind === "pronoun") {
        // "Amy is out, connecting you with her" and the generic
        // "connecting you now" contradict themselves, but only when no
        // other person was named as the reroute: with Gabby presented
        // as helping, "her" and the generic line can mean Gabby, so
        // stay silent. A generic team offer alone does not reroute.
        if (otherPersonNamed(text, claimFirst, opts?.knownNames ?? [], connects)) {
          continue;
        }
        return { subject: claim.subject };
      }
      // Named target: only the same person contradicts. A pronoun or
      // owner claim ahead of a named target reads as a reroute ("she is
      // out, get Gabby on the line") and is preserved.
      if (!claim.named) continue;
      const targetFirst = firstToken(connect.target);
      if (targetFirst === claimFirst) return { subject: claim.subject };
    }
  }
  return null;
}

export type TransferAvailabilityGuard = {
  /**
   * Feed one assistant transcription fragment. Violation once per turn.
   * While translator mode is active the guard is skipped entirely: the
   * model is relaying other people's words, and relayed text must not
   * seed a later contradiction in the same turn either.
   */
  noteAssistantText: (
    chunk: string,
    opts?: { translatorActive?: boolean }
  ) => FalseOutViolation | null;
  /** Reset the turn buffer and the once-per-turn latch. */
  endAssistantTurn: () => void;
};

export function createTransferAvailabilityGuard(guardOpts?: {
  knownNames?: readonly string[];
}): TransferAvailabilityGuard {
  let turnText = "";
  let firedThisTurn = false;
  return {
    noteAssistantText(chunk: string, opts?: { translatorActive?: boolean }): FalseOutViolation | null {
      if (opts?.translatorActive) {
        turnText = "";
        return null;
      }
      turnText = (turnText + chunk).slice(-TRANSFER_AVAILABILITY_TURN_TAIL_CHARS);
      if (firedThisTurn) return null;
      const hit = detectFalseOutBeforeTransfer(turnText, {
        knownNames: guardOpts?.knownNames ?? []
      });
      if (!hit) return null;
      firedThisTurn = true;
      return { subject: hit.subject, turnText };
    },
    endAssistantTurn(): void {
      turnText = "";
      firedThisTurn = false;
    }
  };
}
