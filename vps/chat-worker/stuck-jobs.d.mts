// Type declarations for stuck-jobs.mjs (plain-ESM worker module). The
// worker itself runs the .mjs directly under node; these declarations exist
// so the TypeScript test suite (and `tsc --noEmit`) can import the helpers
// with types. Keep in sync with stuck-jobs.mjs.

export const STUCK_JOB_THRESHOLD_MS: number;

export const STUCK_JOB_CHECK_INTERVAL_MS: number;

export const STUCK_JOB_REPEAT_MS: number;

export function stuckJobCutoffMs(
  nowMs: number,
  thresholdMs: number,
  lastClaimAttemptAtMs?: number | null
): number;

export function shouldRunWebchatStuckCheck(
  replyEngine?: string | null
): boolean;

export function createStuckJobWarner(opts?: {
  thresholdMs?: number;
  repeatMs?: number;
}): {
  check(
    queue: string,
    snapshot: { count?: number; oldestCreatedAtMs?: number | null },
    nowMs?: number
  ): {
    queue: string;
    count: number;
    oldestAgeMs: number;
    thresholdMs: number;
  } | null;
};
