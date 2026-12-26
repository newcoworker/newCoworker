/**
 * Monarx install with a bounded retry for Hostinger's per-VM action lock.
 *
 * Right after a VM finishes creating (or recreating), Hostinger can reject
 * the Monarx install with HTTP 403 "[VPS:2047] VPS has unfinished actions.
 * Please wait." because the ct_create / recreate action has only just
 * settled. That lock is transient: retrying seconds later succeeds, while
 * the previous zero-retry call sites silently left the tenant box without
 * the malware scanner (VM 2307212, Dec 25 2026 term-renewal migration).
 *
 * Only that specific lock is retried. Every other failure (and a lock that
 * outlasts the backoff) rethrows to the caller's existing non-fatal
 * catch/warn path: Monarx stays defense-in-depth, never a provisioning
 * gate.
 */

import type { Action, HostingerClient } from "./client";

/**
 * Backoff between Monarx install attempts when Hostinger reports
 * unfinished actions. 5 total attempts, ~65s worst case, which covers the
 * observed create-action settle window without stalling provisioning.
 */
export const MONARX_INSTALL_RETRY_BACKOFF_MS = [5_000, 10_000, 20_000, 30_000] as const;

/**
 * True only for Hostinger's "unfinished actions" lock: a HostingerApiError
 * with HTTP 403 whose message or serialized body names [VPS:2047] /
 * "unfinished actions". Duck-typed on `name` + numeric `status`, mirroring
 * the `errStatus` discriminator in provision.ts, so test doubles shaped
 * like the real error classify the same way.
 */
export function isMonarxUnfinishedActionsError(err: unknown): boolean {
  if (!(err instanceof Error) || err.name !== "HostingerApiError") return false;
  const e = err as Error & { status?: unknown; body?: unknown };
  if (e.status !== 403) return false;
  let serializedBody = "";
  try {
    serializedBody = JSON.stringify(e.body) ?? "";
  } catch {
    // A non-serializable body cannot prove the lock; fall back to the
    // message alone rather than masking the original error.
    serializedBody = "";
  }
  const haystack = `${err.message} ${serializedBody}`.toLowerCase();
  return haystack.includes("vps:2047") || haystack.includes("unfinished actions");
}

/**
 * Install Monarx, retrying only the [VPS:2047] unfinished-actions lock
 * with {@link MONARX_INSTALL_RETRY_BACKOFF_MS} between attempts. The sleep
 * primitive is injected (both call sites already carry one) so tests stay
 * instant. First-attempt success is exactly one API call and zero sleeps.
 * Exhausted retries and non-retryable errors rethrow unchanged.
 */
export async function installMonarxWithRetry(
  client: Pick<HostingerClient, "installMonarx">,
  virtualMachineId: number,
  sleep: (ms: number) => Promise<void>
): Promise<Action> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await client.installMonarx(virtualMachineId);
    } catch (err) {
      if (
        attempt >= MONARX_INSTALL_RETRY_BACKOFF_MS.length ||
        !isMonarxUnfinishedActionsError(err)
      ) {
        throw err;
      }
      await sleep(MONARX_INSTALL_RETRY_BACKOFF_MS[attempt]);
    }
  }
}
