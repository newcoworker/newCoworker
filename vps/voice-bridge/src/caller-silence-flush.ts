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
