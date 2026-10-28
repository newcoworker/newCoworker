/**
 * Resend rate-limit handling for the per-tenant email-campaign-worker.
 *
 * Why this module exists: the central sweep serialized every tenant
 * through one pass, so Resend's account-level rate limit was never a
 * burst risk. Once N VPS workers send at once with the shared platform
 * key, the aggregate burst is (migrated tenants x 50 sends) per minute.
 * A 429 from Resend must PAUSE the drain loop, not fail recipients:
 * the central code's claim rule (pending -> sent BEFORE the send) means
 * a recipient marked failed after a rate limit would never retry, and a
 * recipient left claimed-but-unsent reads as delivered. So the worker
 * treats 429 as "stop this pass, retry the batch next pass", with
 * exponential backoff and jitter so N workers do not retry in lockstep.
 *
 * Pure logic, no imports: the worker container and the Next.js app can
 * both use it, and it is unit-testable without Resend or Supabase.
 */

/** Default backoff knobs. All in milliseconds unless noted. */
export const BACKOFF_DEFAULTS = Object.freeze({
  /** Delay before the first retry after a 429. */
  baseMs: 1000,
  /** Hard ceiling for any single delay. */
  maxMs: 60000,
  /** Max consecutive 429s before the worker gives up the pass entirely. */
  maxAttempts: 5,
});

/**
 * Parse a Retry-After header value (seconds, or an HTTP date) into a
 * delay in milliseconds, clamped to [0, maxMs]. Returns null when the
 * value is absent or unparseable, so callers fall back to computed
 * backoff instead of waiting forever on a bad header.
 */
export function parseRetryAfter(value, nowMs = Date.now(), maxMs = BACKOFF_DEFAULTS.maxMs) {
  if (value === undefined || value === null || value === "") return null;
  const text = String(value).trim();
  const seconds = Number(text);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.floor(seconds * 1000), maxMs);
  }
  // A string that IS numeric but failed the check above (negative, NaN)
  // is a bad header, not a date: never let Date.parse reinterpret it
  // (V8 accepts "-5" as a date, which would silently become delay 0).
  if (text !== "" && Number.isFinite(Number(text))) return null;
  const dateMs = Date.parse(text);
  if (Number.isFinite(dateMs)) {
    return Math.min(Math.max(dateMs - nowMs, 0), maxMs);
  }
  return null;
}

/**
 * Exponential backoff with full jitter for attempt N (0-based):
 *   delay = min(maxMs, baseMs * 2^attempt) * random()
 * Full jitter (not equal jitter) is deliberate: with many VPS workers
 * hitting the same shared Resend key, decorrelated retries matter more
 * than a guaranteed minimum delay. `random` is injectable so tests are
 * deterministic; production passes Math.random.
 */
export function backoffDelayMs(
  attempt,
  { baseMs = BACKOFF_DEFAULTS.baseMs, maxMs = BACKOFF_DEFAULTS.maxMs, random = Math.random } = {}
) {
  const safeAttempt = Math.max(0, Math.floor(attempt) || 0);
  const ceiling = Math.min(maxMs, baseMs * 2 ** safeAttempt);
  return Math.floor(random() * ceiling);
}

/**
 * Is this error a Resend rate limit? The Resend SDK surfaces 429s as
 * an error object with statusCode/status 429; defensive checks cover
 * the shapes seen across SDK versions plus a message fallback.
 */
export function isRateLimitError(err) {
  if (!err || typeof err !== "object") return false;
  if (err.statusCode === 429 || err.status === 429) return true;
  const status = err.response?.status ?? err.response?.statusCode;
  if (status === 429) return true;
  if (typeof err.message === "string" && /rate limit|too many requests/i.test(err.message)) return true;
  return false;
}

/**
 * Classify a send failure so the drain loop picks the right action:
 *   - "rate_limited": pause the whole pass, retry the batch next pass.
 *     NEVER mark recipients failed (the claim already moved them to
 *     sent; a failed mark would end their retry life).
 *   - "transient": 5xx / network errors. Same pause-and-retry as rate
 *     limited, but without the 429-specific Retry-After handling.
 *   - "permanent": other 4xx (bad address, rejected domain). Follow the
 *     central downgrade path: mark the recipient failed with the message.
 *   - "unknown": anything else. Treat as transient (fail open toward a
 *     retry, never toward silently dropping a send).
 */
export function classifySendError(err) {
  if (isRateLimitError(err)) return "rate_limited";
  const status =
    err?.statusCode ?? err?.status ?? err?.response?.status ?? err?.response?.statusCode;
  if (typeof status === "number") {
    if (status >= 500) return "transient";
    if (status >= 400) return "permanent";
  }
  if (err && typeof err === "object" && (err.code === "ECONNRESET" || err.code === "ETIMEDOUT" || err.code === "ENOTFOUND")) {
    return "transient";
  }
  return "unknown";
}

/**
 * Should the drain loop retry this batch on a later pass instead of
 * failing its recipients? True for rate limits, transient errors, and
 * unknowns; false only for permanent (per-recipient) rejections.
 */
export function shouldRetryBatch(err) {
  const kind = classifySendError(err);
  return kind === "rate_limited" || kind === "transient" || kind === "unknown";
}

/**
 * Delay before retrying a rate-limited batch: prefer the server's
 * Retry-After header when present and sane, else computed backoff.
 * Returns { delayMs, attemptsLeft } so the worker can stop the pass
 * entirely once maxAttempts is exhausted (the batch retries next
 * poll interval, not in a tight loop).
 */
export function rateLimitRetry(
  attempt,
  retryAfterHeader,
  { baseMs = BACKOFF_DEFAULTS.baseMs, maxMs = BACKOFF_DEFAULTS.maxMs, maxAttempts = BACKOFF_DEFAULTS.maxAttempts, random = Math.random, nowMs = Date.now() } = {}
) {
  const headerMs = parseRetryAfter(retryAfterHeader, nowMs, maxMs);
  const delayMs = headerMs ?? backoffDelayMs(attempt, { baseMs, maxMs, random });
  return { delayMs, attemptsLeft: Math.max(0, maxAttempts - attempt - 1) };
}
