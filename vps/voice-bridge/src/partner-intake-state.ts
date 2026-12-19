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
  "leave your message",
  "forwarded to voicemail",
  "your call has been forwarded",
  "has been forwarded to",
  "automated voicemail",
  "voicemail system",
  "voice messaging system",
  "finished recording",
  "voicemail box",
  "the mailbox",
  "mailbox for",
  "mailbox is full",
  "not accepting calls"
] as const;

/**
 * Broad unavailability phrasing a live person also says ("I'm not
 * available right now, call me tomorrow"). Counts only in CONNECTING,
 * before anyone live has spoken, where it is the carrier recording;
 * it never flips a SELLER_LIVE leg into voicemail.
 */
const VOICEMAIL_WEAK_PHRASES = [
  "leave a message",
  "is not available",
  "not available right now",
  "is unavailable"
] as const;

/**
 * Partner menu / IVR mechanics. Lingering menu transcription after the
 * accept press is not the seller answering: it must not enter
 * SELLER_LIVE or enable a transfer.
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
  "to agree",
  "to accept",
  "to decline",
  "referral fee",
  "do not hang up"
] as const;

function containsPhrase(text: string, phrases: readonly string[]): boolean {
  const lowered = text.toLowerCase();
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
  /** The uplink beep detector fired. */
  noteBeep(nowMs: number): PartnerIntakeAction;
  /** Periodic check for the voicemail ceiling. */
  tick(nowMs: number): PartnerIntakeAction;
  /** The message-or-hangup action has been taken; do not repeat it. */
  noteVoicemailActionTaken(): void;
};

export function createPartnerIntakeMachine(): PartnerIntakeMachine {
  let state: PartnerIntakeState = "PARTNER_MENU";
  let callerBuf = "";
  // "Say hi at the beep": silence until the beep even though the partner
  // is connecting us, then greet the seller who is about to speak.
  let awaitingBeepGreeting = false;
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
      const buf = callerBuf;

      if (state === "PARTNER_MENU") {
        // The menu itself: "press 1 to agree", terms, fee disclosure.
        // Nothing here is a mailbox and nothing earns speech. Only the
        // connecting announcement (which can race the press) moves on.
        if (containsPhrase(buf, SAY_HI_AT_BEEP_PHRASES)) {
          awaitingBeepGreeting = true;
          state = "CONNECTING";
          callerBuf = "";
        } else if (containsPhrase(buf, CONNECTING_PHRASES)) {
          state = "CONNECTING";
          callerBuf = "";
        }
        return "none";
      }

      if (state === "SELLER_VOICEMAIL") return "none";

      // CONNECTING or SELLER_LIVE: a mailbox greeting after connect is
      // the seller's voicemail, never a transfer target. Only mailbox-
      // only phrasing counts once the seller is live; broad
      // unavailability phrasing ("I'm not available right now") is a
      // live person talking and never flips a live leg.
      if (containsPhrase(buf, VOICEMAIL_STRONG_PHRASES)) {
        callerBuf = "";
        return enterVoicemail(nowMs);
      }
      if (state === "CONNECTING" && containsPhrase(buf, VOICEMAIL_WEAK_PHRASES)) {
        callerBuf = "";
        return enterVoicemail(nowMs);
      }
      if (containsPhrase(buf, SAY_HI_AT_BEEP_PHRASES)) {
        awaitingBeepGreeting = true;
        callerBuf = "";
        return "none";
      }
      if (state === "CONNECTING") {
        if (containsPhrase(buf, CONNECTING_PHRASES)) {
          callerBuf = "";
          return "none";
        }
        // Lingering partner menu transcription after the press is not
        // the seller answering; stay connecting and drop the consumed
        // menu text so the seller's first words judge clean.
        if (containsPhrase(buf, MENU_PHRASES)) {
          callerBuf = "";
          return "none";
        }
        // A known phrase split across fragments ("press" then "1 to
        // agree", "at th" then "e tone") must not read as live speech
        // on its first piece; wait for the next fragment.
        if (endsWithPartialPhrase(buf, ALL_KNOWN_PHRASES)) {
          return "none";
        }
        // Hold music and ringback do not transcribe as speech; a real
        // utterance here is the seller (or a gatekeeper) answering.
        state = "SELLER_LIVE";
        awaitingBeepGreeting = false;
        callerBuf = "";
        return "greet";
      }
      return "none";
    },
    noteBeep(_nowMs: number): PartnerIntakeAction {
      if (state === "SELLER_VOICEMAIL" && !voicemailActionTaken) {
        return "leave_message_or_hangup";
      }
      if (awaitingBeepGreeting) {
        awaitingBeepGreeting = false;
        if (state === "CONNECTING") state = "SELLER_LIVE";
        return "greet";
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
