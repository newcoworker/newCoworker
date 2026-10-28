/**
 * Tests for resend-backoff.mjs. Run from the repo root with no extra deps:
 *   node --test vps/email-campaign-worker/lib/resend-backoff.test.mjs
 * (The worker package.json gains a "test" script when the scoping PR
 * merges; these files intentionally do not touch package.json, so this
 * PR merges cleanly in either order.)
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  BACKOFF_DEFAULTS,
  backoffDelayMs,
  classifySendError,
  isRateLimitError,
  parseRetryAfter,
  rateLimitRetry,
  shouldRetryBatch,
} from "./resend-backoff.mjs";

const fixedRandom = (value) => () => value;

test("parseRetryAfter: seconds form converts to ms and clamps to max", () => {
  assert.equal(parseRetryAfter("2"), 2000);
  assert.equal(parseRetryAfter("120", 0, 60000), 60000);
  assert.equal(parseRetryAfter("0"), 0);
});

test("parseRetryAfter: HTTP date form is now-relative and floored at 0", () => {
  const now = Date.parse("2026-10-28T12:00:00Z");
  const future = new Date(now + 5000).toUTCString();
  assert.equal(parseRetryAfter(future, now), 5000);
  const past = new Date(now - 5000).toUTCString();
  assert.equal(parseRetryAfter(past, now), 0);
});

test("parseRetryAfter: garbage returns null so callers fall back to backoff", () => {
  assert.equal(parseRetryAfter(undefined), null);
  assert.equal(parseRetryAfter(""), null);
  assert.equal(parseRetryAfter("not-a-time"), null);
  assert.equal(parseRetryAfter("-5"), null);
});

test("backoffDelayMs: exponential ceiling with full jitter, deterministic via injected random", () => {
  // random() = 1 => full ceiling each time.
  assert.equal(backoffDelayMs(0, { baseMs: 1000, random: fixedRandom(1) }), 1000);
  assert.equal(backoffDelayMs(1, { baseMs: 1000, random: fixedRandom(1) }), 2000);
  assert.equal(backoffDelayMs(2, { baseMs: 1000, random: fixedRandom(1) }), 4000);
  // Ceiling caps at maxMs.
  assert.equal(backoffDelayMs(10, { baseMs: 1000, maxMs: 60000, random: fixedRandom(1) }), 60000);
  // random() = 0 => zero delay (jitter floor).
  assert.equal(backoffDelayMs(3, { baseMs: 1000, random: fixedRandom(0) }), 0);
  // Negative / fractional attempts are treated as 0.
  assert.equal(backoffDelayMs(-2, { baseMs: 1000, random: fixedRandom(1) }), 1000);
});

test("isRateLimitError: recognizes 429 across SDK error shapes", () => {
  assert.equal(isRateLimitError({ statusCode: 429 }), true);
  assert.equal(isRateLimitError({ status: 429 }), true);
  assert.equal(isRateLimitError({ response: { status: 429 } }), true);
  assert.equal(isRateLimitError({ message: "Rate limit exceeded" }), true);
  assert.equal(isRateLimitError({ message: "Too Many Requests" }), true);
  assert.equal(isRateLimitError({ statusCode: 400 }), false);
  assert.equal(isRateLimitError(null), false);
  assert.equal(isRateLimitError("429"), false);
});

test("classifySendError: 429 -> rate_limited, 5xx -> transient, other 4xx -> permanent", () => {
  assert.equal(classifySendError({ statusCode: 429 }), "rate_limited");
  assert.equal(classifySendError({ statusCode: 500 }), "transient");
  assert.equal(classifySendError({ statusCode: 503 }), "transient");
  assert.equal(classifySendError({ code: "ETIMEDOUT" }), "transient");
  assert.equal(classifySendError({ statusCode: 400 }), "permanent");
  assert.equal(classifySendError({ statusCode: 422 }), "permanent");
  assert.equal(classifySendError({ message: "weird" }), "unknown");
});

test("shouldRetryBatch: everything retries except permanent rejections", () => {
  assert.equal(shouldRetryBatch({ statusCode: 429 }), true);
  assert.equal(shouldRetryBatch({ statusCode: 500 }), true);
  assert.equal(shouldRetryBatch({ message: "weird" }), true);
  assert.equal(shouldRetryBatch({ statusCode: 400 }), false);
  assert.equal(shouldRetryBatch({ statusCode: 422 }), false);
});

test("rateLimitRetry: Retry-After header wins over computed backoff", () => {
  const r = rateLimitRetry(0, "3", { random: fixedRandom(1) });
  assert.equal(r.delayMs, 3000);
  assert.equal(r.attemptsLeft, BACKOFF_DEFAULTS.maxAttempts - 1);
});

test("rateLimitRetry: no header falls back to backoff; attempts exhaust cleanly", () => {
  const r = rateLimitRetry(1, undefined, { baseMs: 1000, random: fixedRandom(1) });
  assert.equal(r.delayMs, 2000);
  const last = rateLimitRetry(BACKOFF_DEFAULTS.maxAttempts - 1, undefined, {
    random: fixedRandom(1),
  });
  assert.equal(last.attemptsLeft, 0);
  const over = rateLimitRetry(BACKOFF_DEFAULTS.maxAttempts + 2, undefined, {
    random: fixedRandom(1),
  });
  assert.equal(over.attemptsLeft, 0);
});
