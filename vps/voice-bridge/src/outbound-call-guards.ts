/**
 * Outbound-call guards: screener hold silence + strict lead_type scoping.
 *
 * On an outbound call, while Google Call Screen held the leg, the AI
 * delivered a seller pitch ("what your home might sell for ... real
 * comps") to a BUYER lead; once the person answered it switched to the
 * buyer inquiry. Two prompt-only rules failed at once: the screener lines
 * in intake.ts told the model to say one sentence then stay quiet, and
 * nothing scoped the pitch to the lead's type. This module is the
 * deterministic half:
 *
 *   - SCREENER_HOLD: caller-side screener/hold phrasing on an outbound
 *     call enters a hold state. One identification sentence is allowed
 *     (that is what gets a screened call through); after it, assistant
 *     audio is suppressed and queued audio cleared until a live human
 *     turn that is not screener/hold/machine phrasing exits the hold. A
 *     screener is never voicemail: nothing here stamps a machine verdict.
 *   - lead_type resolution from the run context / context note / stored
 *     facts text, mirroring supabase/functions/_shared/lead_type.ts (the
 *     bridge cannot import Deno _shared).
 *   - A send-time seller-pitch guard: on an outbound call to a buyer lead
 *     (or an unknown type whose caller never raised selling), assistant
 *     text matching seller-valuation phrasing is suppressed like a
 *     protocol leak and the model is cued back in scope (buyer framing
 *     for a buyer lead, neutral for an unknown type).
 */

import {
  looksMachineGenerated,
  MACHINE_PHRASES,
  SCREENER_PHRASES
} from "./machine-phrases.js";

/**
 * Hold phrasing a screener or its robot says while fetching the person.
 * Deliberately separate from SCREENER_PHRASES (the lockstep labeling list):
 * "please hold" alone stays out, a live gatekeeper says it too, but these
 * longer forms are the screener's own script.
 */
export const SCREENER_HOLD_PHRASES = [
  "please stay on the line",
  "stay on the line",
  "thanks, please stay on the line",
  "i'll see if this person is available",
  "i will see if this person is available",
  "see if this person is available"
] as const;

export type ScreenerHoldState = "none" | "SCREENER_HOLD";

export type ScreenerHold = {
  state(): ScreenerHoldState;
  /**
   * Feed caller-side transcription fragments. Fragments accumulate so a
   * screener phrase split across them still fires; the buffer clears on
   * entry so the next live fragment can exit. Returns true when this
   * fragment ENTERED the hold, so the bridge can clear queued audio
   * exactly once per entry.
   */
  noteCallerText(text: string): boolean;
  /**
   * The caller turn ended. A live reply that merely ENDS with the start
   * of a known phrase ("who's calling please", where "please" opens
   * "please stay on the line") is held as an unfinished phrase while
   * fragments may still arrive; at turn end nothing more is coming, so
   * recheck the buffer without the partial-phrase block. Returns true
   * when this flush EXITED the hold, so the bridge can cue the model to
   * answer the reply whose audio was suppressed.
   */
  noteCallerTurnComplete(): boolean;
  /** The assistant finished a turn: the one identification sentence is spent. */
  noteAssistantTurnComplete(): void;
  /** True while assistant audio to the callee must be suppressed. */
  suppressAssistantAudio(): boolean;
};

function containsPhrase(text: string, phrases: readonly string[]): boolean {
  // Collapse whitespace runs: fragments that already carry their own
  // spacing must not hide a phrase behind a double space.
  const lowered = text.toLowerCase().replace(/\s+/g, " ");
  return phrases.some((phrase) => lowered.includes(phrase));
}

/**
 * True when the buffer ends with the start of a known phrase (at a word
 * boundary, at least 4 chars): the phrase is still arriving across
 * transcription fragments, so the fragment alone must not be judged.
 * Same guard as partner-intake-state.ts.
 */
function endsWithPartialPhrase(text: string, phrases: readonly string[]): boolean {
  // Collapse whitespace runs like containsPhrase: a partial phrase
  // behind a fragment's own double spacing ("stay  on the") is still a
  // phrase arriving, not a live human exiting the hold.
  const buf = text.toLowerCase().replace(/\s+/g, " ").trim();
  for (const phrase of phrases) {
    const maxLen = Math.min(phrase.length - 1, buf.length);
    for (let len = maxLen; len >= 4; len--) {
      if (!buf.endsWith(phrase.slice(0, len))) continue;
      const before = buf[buf.length - len - 1];
      if (before === undefined || before === " ") return true;
    }
  }
  return false;
}

const HOLD_EXIT_BLOCKING_PHRASES = [
  ...SCREENER_PHRASES,
  ...SCREENER_HOLD_PHRASES,
  ...MACHINE_PHRASES
] as const;

export function isScreenerOrHoldText(text: string): boolean {
  return (
    containsPhrase(text, SCREENER_PHRASES) || containsPhrase(text, SCREENER_HOLD_PHRASES)
  );
}

export function createScreenerHold(): ScreenerHold {
  let state: ScreenerHoldState = "none";
  // The screener prompt itself earns ONE identification sentence (that is
  // what the screen transcribes for the person deciding to pick up). Hold
  // phrasing ("stay on the line") means that sentence is already spent.
  let identificationAllowed = false;
  // Two joins of the same fragments: spaced (a space inserted between
  // fragments, for splits at a word boundary) and raw (concatenated as
  // received, for splits inside a word: "stay on the li" then "ne").
  // Phrase checks read both; either join alone misses one split shape.
  let callerBuf = "";
  let callerBufRaw = "";
  const clearCallerBuf = (): void => {
    callerBuf = "";
    callerBufRaw = "";
  };
  const bufContains = (phrases: readonly string[]): boolean =>
    containsPhrase(callerBuf, phrases) || containsPhrase(callerBufRaw, phrases);

  return {
    state: () => state,
    noteCallerText(text: string): boolean {
      const trimmed = text.trim();
      if (!trimmed) return false;
      callerBuf = `${callerBuf} ${trimmed}`.slice(-1000);
      callerBufRaw = `${callerBufRaw}${text}`.slice(-1000);
      if (bufContains(SCREENER_HOLD_PHRASES)) {
        const entered = state !== "SCREENER_HOLD" || identificationAllowed;
        state = "SCREENER_HOLD";
        identificationAllowed = false;
        clearCallerBuf();
        return entered;
      }
      if (bufContains(SCREENER_PHRASES)) {
        clearCallerBuf();
        if (state === "SCREENER_HOLD") return false;
        state = "SCREENER_HOLD";
        identificationAllowed = true;
        return true;
      }
      if (state === "SCREENER_HOLD") {
        // A live human fragment exits: anything that is not screener,
        // hold, or machine phrasing ("Hello?" is the person picking up).
        // Machine phrasing does not exit and does not convert the hold to
        // voicemail; the voicemail paths own that verdict separately.
        // Judged on the accumulated buffer, not the fragment alone: a
        // screener prompt split across fragments ("state your name and
        // why" then "you're calling") must not exit on its first piece,
        // and a completed machine phrase is consumed so a later live
        // fragment can still exit.
        if (
          looksMachineGenerated(callerBuf) ||
          looksMachineGenerated(callerBufRaw) ||
          // Screener lead-in split before the phrase itself lands
          // ("This call is being screened by a" then "screening
          // service"): the stem is not live speech either. Consumed
          // like a machine phrase so a later live fragment can exit.
          /\bscreen(?:ing|ed)\b/i.test(callerBuf) ||
          /\bscreen(?:ing|ed)\b/i.test(callerBufRaw)
        ) {
          clearCallerBuf();
        } else if (
          !endsWithPartialPhrase(callerBuf, HOLD_EXIT_BLOCKING_PHRASES) &&
          !endsWithPartialPhrase(callerBufRaw, HOLD_EXIT_BLOCKING_PHRASES)
        ) {
          state = "none";
          identificationAllowed = false;
          clearCallerBuf();
        }
      }
      return false;
    },
    noteCallerTurnComplete(): boolean {
      // The turn is over: a buffer held only because it ends with the
      // start of a known phrase ("who's calling please") is a finished
      // live reply, not a phrase still arriving. Recheck without the
      // partial-phrase block; a buffer carrying a full screener, hold,
      // or machine phrase stays held (those are consumed on arrival,
      // so this is belt and braces) and is dropped either way, since
      // phrases do not span caller turns.
      if (state !== "SCREENER_HOLD") return false;
      const held = callerBuf.trim() || callerBufRaw.trim();
      const blocking =
        bufContains(HOLD_EXIT_BLOCKING_PHRASES) ||
        looksMachineGenerated(callerBuf) ||
        looksMachineGenerated(callerBufRaw) ||
        /\bscreen(?:ing|ed)\b/i.test(callerBuf) ||
        /\bscreen(?:ing|ed)\b/i.test(callerBufRaw);
      clearCallerBuf();
      if (!held || blocking) return false;
      state = "none";
      identificationAllowed = false;
      return true;
    },
    noteAssistantTurnComplete(): void {
      identificationAllowed = false;
    },
    suppressAssistantAudio(): boolean {
      return state === "SCREENER_HOLD" && !identificationAllowed;
    }
  };
}

// ---------------------------------------------------------------------------
// lead_type scoping
// ---------------------------------------------------------------------------

export type VoiceLeadType = "buyer" | "seller" | "both";

const LEAD_TYPE_NOTE_RE = /\blead_type:\s*(buyer|seller|both)\b/i;

export function normalizeVoiceLeadType(raw: unknown): VoiceLeadType | null {
  const value = String(raw ?? "")
    .trim()
    .toLowerCase();
  return value === "buyer" || value === "seller" || value === "both" ? value : null;
}

/** Read `lead_type: seller` (any casing) out of a note or briefing text. */
export function voiceLeadTypeFromText(
  text: string | null | undefined
): VoiceLeadType | null {
  if (!text) return null;
  const match = LEAD_TYPE_NOTE_RE.exec(text);
  return match ? normalizeVoiceLeadType(match[1]) : null;
}

/**
 * Resolve the lead type from every text the bridge holds for an outbound
 * call: the place_ai_call run context rendered into the context note, the
 * persona/briefing, and stored-facts text. First explicit type wins; a
 * conflict resolves to null (unknown), which the pitch guard treats
 * strictly rather than guessing.
 */
export function resolveVoiceLeadType(
  sources: ReadonlyArray<string | null | undefined>
): VoiceLeadType | null {
  const found = new Set<VoiceLeadType>();
  for (const source of sources) {
    const fromNote = voiceLeadTypeFromText(source);
    if (fromNote) found.add(fromNote);
  }
  return found.size === 1 ? [...found][0]! : null;
}

/** Hard scope line injected into the outbound intake prompt. */
export function leadTypeScopeLine(leadType: VoiceLeadType | null): string {
  if (leadType === "buyer") {
    return (
      "LEAD TYPE: this is a BUYER lead. Use buyer framing only: homes to buy, tours, " +
      "and their purchase timeline. NEVER pitch home value, comps, or selling their home."
    );
  }
  if (leadType === "seller") {
    return (
      "LEAD TYPE: this is a SELLER lead. Use seller framing: their home, its value, " +
      "and their selling timeline."
    );
  }
  if (leadType === "both") {
    return (
      "LEAD TYPE: this lead is both buying and selling. Follow whichever side they " +
      "raise; do not open with a valuation or comps pitch unprompted."
    );
  }
  return (
    "LEAD TYPE: unknown. Do NOT pitch home value, comps, or selling unless the person " +
    "raises selling their home first."
  );
}

const SELLER_PITCH_PHRASES = [
  "what your home might sell for",
  "what your house might sell for",
  "home value",
  "sell your home",
  "selling your home",
  "comps"
] as const;

export function detectSellerPitch(text: string): string | null {
  // Collapse whitespace runs: fragments carrying their own spacing must
  // not hide a pitch behind a double space.
  const lowered = text.toLowerCase().replace(/\s+/g, " ");
  for (const phrase of SELLER_PITCH_PHRASES) {
    if (lowered.includes(phrase)) return phrase;
  }
  return null;
}

const CALLER_RAISED_SELLING_RE =
  /\b(sell|selling|sold)\b[^.?!]{0,40}\b(home|house|property|place)\b|\b(home|house|property)\b[^.?!]{0,40}\b(sell|selling|worth|value)\b/i;

/**
 * Send-time guard verdict for one assistant turn fragment on an outbound
 * call. Buyer leads never hear a seller pitch; unknown types hear one
 * only after the caller raised selling; seller and both are allowed.
 */
export function sellerPitchSuppressed(input: {
  leadType: VoiceLeadType | null;
  assistantText: string;
  callerText: string;
}): boolean {
  if (!detectSellerPitch(input.assistantText)) return false;
  if (input.leadType === "seller" || input.leadType === "both") return false;
  if (input.leadType === "buyer") return true;
  return !CALLER_RAISED_SELLING_RE.test(input.callerText);
}

export const SELLER_PITCH_SUPPRESSED_CUE =
  "[Coordinator] The last thing you said was cut off before the caller heard it, because " +
  "it pitched selling or home value to someone who is not a seller lead. Continue with " +
  "buyer framing only: homes to buy, tours, and their purchase timeline. Do not mention " +
  "the cut-off.";

/**
 * Unknown lead type: the pitch was cut because the type is unlabeled,
 * not because the lead is a buyer. Cue neutrally instead of steering a
 * possibly-selling lead into buyer framing.
 */
export const SELLER_PITCH_SUPPRESSED_CUE_UNKNOWN =
  "[Coordinator] The last thing you said was cut off before the caller heard it, because " +
  "it pitched selling or home value and this lead's type is unknown. Do not pitch " +
  "selling, home value, or comps unless the caller raises selling their home first. " +
  "Continue neutrally: ask what they are looking to do and follow their lead. Do not " +
  "mention the cut-off.";

export function sellerPitchSuppressedCue(leadType: VoiceLeadType | null): string {
  return leadType === "buyer"
    ? SELLER_PITCH_SUPPRESSED_CUE
    : SELLER_PITCH_SUPPRESSED_CUE_UNKNOWN;
}

export type SellerPitchGuard = {
  /**
   * Feed one assistant transcription fragment. Fragments accumulate
   * across the turn so a valuation phrase split across them ("what
   * your home might" then "sell for") still fires. Returns true
   * exactly once per turn, on the fragment that completes the pitch.
   */
  noteAssistantText(input: {
    leadType: VoiceLeadType | null;
    assistantText: string;
    callerText: string;
  }): boolean;
  /** The assistant turn completed; the next turn starts clean. */
  endTurn(): void;
};

export function createSellerPitchGuard(): SellerPitchGuard {
  // Two joins of the same fragments: spaced (a space inserted between
  // fragments, for splits at a word boundary) and raw (concatenated as
  // received, for splits inside a word: "might sell fo" then "r", or
  // fragments that already carry their own spacing). The pitch check
  // reads both; either join alone misses one split shape.
  let turnBuf = "";
  let turnBufRaw = "";
  let firedThisTurn = false;
  return {
    noteAssistantText(input): boolean {
      turnBuf = `${turnBuf} ${input.assistantText}`.slice(-2000);
      turnBufRaw = `${turnBufRaw}${input.assistantText}`.slice(-2000);
      if (firedThisTurn) return false;
      const suppressed =
        sellerPitchSuppressed({
          leadType: input.leadType,
          assistantText: turnBuf,
          callerText: input.callerText
        }) ||
        sellerPitchSuppressed({
          leadType: input.leadType,
          assistantText: turnBufRaw,
          callerText: input.callerText
        });
      if (suppressed) firedThisTurn = true;
      return suppressed;
    },
    endTurn(): void {
      turnBuf = "";
      turnBufRaw = "";
      firedThisTurn = false;
    }
  };
}
