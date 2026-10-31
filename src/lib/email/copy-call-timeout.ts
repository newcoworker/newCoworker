/**
 * Bound one backfill storage or email_log call.
 *
 * The sweep stops starting a new row at 110s. A row already in flight is a
 * download, an upload, and a write. Each of those aborts at 8s, and none of
 * them is allowed to run past 142s from the route start. Prune checks that
 * same 110s budget before its first list, so it does not open storage work
 * after the backfill has passed it. The last 8s of the 150s route ceiling
 * is the lease release and the cron_sweep_runs insert.
 */

export const SCREENSHOT_COPY_CALL_TIMEOUT_MS = 8_000;

/** 150s route ceiling minus the 8s reserve for the lease release and the sweep row. */
export const SCREENSHOT_COPY_HARD_STOP_FROM_START_MS = 142_000;

const SCREENSHOT_COPY_CALL_TIMEOUT_MESSAGE = "screenshot copy call timed out";

export function screenshotCopyCallBudgetMs(startedAt: number, now = Date.now()): number {
  const untilHard = startedAt + SCREENSHOT_COPY_HARD_STOP_FROM_START_MS - now;
  return Math.max(0, Math.min(SCREENSHOT_COPY_CALL_TIMEOUT_MS, untilHard));
}

/**
 * Run `work` with an AbortSignal that fires when the per-call budget ends.
 * The signal is passed into the call. The await also stops when it fires,
 * which covers an upload SDK that has no signal slot of its own.
 */
export async function runBoundedCopyCall<T>(
  ms: number,
  run: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  if (ms <= 0) {
    controller.abort(new Error(SCREENSHOT_COPY_CALL_TIMEOUT_MESSAGE));
    throw new Error(SCREENSHOT_COPY_CALL_TIMEOUT_MESSAGE);
  }
  const timer = setTimeout(() => {
    controller.abort(new Error(SCREENSHOT_COPY_CALL_TIMEOUT_MESSAGE));
  }, ms);
  try {
    return await new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(new Error(SCREENSHOT_COPY_CALL_TIMEOUT_MESSAGE));
      controller.signal.addEventListener("abort", onAbort, { once: true });
      run(controller.signal).then(
        (value) => {
          controller.signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (err) => {
          controller.signal.removeEventListener("abort", onAbort);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      );
    });
  } finally {
    clearTimeout(timer);
  }
}
