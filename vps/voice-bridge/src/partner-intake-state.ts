/**
 * Explicit state machine for IVR-gated partner intake legs (HomeLight).
 *
 * Two failures shaped this: after "At the tone, please record your
 * message..." the AI stayed silent for over 4 minutes until the recording
 * limit, and on another leg it talked over the partner's "Press 1 to
 * agree..." prompt, then tried to warm-transfer the seller's voicemail
 * greeting to the agent. Prompt lines described the sequence; nothing
 * enforced it. This pure module owns the sequence and the bridge enforces
 * its verdicts:
 *
 *   PARTNER_MENU    silent until the accept digit is pressed and the
 *                   partner says it is connecting. Never speak over
 *                   "Press 1 to agree". "Say hi at the beep" keeps the
 *                   silence until the beep, then greet.
 *   CONNECTING      hold music / ringback is not a mailbox.
 *   SELLER_LIVE     greet and continue intake; transfer stays allowed.
 *   SELLER_VOICEMAIL caller-side machine phrases after connect. Never
 *                   attempt a transfer, never stay silent indefinitely:
 *                   leave the short configured callback message after
 *                   the beep, or hang up cleanly when no script allows
 *                   one. Hard ceiling: no beep within the bounded window
 *                   after the greeting ends means message or hang-up,
 *                   never past it. Outcome records as voicemail, never
 *                   as a live transfer.
 */

export type PartnerIntakeState =
  | "PARTNER_MENU"
  | "CONNECTING"
  | "SELLER_LIVE"
  | "SELLER_VOICEMAIL";

export type PartnerIntakeAction =
  | "none"
  | "greet"
  | "leave_message_or_hangup";

/** Bounded wait for the mailbox beep after the greeting ends. */
export const PARTNER_VOICEMAIL_CEILING_MS = 15_000;

const CONNECTING_PHRASES = [
  "connecting you",
  "connecting now",
  "please hold while",
  "one moment while we connect"
] as const;

const SAY_HI_AT_BEEP_PHRASES = ["say hi at the beep", "say hello at the beep"] as const;

/**
 * Mailbox-only phrasing: a recording says these, a live seller does not.
 * Counts in CONNECTING and SELLER_LIVE (a leg can answer live, then
 * forward into a mailbox greeting).
 */
const VOICEMAIL_STRONG_PHRASES = [
  "at the tone",
  "after the tone",
  "after the beep",
  "record your message",
  "please record",
  "leave your message after the beep",
  "forwarded to voicemail",
  "your call has been forwarded",
  "has been forwarded to",
  "automated voicemail",
  "voicemail system",
  "voice messaging system",
  "finished recording",
  "voicemail box"
] as const;

/**
 * Broad unavailability phrasing a live person also says ("I'm not
 * available right now, call me tomorrow", "leave your message with my
 * assistant", "the mailbox is checked daily", "we are not accepting
 * calls after six"). Counts only in CONNECTING, before anyone live has
 * spoken, where it is the carrier recording; it never flips a
 * SELLER_LIVE leg into voicemail.
 */
const VOICEMAIL_WEAK_PHRASES = [
  "leave a message",
  "leave your message",
  "the mailbox",
  "mailbox for",
  "mailbox is full",
  "not accepting calls",
  "is not available",
  "not available right now",
  "is unavailable"
] as const;

/**
 * Partner menu / IVR mechanics. Lingering menu transcription after the
 * accept press is not the seller answering: it must not enter
 * SELLER_LIVE or enable a transfer. Only keypad mechanics and partner
 * terms belong here: "to agree" / "to accept" / "to decline" are
 * ordinary seller speech ("I'm calling to agree to the terms") and a
 * menu prompt carrying them also carries a press phrase, so they must
 * not discard a live seller's first words.
 */
const MENU_PHRASES = [
  "press 1",
  "press one",
  "press 2",
  "press two",
  "press 0",
  "press zero",
  "press pound",
  "press star",
  "referral fee",
  "do not hang up"
] as const;

function containsPhrase(text: string, phrases: readonly string[]): boolean {
  // Collapse whitespace runs: fragments that already carry their own
  // spacing must not hide a phrase behind a double space.
  const lowered = text.toLowerCase().replace(/\s+/g, " ");
  return phrases.some((phrase) => lowered.includes(phrase));
}

/**
 * True when the buffer ends with the start of a known phrase (at a word
 * boundary, at least 4 chars): the phrase is still arriving across
 * transcription fragments ("press" then "1 to agree"), so the caller
 * must not be judged live on the fragment alone.
 */
function endsWithPartialPhrase(text: string, phrases: readonly string[]): boolean {
  const buf = text.toLowerCase().trim();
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

const ALL_KNOWN_PHRASES = [
  ...CONNECTING_PHRASES,
  ...SAY_HI_AT_BEEP_PHRASES,
  ...VOICEMAIL_STRONG_PHRASES,
  ...VOICEMAIL_WEAK_PHRASES,
  ...MENU_PHRASES
] as const;

export type PartnerIntakeMachine = {
  state(): PartnerIntakeState;
  /** Assistant audio must be suppressed in this state right now. */
  suppressAssistantAudio(): boolean;
  /** A transfer / reach ladder may be attempted in this state. */
  transferAllowed(): boolean;
  /** The accept digit press landed (Telnyx accepted it). */
  noteAcceptPressed(): void;
  /**
   * Feed caller-side transcription fragments (accumulated internally so a
   * phrase split across fragments still fires). Returns the action the
   * bridge must take, if any.
   */
  noteCallerText(text: string, nowMs: number): PartnerIntakeAction;
  /**
   * The caller turn ended. A live seller utterance in CONNECTING that
   * merely ENDS with the start of a known phrase ("Hello, who's calling
   * please", where "please" opens "please hold while") is held as an
   * unfinished phrase while fragments may still arrive; at turn end
   * nothing more is coming, so recheck the buffer without the
   * partial-phrase block and greet the seller who already answered.
   */
  noteCallerTurnComplete(nowMs: number): PartnerIntakeAction;
  /** The uplink beep detector fired. */
  noteBeep(nowMs: number): PartnerIntakeAction;
  /** Periodic check for the voicemail ceiling. */
  tick(nowMs: number): PartnerIntakeAction;
  /** The message-or-hangup action has been taken; do not repeat it. */
  noteVoicemailActionTaken(): void;
};

export function createPartnerIntakeMachine(): PartnerIntakeMachine {
  let state: PartnerIntakeState = "PARTNER_MENU";
  // Two joins of the same fragments: spaced (a space inserted between
  // fragments, for splits at a word boundary) and raw (concatenated as
  // received, for splits inside a word: "at th" then "e tone", or
  // fragments that already carry their own spacing). Phrase checks
  // read both; either join alone misses one split shape, and a mailbox
  // phrase missed that way reads as the seller answering live.
  let callerBuf = "";
  let callerBufRaw = "";
  const clearCallerBuf = (): void => {
    callerBuf = "";
    callerBufRaw = "";
  };
  const bufContains = (phrases: readonly string[]): boolean =>
    containsPhrase(callerBuf, phrases) || containsPhrase(callerBufRaw, phrases);
  // "Say hi at the beep": silence until the beep even though the partner
  // is connecting us, then greet the seller who is about to speak.
  let awaitingBeepGreeting = false;
  // The greet action cues the opening line; it fires once per leg. A
  // later say-hi-at-the-beep wait after the seller already answered
  // live (and heard the opener) must not cue the opener again.
  let greetReturned = false;
  const returnGreet = (): PartnerIntakeAction => {
    if (greetReturned) return "none";
    greetReturned = true;
    return "greet";
  };
  let voicemailEnteredAtMs: number | null = null;
  let voicemailActionTaken = false;

  const enterVoicemail = (nowMs: number): PartnerIntakeAction => {
    if (state !== "SELLER_VOICEMAIL") {
      state = "SELLER_VOICEMAIL";
      voicemailEnteredAtMs = nowMs;
      awaitingBeepGreeting = false;
    }
    return "none";
  };

  return {
    state: () => state,
    suppressAssistantAudio(): boolean {
      if (state === "PARTNER_MENU") return true;
      if (awaitingBeepGreeting) return true;
      // In voicemail, silence until the beep/ceiling action hands the
      // model the script; after the action the script read is allowed.
      if (state === "SELLER_VOICEMAIL" && !voicemailActionTaken) return true;
      return false;
    },
    transferAllowed(): boolean {
      // The say-hi-at-the-beep wait means the seller has not joined yet,
      // even if an earlier fragment already flipped the leg live.
      return state === "SELLER_LIVE" && !awaitingBeepGreeting;
    },
    noteAcceptPressed(): void {
      if (state === "PARTNER_MENU") state = "CONNECTING";
    },
    noteCallerText(text: string, nowMs: number): PartnerIntakeAction {
      const trimmed = text.trim();
      if (!trimmed) return "none";
      callerBuf = `${callerBuf} ${trimmed}`.slice(-1500);
      callerBufRaw = `${callerBufRaw}${text}`.slice(-1500);

      if (state === "PARTNER_MENU") {
        // The menu itself: "press 1 to agree", terms, fee disclosure.
        // Nothing here is a mailbox and nothing earns speech. Only the
        // connecting announcement (which can race the press) moves on.
        if (bufContains(SAY_HI_AT_BEEP_PHRASES)) {
          awaitingBeepGreeting = true;
          state = "CONNECTING";
          clearCallerBuf();
        } else if (bufContains(CONNECTING_PHRASES)) {
          state = "CONNECTING";
          clearCallerBuf();
        }
        return "none";
      }

      if (state === "SELLER_VOICEMAIL") return "none";

      // CONNECTING or SELLER_LIVE: a mailbox greeting after connect is
      // the seller's voicemail, never a transfer target. Only mailbox-
      // only phrasing counts once the seller is live; broad
      // unavailability phrasing ("I'm not available right now") is a
      // live person talking and never flips a live leg.
      if (bufContains(VOICEMAIL_STRONG_PHRASES)) {
        clearCallerBuf();
        return enterVoicemail(nowMs);
      }
      if (state === "CONNECTING" && bufContains(VOICEMAIL_WEAK_PHRASES)) {
        clearCallerBuf();
        return enterVoicemail(nowMs);
      }
      if (bufContains(SAY_HI_AT_BEEP_PHRASES)) {
        awaitingBeepGreeting = true;
        clearCallerBuf();
        return "none";
      }
      if (state === "CONNECTING") {
        if (bufContains(CONNECTING_PHRASES)) {
          clearCallerBuf();
          return "none";
        }
        // Lingering partner menu transcription after the press is not
        // the seller answering; stay connecting and drop the consumed
        // menu text so the seller's first words judge clean.
        if (bufContains(MENU_PHRASES)) {
          clearCallerBuf();
          return "none";
        }
        // A known phrase split across fragments ("press" then "1 to
        // agree", "at th" then "e tone") must not read as live speech
        // on its first piece; wait for the next fragment.
        if (
          endsWithPartialPhrase(callerBuf, ALL_KNOWN_PHRASES) ||
          endsWithPartialPhrase(callerBufRaw, ALL_KNOWN_PHRASES)
        ) {
          return "none";
        }
        // Hold music and ringback do not transcribe as speech; a real
        // utterance here is the seller (or a gatekeeper) answering.
        state = "SELLER_LIVE";
        awaitingBeepGreeting = false;
        clearCallerBuf();
        return returnGreet();
      }
      return "none";
    },
    noteCallerTurnComplete(_nowMs: number): PartnerIntakeAction {
      // The turn is over: a CONNECTING buffer held only because it ends
      // with the start of a known phrase ("Hello, who's calling
      // please") is a finished live utterance, not a phrase still
      // arriving. Recheck without the partial-phrase block. A buffer
      // carrying a full known phrase stays put (those are consumed on
      // arrival, so this is belt and braces), the say-hi beep wait is
      // never cut short, and the buffer drops either way since phrases
      // do not span caller turns.
      if (state !== "CONNECTING" || awaitingBeepGreeting) return "none";
      const held = callerBuf.trim() || callerBufRaw.trim();
      const known = bufContains(ALL_KNOWN_PHRASES);
      clearCallerBuf();
      if (!held || known) return "none";
      state = "SELLER_LIVE";
      return returnGreet();
    },
    noteBeep(_nowMs: number): PartnerIntakeAction {
      if (state === "SELLER_VOICEMAIL" && !voicemailActionTaken) {
        return "leave_message_or_hangup";
      }
      if (awaitingBeepGreeting) {
        awaitingBeepGreeting = false;
        if (state === "CONNECTING") state = "SELLER_LIVE";
        // Once only: if an earlier live fragment already greeted, this
        // beep just ends the wait; cueing the opener again would repeat
        // it to a seller who already heard it.
        return returnGreet();
      }
      return "none";
    },
    tick(nowMs: number): PartnerIntakeAction {
      if (
        state === "SELLER_VOICEMAIL" &&
        !voicemailActionTaken &&
        voicemailEnteredAtMs !== null &&
        nowMs - voicemailEnteredAtMs >= PARTNER_VOICEMAIL_CEILING_MS
      ) {
        return "leave_message_or_hangup";
      }
      return "none";
    },
    noteVoicemailActionTaken(): void {
      voicemailActionTaken = true;
    }
  };
}
