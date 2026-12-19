/**
 * Caller-silence boundary for the partial-phrase holds.
 *
 * The screener hold and the partner intake machine hold a caller
 * buffer that merely ENDS with the start of a known phrase ("who's
 * calling please") while fragments may still arrive, and release it
 * when the caller turn ends. Gemini Live's `turnComplete` is the
 * MODEL's turn ending, not the caller's: it can land while the caller
 * is still mid-phrase, and flushing on it released an unfinished
 * screener/menu/mailbox fragment as live speech and cleared the
 * buffer so the rest could never reassemble.
 *
 * The boundary here is caller silence: the flush fires only after
 * caller transcription has been quiet for the full window, and every
 * new caller fragment restarts the window, so a mid-phrase model
 * turnComplete (or any other model-side event) never releases an
 * unfinished caller fragment.
 */

/** Caller-transcription quiet window that counts as turn end. */
export const CALLER_SILENCE_FLUSH_MS = 1_200;

export type CallerSilenceFlush = {
  /** A caller transcription fragment arrived; restart the window. */
  noteCallerText(): void;
  /** Drop any pending flush (teardown). */
  cancel(): void;
};

export function createCallerSilenceFlush(opts: {
  onFlush: () => void;
  delayMs?: number;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
}): CallerSilenceFlush {
  const delayMs = opts.delayMs ?? CALLER_SILENCE_FLUSH_MS;
  const schedule =
    opts.schedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const cancelScheduled =
    opts.cancel ??
    ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let handle: unknown = null;
  let generation = 0;
  return {
    noteCallerText(): void {
      if (handle !== null) cancelScheduled(handle);
      const mine = ++generation;
      handle = schedule(() => {
        if (mine !== generation) return;
        handle = null;
        opts.onFlush();
      }, delayMs);
    },
    cancel(): void {
      generation++;
      if (handle !== null) cancelScheduled(handle);
      handle = null;
    }
  };
}

/**
 * In-flight suppressed-turn latch for the screener hold exit.
 *
 * The caller-silence flush exits SCREENER_HOLD and cues a fresh
 * reply. If Gemini is still streaming a model turn whose earlier
 * chunks were dropped by the hold, the remaining chunks of that
 * turn are no longer suppressed once the hold exits: they leak out
 * and overlap the cued answer. The bridge notes every chunk the
 * hold drops; when the hold exits, this latch says whether the
 * in-flight turn had suppressed audio, so the bridge can keep that
 * turn muted (suppressTurnAudio) until its turnComplete. A turn
 * that already completed never mutes the fresh reply.
 */
export type SuppressedTurnLatch = {
  /** A model audio chunk was dropped by the screener hold. */
  noteScreenerSuppressedAudio(): void;
  /**
   * The screener hold just exited. True when the in-flight model
   * turn had suppressed audio and must stay muted until
   * turnComplete.
   */
  holdExitedBeforeTurnComplete(): boolean;
  /** The model turn ended; the next turn starts unlatched. */
  noteModelTurnComplete(): void;
};

export function createSuppressedTurnLatch(): SuppressedTurnLatch {
  let suppressedThisTurn = false;
  return {
    noteScreenerSuppressedAudio(): void {
      suppressedThisTurn = true;
    },
    holdExitedBeforeTurnComplete(): boolean {
      return suppressedThisTurn;
    },
    noteModelTurnComplete(): void {
      suppressedThisTurn = false;
    }
  };
}
