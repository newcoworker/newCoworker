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
 *   - A reroute ("Amy is out today, let me connect you with Gabby", or
 *     "get someone from the team to connect") is untouched: the claim and
 *     the connecting target are different people.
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
 * valid when this session actually has that tool and no transfer has been
 * attempted yet. If one is already under way, keep the connecting line and
 * do not order a duplicate. If transfer is not enabled, use a neutral help
 * line that claims neither availability nor a transfer.
 */
export function falseOutSuppressedCue(opts: {
  transferEnabled: boolean;
  transferAlreadyDone: boolean;
}): string {
  if (!opts.transferEnabled) {
    return (
      "[Coordinator, speak aloud] Do not say that person is out or unavailable: you have no " +
      "availability or time-off record saying so. Say only that you can help the caller here, " +
      "then continue helping them."
    );
  }
  if (opts.transferAlreadyDone) {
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
const CLAIM_PREDICATE =
  `(out\\b(?!\\s+(?:there|front|back|side)\\b)|unavailable\\b|not available\\b|away\\b|` +
  `not in\\b|in\\b|here\\b|not here\\b|available\\b|off today\\b|on vacation\\b|on leave\\b)`;
const CLAIM_RE = new RegExp(
  `\\b(?:([Ss]he|[Hh]e|[Tt]he owner|${NAME})(?:'s|\\s+is|\\s+isn't|\\s+is not)|` +
    `([Tt]hey)(?:\\s+are|\\s+aren't|\\s+are not))\\s+${CLAIM_PREDICATE}`,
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
    const negated = /isn't|is not|aren't|are not/.test(whole);
    if (predicate === "in" || predicate === "here" || predicate === "available") {
      if (!negated) continue;
    } else if (!predicate.startsWith("not ") && negated) {
      continue;
    }
    const first = subject.split(/\s+/)[0]!.toLowerCase();
    if (NON_PERSON_SUBJECTS.has(first)) continue;
    // A conditional ("if Amy is out, ...") is not an assertion.
    const before = text.slice(Math.max(0, match.index - 12), match.index);
    if (/\b(?:if|whether)\s+$/i.test(before)) continue;
    const named = /^[A-Z]/.test(subject) && !/^(?:She|He|They|The owner)$/.test(subject);
    claims.push({ subject, named });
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
  `[Tt]he team|[Aa]nother\\s+\\w+|[Tt]he right person|${NAME})`;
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

function connectsIn(text: string): Connect[] {
  const connects: Connect[] = [];
  for (const re of CONNECT_RES) {
    for (const match of text.matchAll(re)) {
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

const NAME_RE = new RegExp(`\\b${NAME}\\b`, "g");
const NON_NAME_WORDS = new Set([
  ...NON_PERSON_SUBJECTS,
  "connecting",
  "connect",
  "transferring",
  "transfer",
  "putting",
  "get",
  "let",
  "one",
  "moment",
  "thanks",
  "thank",
  "sure",
  "absolutely",
  "happy",
  "right",
  "she",
  "he",
  "they",
  "her",
  "him",
  "them",
  "the"
]);

/**
 * Another person or the team was named in this turn, so a pronoun target
 * can be a real reroute to them ("Amy is out, Gabby can help, connecting
 * you with her"). Capitalized name-shaped words other than the claim
 * subject count, as do explicit team words. When in doubt this returns
 * true and the guard stays silent: a miss beats clearing live audio.
 */
function otherPersonOrTeamNamed(text: string, claimFirst: string): boolean {
  if (/\b(?:team|teammate|someone else|somebody else|another\s+(?:agent|person|teammate|member))\b/i.test(text)) {
    return true;
  }
  for (const match of text.matchAll(NAME_RE)) {
    const first = match[0].split(/\s+/)[0]!.toLowerCase();
    if (first === claimFirst || NON_NAME_WORDS.has(first)) continue;
    return true;
  }
  return false;
}

/**
 * The invented-out contradiction in one assistant turn, or null. See the
 * module header for what is preserved and why.
 */
export function detectFalseOutBeforeTransfer(
  text: string
): { subject: string } | null {
  const claims = claimsIn(text);
  if (claims.length === 0) return null;
  const connects = connectsIn(text);
  for (const claim of claims) {
    const claimFirst = claim.subject.split(/\s+/)[0]!.toLowerCase();
    for (const connect of connects) {
      if (connect.kind === "reroute") continue;
      if (connect.kind === "generic") return { subject: claim.subject };
      if (connect.kind === "pronoun") {
        // "Amy is out, connecting you with her" contradicts itself, but
        // only when nobody else was named: with another person or the
        // team in the turn, "her" can be a real reroute, so stay silent.
        if (otherPersonOrTeamNamed(text, claimFirst)) continue;
        return { subject: claim.subject };
      }
      // Named target: only the same person contradicts. A pronoun or
      // owner claim ahead of a named target reads as a reroute ("she is
      // out, get Gabby on the line") and is preserved.
      if (!claim.named) continue;
      const targetFirst = connect.target.split(/\s+/)[0]!.toLowerCase();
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

export function createTransferAvailabilityGuard(): TransferAvailabilityGuard {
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
      const hit = detectFalseOutBeforeTransfer(turnText);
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
