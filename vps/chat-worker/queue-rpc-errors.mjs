// ---------------------------------------------------------------------------
// Transient-failure classification for the worker's queue RPCs (claim +
// stale-reclaim).
//
// These RPCs run on every 30s sweep, so a one-off VPS->Supabase blip is
// harmless by design: nothing is lost, the next sweep retries (reliability
// contract at the top of worker.mjs). But logging every blip at `error` puts a
// red row in the admin System Errors feed each time any tenant box hiccups.
// Treatment (PR #678; claims joined the retry later):
//   * a transient failure gets ONE inline retry after QUEUE_RPC_RETRY_MS.
//     Claims are safe to repeat: claim_*_job only locks the next waiting
//     job, and a job claimed by a reply that got lost in transit is
//     released by the stale-claim reclaim after STALE_CLAIM_MS;
//   * a failure that survives the retry logs `warn` (`<event>_transient`)
//     until QUEUE_RPC_ERROR_AFTER consecutive failures of that RPC (~90s of
//     sustained connectivity loss at the 30s sweep), then it escalates to
//     `error` under the original event name so existing alerting still fires;
//   * a real defect (a missing RPC, a bad grant) keeps its original level
//     immediately: that is not network weather.
//
// Classification reads the postgrest-js response SHAPE, not the error prose.
// The first cut of this matched a regex against error.message, which was
// written for the errors undici *throws*. An Envoy 503 from Supabase's edge
// gateway is a successful HTTP response carrying a non-JSON body, so nothing
// throws and postgrest-js hands back `{ message: <raw body> }`, prose that
// matched nothing, so a single blip skipped the retry AND went straight to
// `error`. Observed once on Scar Fairy's box, 2026-08-14:
//   "upstream connect error or disconnect/reset before headers. retried and
//    the latest reset reason: remote connection failure, transport failure
//    reason: delayed connect error: 111"      (111 = ECONNREFUSED)
// The three failure shapes separate cleanly without reading any English:
//
//   | failure                              | status      | error.code       |
//   | ------------------------------------ | ----------- | ---------------- |
//   | undici throw (DNS, reset, timeout)   | 0           | ""               |
//   | gateway 5xx, non-JSON body           | 502/503/504 | absent           |
//   | real PostgREST / Postgres error      | 4xx         | 42883, PGRST202… |
//
// The prose regex survives only as a fallback for a response with no usable
// status, so a future client that stops populating it degrades to the old
// behavior rather than misclassifying everything.
// ---------------------------------------------------------------------------

/** Pause before the single inline retry of a sweep RPC. */
export const QUEUE_RPC_RETRY_MS = 2000;

/** Consecutive transient failures of one RPC before it escalates to `error`. */
export const QUEUE_RPC_ERROR_AFTER = 3;

const TRANSIENT_RPC_ERROR_RE =
  /fetch failed|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|EPIPE|UND_ERR|socket hang up|network|abort|upstream connect error|delayed connect error|reset before headers|no healthy upstream|upstream request timeout|connection (?:refused|failure|reset|timed out)/i;

/**
 * Last-resort classification from an error message alone. Only consulted when
 * the response carried no usable HTTP status.
 */
export function isTransientRpcError(message) {
  return TRANSIENT_RPC_ERROR_RE.test(String(message || ""));
}

/** Human-readable failure text for the log line. */
export function describeQueueRpcError(result) {
  const error = result?.error;
  const message = typeof error === "string" ? error : error?.message;
  return String(message || result?.statusText || "unknown error");
}

/**
 * "transient" (network weather the next sweep recovers from) vs "defect" (a
 * real bug that should go red now). Takes the whole postgrest-js response
 * `{ error, status, statusText }`, not just the message.
 */
export function classifyQueueRpcFailure(result) {
  const status = result?.status;
  const error = result?.error;

  // The round trip never completed: postgrest-js reports status 0 when the
  // underlying fetch threw (DNS failure, connection reset, socket timeout).
  if (status === 0) return "transient";

  // Something answered, but it was not PostgREST. 502/503/504 come from
  // Supabase's edge gateway when it cannot reach the API behind it.
  if (typeof status === "number" && status >= 500) return "transient";

  // PostgREST and Postgres always stamp a `code` on their JSON errors
  // (SQLSTATE like 42883 / 42501, or PGRST***). That is the database talking,
  // so it is a real defect: a missing RPC, a bad grant, a broken argument.
  if (typeof error?.code === "string" && error.code !== "") return "defect";

  // No status to judge by and no code. A 4xx with neither is an auth or
  // routing problem, not weather, so the prose regex has to clear it.
  return isTransientRpcError(describeQueueRpcError(result)) ? "transient" : "defect";
}

// ---------------------------------------------------------------------------
// Failure diagnostics.
//
// 2026-12-23: claim_webchat_job got a Cloudflare 502 page, the request never
// reached Supabase's API logs, and the system_logs payload was only
// { worker, consecutiveFailures } -- no status, URL, headers or timing, so
// the blip could not be traced after the fact. postgrest-js drops the HTTP
// response headers, so the worker's fetch wrapper captures them (see
// createQueueRpcDiagnosticsCapture) and the RPC helper attaches the capture
// to the failed result as `diagnostics`; record() below flattens the
// allowlisted fields into the log payload. Only these fields are ever
// copied: no auth headers, no query string (it can carry business ids), no
// request/response bodies.
// ---------------------------------------------------------------------------

const DIAGNOSTIC_FIELDS = [
  "httpStatus",
  "rpc",
  "requestUrl",
  "cfRay",
  "cfCacheStatus",
  "server",
  "elapsedMs"
];

function pickDiagnostics(diagnostics) {
  const picked = {};
  if (!diagnostics || typeof diagnostics !== "object") return picked;
  for (const field of DIAGNOSTIC_FIELDS) {
    const value = diagnostics[field];
    if (value !== undefined && value !== null && value !== "") picked[field] = value;
  }
  return picked;
}

/** RPC name from a PostgREST URL (.../rest/v1/rpc/<fn>), or null. */
export function queueRpcNameFromUrl(url) {
  try {
    const match = new URL(String(url)).pathname.match(/\/rpc\/([^/]+)\/?$/);
    return match ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

function headerValue(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === "function") return headers.get(name) || undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return value || undefined;
  }
  return undefined;
}

/**
 * Build the diagnostics object for one failed queue RPC attempt from what
 * the fetch wrapper saw. `requestUrl` is origin + pathname only: the query
 * string is dropped so filters/ids never land in system_logs.
 */
export function buildQueueRpcDiagnostics({ url, status, headers, elapsedMs } = {}) {
  const diagnostics = {};
  if (typeof status === "number" && Number.isFinite(status)) {
    diagnostics.httpStatus = status;
  }
  const rpc = queueRpcNameFromUrl(url);
  if (rpc) diagnostics.rpc = rpc;
  try {
    const parsed = new URL(String(url));
    diagnostics.requestUrl = `${parsed.origin}${parsed.pathname}`;
  } catch {
    // Unparseable URL: the rpc name (if any) still identifies the call.
  }
  const cfRay = headerValue(headers, "cf-ray");
  if (cfRay) diagnostics.cfRay = String(cfRay);
  const cfCacheStatus = headerValue(headers, "cf-cache-status");
  if (cfCacheStatus) diagnostics.cfCacheStatus = String(cfCacheStatus);
  const server = headerValue(headers, "server");
  if (server) diagnostics.server = String(server);
  if (typeof elapsedMs === "number" && Number.isFinite(elapsedMs)) {
    diagnostics.elapsedMs = Math.max(0, Math.round(elapsedMs));
  }
  return diagnostics;
}

/**
 * Latest-failure capture keyed by RPC name. The fetch wrapper records every
 * failed RPC response/throw; the RPC helper take()s the capture for its
 * function right after supabase-js resolves, so the headers survive the
 * flattening postgrest-js does. Non-RPC requests (table reads/writes, the
 * system_logs insert itself) are ignored. A capture older than maxAgeMs is
 * treated as stale and dropped, so a failure nobody consumed cannot be
 * misattributed to a later call.
 */
export function createQueueRpcDiagnosticsCapture({ maxAgeMs = 60_000 } = {}) {
  const byRpc = new Map();
  return {
    record({ url, status, headers, elapsedMs, nowMs = Date.now() } = {}) {
      const diagnostics = buildQueueRpcDiagnostics({ url, status, headers, elapsedMs });
      if (!diagnostics.rpc) return null;
      byRpc.set(diagnostics.rpc, { ...diagnostics, recordedAtMs: nowMs });
      return diagnostics;
    },
    take(rpc, nowMs = Date.now()) {
      const captured = byRpc.get(rpc);
      if (!captured) return null;
      byRpc.delete(rpc);
      if (nowMs - captured.recordedAtMs > maxAgeMs) return null;
      const { recordedAtMs, ...diagnostics } = captured;
      return diagnostics;
    }
  };
}

/** Recovery event for a failure event: webchat_claim_failed -> webchat_claim_recovered. */
export function queueRpcRecoveredEvent(event) {
  return `${String(event).replace(/_failed$/, "")}_recovered`;
}

/**
 * One attempt, plus a single retry after retryMs when the failure is
 * transient. Defects return immediately (retrying a missing RPC only delays
 * the red row). `attempt` is injected so the pacing is unit-testable and so
 * the worker can attach diagnostics to each attempt's result.
 *
 * On retry success the result gains `recoveredFrom` (the absorbed failure's
 * diagnostics + how long the blip lasted) so the caller can log a
 * `<event>_recovered` line; on double failure it gains `attempts: 2` and
 * `previousAttempt` diagnostics, so both cf-rays reach the payload.
 */
export async function runQueueRpcWithTransientRetry(
  attempt,
  { sleep, retryMs = QUEUE_RPC_RETRY_MS, now = Date.now } = {}
) {
  const firstStartedAt = now();
  const first = await attempt();
  if (!first?.error || classifyQueueRpcFailure(first) !== "transient") return first;
  await sleep(retryMs);
  const second = await attempt();
  if (!second?.error) {
    return {
      ...second,
      recoveredFrom: {
        failureCount: 1,
        durationMs: Math.max(0, now() - firstStartedAt),
        diagnostics: pickDiagnostics(first.diagnostics)
      }
    };
  }
  return {
    ...second,
    attempts: 2,
    previousAttempt: pickDiagnostics(first.diagnostics)
  };
}

/**
 * The warn-then-escalate ladder. Returns the log line to emit rather than
 * logging itself, so it stays a pure function of the failures it has seen.
 *
 * `record()` -> `{ level, event, data }`, with the attempt diagnostics
 * (status, rpc, requestUrl, cf-ray, cf-cache-status, server, elapsedMs)
 * flattened into `data` when the result carries them.
 *
 * `clear()` on the RPC's next success returns the recovery summary
 * `{ failureCount, durationMs, diagnostics? }` when temporary failures
 * preceded it -- a streak recorded across polls, a single failure absorbed
 * by the inline retry (`inlineFailureCount`), or both -- and null when the
 * success followed no temporary failure, so steady-state successes stay
 * silent. The caller logs it as queueRpcRecoveredEvent(event) at info.
 */
export function createQueueRpcFailureTracker({ errorAfter = QUEUE_RPC_ERROR_AFTER } = {}) {
  const streaks = new Map();
  return {
    record(event, result, { nonTransientLevel = "error", nowMs = Date.now() } = {}) {
      const error = describeQueueRpcError(result);
      const diagnostics = pickDiagnostics(result?.diagnostics);
      const attemptFields = {};
      if (typeof result?.attempts === "number" && result.attempts > 1) {
        attemptFields.attempts = result.attempts;
      }
      const previousAttempt = pickDiagnostics(result?.previousAttempt);
      if (Object.keys(previousAttempt).length > 0) {
        attemptFields.previousAttempt = previousAttempt;
      }
      if (classifyQueueRpcFailure(result) === "defect") {
        streaks.delete(event);
        return {
          level: nonTransientLevel,
          event,
          data: { error, ...diagnostics, ...attemptFields }
        };
      }
      const prior = streaks.get(event);
      const consecutiveFailures = (prior?.count || 0) + 1;
      streaks.set(event, {
        count: consecutiveFailures,
        firstAtMs: prior?.firstAtMs ?? nowMs
      });
      if (consecutiveFailures >= errorAfter) {
        return {
          level: "error",
          event,
          data: { error, consecutiveFailures, ...diagnostics, ...attemptFields }
        };
      }
      return {
        level: "warn",
        event: `${event}_transient`,
        data: { error, consecutiveFailures, ...diagnostics, ...attemptFields }
      };
    },
    clear(
      event,
      { nowMs = Date.now(), inlineFailureCount = 0, inlineDurationMs, diagnostics } = {}
    ) {
      const streak = streaks.get(event);
      streaks.delete(event);
      const failureCount = (streak?.count || 0) + inlineFailureCount;
      if (failureCount === 0) return null;
      const durationMs = streak
        ? Math.max(0, nowMs - streak.firstAtMs)
        : Math.max(0, Math.round(inlineDurationMs || 0));
      const picked = pickDiagnostics(diagnostics);
      return {
        failureCount,
        durationMs,
        ...(Object.keys(picked).length > 0 ? { diagnostics: picked } : {})
      };
    }
  };
}
