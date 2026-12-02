/**
 * Silence hangup: end an outbound AI call that never engages.
 *
 * Amy 621a5b0d: Kyla Bancroft Nov 22 and Nov 25 (589 to 590 s) and Julia
 * McLellan Nov 29 8:01 AM (590 s). Each had 1 AI turn and 0 lead turns.
 * No silence hangup existed, so the call ran to the session cap. #2351
 * only scores these as no-answer after the fact.
 *
 * The rule, all in wall-clock milliseconds:
 * - The clock starts when the call's media attaches (the greeting), never
 *   while the phone is still ringing.
 * - While the caller has never spoken, 30 s of silence ends the call.
 * - Once the caller has spoken, the cap becomes 120 s: a gatekeeper who
 *   offered to fetch the lead is a live person, not a dead line, so a hold
 *   waits the longer cap instead of the 30 s no-speech limit. Each caller
 *   turn restarts that cap.
 * - Only caller speech resets the clock. The model's own speech does not:
 *   the greeting is one turn, then the model waits for the caller, so
 *   counting it would let a dead line run to the session cap again.
 *
 * Pure time arithmetic, no timers, no I/O: the bridge owns the setTimeout
 * and calls noteCallerSpeech whenever a transcription frame carries caller
 * text. Tests drive it with explicit timestamps.
 *
 * MACHINE WINDOWS (NCPO fix brief 10). The clock pauses while the leg is
 * in voicemail mode or an IVR gate: the platform is leaving a script into
 * a mailbox, or the model is pressing digits to accept a referral, and
 * neither is a live person going silent. Machine/IVR audio transcribed
 * during a pause is not caller speech: it neither resets the clock nor
 * marks the caller as having spoken. On resume the clock restarts fresh
 * from the resume (a live person who picks up after screening gets a full
 * 30 s), so the machine window never counts toward the silence budget.
 */

/** No caller speech ever: hang up after this long. */
export const SILENCE_HANGUP_MS = 30_000;

/** After the caller has spoken (gatekeeper hold cap): hang up after this long. */
export const SILENCE_HANGUP_AFTER_SPEECH_MS = 120_000;

export type SilenceHangupConfig = {
  /** Override for SILENCE_HANGUP_MS. */
  silenceMs?: number;
  /** Override for SILENCE_HANGUP_AFTER_SPEECH_MS. */
  afterSpeechMs?: number;
};

export type SilenceHangupTracker = {
  /** Record caller speech at `nowMs`. Resets the silence clock. */
  noteCallerSpeech: (nowMs: number) => void;
  /** Ms from `nowMs` until the silence hangup fires. Zero or negative when due. */
  msUntilHangup: (nowMs: number) => number;
  /** Whether the silence limit is exceeded at `nowMs`. */
  isDue: (nowMs: number) => boolean;
  /** Whether the caller has spoken at least once on this call. */
  hasCallerSpoken: () => boolean;
  /**
   * Ms timestamp of the last caller speech, or null when the caller never
   * spoke. Only actual caller speech moves it: a machine-window resume does
   * not, so a hangup recheck can tell speech that arrived after the timer
   * fired from speech that predates it.
   */
  lastCallerSpeechAtMs: () => number | null;
  /** Pause the clock (voicemail mode, IVR gate): never due while paused. */
  pause: () => void;
  /** Resume with a fresh clock from `nowMs` (the machine window does not count). */
  resume: (nowMs: number) => void;
  /** Whether the clock is paused. */
  isPaused: () => boolean;
};

export function createSilenceHangupTracker(
  opts: SilenceHangupConfig & { startedAtMs: number }
): SilenceHangupTracker {
  const silenceMs = opts.silenceMs ?? SILENCE_HANGUP_MS;
  const afterSpeechMs = opts.afterSpeechMs ?? SILENCE_HANGUP_AFTER_SPEECH_MS;
  let startedAtMs = opts.startedAtMs;
  let lastCallerSpeechAtMs: number | null = null;
  // The clock anchor above is re-anchored by resume(); this one records only
  // actual caller speech, so lastCallerSpeechAtMs() stays honest across a
  // machine-window pause and resume.
  let lastSpeechAtMs: number | null = null;
  let paused = false;

  const msUntilHangup = (nowMs: number): number => {
    if (paused) return Number.POSITIVE_INFINITY;
    if (lastCallerSpeechAtMs === null) return startedAtMs + silenceMs - nowMs;
    return lastCallerSpeechAtMs + afterSpeechMs - nowMs;
  };

  return {
    noteCallerSpeech(nowMs: number) {
      // Machine/IVR audio transcribed during a pause is not caller speech.
      if (paused) return;
      lastCallerSpeechAtMs = nowMs;
      lastSpeechAtMs = nowMs;
    },
    lastCallerSpeechAtMs() {
      return lastSpeechAtMs;
    },
    msUntilHangup,
    isDue(nowMs: number) {
      return msUntilHangup(nowMs) <= 0;
    },
    hasCallerSpoken() {
      return lastCallerSpeechAtMs !== null;
    },
    pause() {
      paused = true;
    },
    resume(nowMs: number) {
      paused = false;
      // Fresh clock from the resume: the machine window never counts toward
      // the silence budget, whether or not the caller had spoken before it.
      if (lastCallerSpeechAtMs === null) startedAtMs = nowMs;
      else lastCallerSpeechAtMs = nowMs;
    },
    isPaused() {
      return paused;
    }
  };
}
