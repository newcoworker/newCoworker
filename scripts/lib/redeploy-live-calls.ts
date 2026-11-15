/**
 * Live-call drain for the full client redeploy (`scripts/redeploy-deploy-client.ts`).
 *
 * A full deploy-client run force-recreates Rowboat, the voice bridge, the
 * chat worker and render, which hangs up on any caller mid-sentence. Before
 * each box the script polls `voice_active_sessions` until no call is live,
 * bounded by a timeout.
 *
 * Timeout behavior, stated plainly: when the timeout expires with calls
 * still live, the box is SKIPPED. No SSH, no token mint, no deploy. The run
 * continues with the next box and exits 1, so a skip never reads as done.
 * Re-run the script later, or pass --force to redeploy anyway and hang up
 * the live calls. A failed live-call check is treated the same way: "we
 * could not tell" is never downgraded to "safe to drop calls".
 *
 * Liveness uses the shared classifier in `src/lib/telnyx/active-session`:
 * a row counts as live only when `ended_at` is null AND its heartbeat is
 * recent. An unended row silent for over two hours is a leaked row, not a
 * call: it is warned about and ignored, so a crashed bridge cannot wedge a
 * tenant's redeploys into skipping forever.
 *
 * The check is a read-only Supabase query, so a dry run can report
 * live-call state without changing anything.
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  partitionVoiceSessions,
  VOICE_SESSION_MAX_AGE_MS
} from "@/lib/telnyx/active-session";

/** Default drain wait per box: 10 minutes. Override with --drain-timeout-secs. */
export const REDEPLOY_DRAIN_TIMEOUT_SECS_DEFAULT = 600;

/** Sanity cap for --drain-timeout-secs: one hour. */
export const REDEPLOY_DRAIN_TIMEOUT_SECS_MAX = 3600;

/** Poll cadence: matches the bridge's ~15s `last_seen_at` heartbeat. */
export const REDEPLOY_DRAIN_POLL_INTERVAL_MS = 15_000;

export type LiveCallState = {
  live: number;
  stale: number;
  liveCallControlIds: string[];
};

export type LiveCallDrainResult = {
  drained: boolean;
  timedOut: boolean;
  checkFailed: boolean;
  live: number;
  stale: number;
  /** Live calls seen on the first check, before any waiting. */
  liveAtStart: number;
  waitedMs: number;
};

export type WaitForLiveCallsOptions = {
  timeoutMs?: number;
  pollIntervalMs?: number;
  checkLive?: (businessId: string) => Promise<LiveCallState | null>;
  sleep?: (ms: number) => Promise<void>;
};

/**
 * Calls actually in progress on this tenant right now.
 *
 * Returns null when the check itself fails, so the caller fails closed.
 * Stale (leaked) rows are reported on stderr and do not block.
 */
export async function readLiveCallState(
  businessId: string
): Promise<LiveCallState | null> {
  try {
    const db = await createSupabaseServiceClient();
    const { data, error } = await db
      .from("voice_active_sessions")
      .select("call_control_id, ended_at, last_seen_at, media_started_at")
      .eq("business_id", businessId)
      .is("ended_at", null);
    if (error) throw new Error(error.message);
    const { live, stale } = partitionVoiceSessions(data ?? []);
    if (stale.length > 0) {
      process.stderr.write(
        `[redeploy-deploy-client] WARN: ignoring ${stale.length} leaked voice_active_sessions row(s) for ${businessId} with no heartbeat for over ${Math.round(VOICE_SESSION_MAX_AGE_MS / 60_000)} minutes (e.g. ${stale[0].call_control_id}). The 5-minute maintenance sweep should have reaped these.\n`
      );
    }
    return {
      live: live.length,
      stale: stale.length,
      liveCallControlIds: live.map((row) => row.call_control_id)
    };
  } catch (err) {
    process.stderr.write(
      `[redeploy-deploy-client] WARN: could not read voice_active_sessions for ${businessId}: ${err instanceof Error ? err.message : String(err)}\n`
    );
    return null;
  }
}

/** One line for dry-run output: live and stale counts, or plainly unknown. */
export function formatLiveCallState(
  state: LiveCallState | null,
  force = false
): string {
  if (state === null) {
    return force
      ? "live=unknown (could not read voice_active_sessions; --force: box would be redeployed anyway and any live calls hung up)"
      : "live=unknown (could not read voice_active_sessions; a real run would skip this box)";
  }
  return `live=${state.live} stale=${state.stale}`;
}

/**
 * Plain-language timeout outcome for script output and result details.
 *
 * Callers print this when `drained` is false. It always says the box was
 * skipped and no deploy ran, and what to do next.
 */
export function describeDrainTimeout(
  result: LiveCallDrainResult,
  timeoutMs: number
): string {
  if (result.checkFailed) {
    return "could not check for live calls (voice_active_sessions read failed); box skipped, no deploy ran";
  }
  const secs = Math.round(timeoutMs / 1000);
  return `drain timeout: ${result.live} call(s) still live after ${secs}s; box skipped, no deploy ran; re-run later or pass --force to redeploy anyway and hang up the live calls`;
}

/**
 * Poll until no call is live on this tenant, or the bounded timeout expires.
 *
 * Checks immediately, then every `pollIntervalMs`. Total time spent waiting
 * never exceeds `timeoutMs`. A zero timeout checks once and never waits.
 * A failed check ends the wait at once with `checkFailed`, it is not
 * retried into a drain.
 */
export async function waitForLiveCallsToEnd(
  businessId: string,
  options: WaitForLiveCallsOptions = {}
): Promise<LiveCallDrainResult> {
  const timeoutMs =
    options.timeoutMs ?? REDEPLOY_DRAIN_TIMEOUT_SECS_DEFAULT * 1000;
  const pollIntervalMs =
    options.pollIntervalMs ?? REDEPLOY_DRAIN_POLL_INTERVAL_MS;
  const checkLive = options.checkLive ?? readLiveCallState;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));

  let waitedMs = 0;
  const first = await checkLive(businessId);
  if (first === null) {
    return {
      drained: false,
      timedOut: false,
      checkFailed: true,
      live: 0,
      stale: 0,
      liveAtStart: 0,
      waitedMs: 0
    };
  }
  const liveAtStart = first.live;
  let current = first;
  while (current.live > 0 && waitedMs < timeoutMs) {
    const step = Math.min(pollIntervalMs, timeoutMs - waitedMs);
    process.stderr.write(
      `[redeploy-deploy-client] ${current.live} call(s) still live on ${businessId}; waiting ${Math.round(step / 1000)}s (waited ${Math.round(waitedMs / 1000)}s of ${Math.round(timeoutMs / 1000)}s)\n`
    );
    await sleep(step);
    waitedMs += step;
    const next = await checkLive(businessId);
    if (next === null) {
      return {
        drained: false,
        timedOut: false,
        checkFailed: true,
        live: current.live,
        stale: current.stale,
        liveAtStart,
        waitedMs
      };
    }
    current = next;
  }
  const drained = current.live === 0;
  return {
    drained,
    timedOut: !drained,
    checkFailed: false,
    live: current.live,
    stale: current.stale,
    liveAtStart,
    waitedMs
  };
}
