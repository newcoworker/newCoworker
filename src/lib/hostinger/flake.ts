/**
 * Hostinger timeout / network flakes: real, recorded, not worth paging
 * until they repeat.
 *
 * The client aborts at 30s (`HostingerClient` default). The catalog routinely
 * takes 10 to 15s, so a slow day lands as `timed out after 30000ms`. A
 * one-off of that is not an outage a human here can fix; two in a 48h window
 * (two daily cron ticks) is.
 *
 * Same judgement as `recordFailure` on the fleet System Errors card.
 * Billing-posture VM lookups use {@link isHostingerLookupFlakeMessage}, which
 * adds Hostinger HTTP 5xx on top of this matcher. HTTP 5xx stays out of
 * {@link isHostingerFlakeMessage} on purpose: this function also gates
 * catalog/list retry (`isHostingerFlakeError`) and, through that, the
 * term-renewal VM GET retry, which still does not retry HTTP 500.
 */

/** Daily-cron analog of `FAILURE_ESCALATION_WINDOW_MINUTES` (15) on a ~1/min poll. */
export const HOSTINGER_FLAKE_WINDOW_MINUTES = 48 * 60;

/**
 * True when the text is a Hostinger timeout or network drop, not a hard
 * miss like HTTP 404.
 *
 * Matches the HostingerClient error text:
 * `Hostinger API ${path} timed out after ${timeoutMs}ms` and
 * `Hostinger API ${path} network error: ...`.
 */
export function isHostingerFlakeMessage(text: string): boolean {
  return /timed out after \d+ms/.test(text) || /network error/.test(text);
}

/**
 * True for a VM-lookup blip the billing-posture cron should hold like a
 * timeout: a Hostinger timeout, a network drop, or a Hostinger HTTP 5xx.
 *
 * The client formats a non-OK body as `Hostinger API HTTP ${status}: ${message}`
 * (`hostingerErrorMessage`), including `Hostinger API HTTP 500: [VPS:9999] Request failed`.
 * A 5xx means Hostinger failed the request. The box's renewal state was not
 * read, so it is not evidence the box is lapsing. A 4xx such as HTTP 404 is
 * a hard miss and stays out: the VM lookup itself answered.
 *
 * Not used for catalog/list retry. See {@link isHostingerFlakeMessage}.
 */
export function isHostingerLookupFlakeMessage(text: string): boolean {
  return isHostingerFlakeMessage(text) || /Hostinger API HTTP 5\d\d\b/.test(text);
}

export function hostingerFlakeDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function isHostingerFlakeError(err: unknown): boolean {
  const detail = hostingerFlakeDetail(err);
  if (!isHostingerFlakeMessage(detail)) return false;
  return /Hostinger API /.test(detail) || (err instanceof Error && err.name === "HostingerApiError");
}

/**
 * True when the flake is the opening catalog or billing-list call, the
 * pair both buy-sweeps make before they touch a box. A timeout on
 * purchase, snapshot, VM lookup, or auto-renewal is a different failure:
 * work may already have started, and the watchdog must still page CRASHED.
 *
 * Catalog: `/api/billing/v1/catalog` (optional query).
 * Billing list: `/api/billing/v1/subscriptions` with nothing after the path.
 * `Hostinger list failed:` is the prefix the route copies into failures[].
 */
export function isHostingerListFlakeMessage(text: string): boolean {
  if (!isHostingerFlakeMessage(text)) return false;
  if (text.includes("Hostinger list failed:")) return true;
  if (
    /Hostinger API \/api\/billing\/v1\/catalog(?:\?[^ ]*)? (?:timed out after \d+ms|network error)/.test(
      text
    )
  ) {
    return true;
  }
  return /Hostinger API \/api\/billing\/v1\/subscriptions (?:timed out after \d+ms|network error)/.test(
    text
  );
}

/**
 * Run `fn` once more if the first attempt is a Hostinger timeout or network
 * drop. Any other error is thrown immediately. A second flake is thrown so
 * the caller can record it rather than treating a retry that also failed as
 * success.
 */
export async function retryOnceOnHostingerFlake<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!isHostingerFlakeError(err)) throw err;
    return await fn();
  }
}
