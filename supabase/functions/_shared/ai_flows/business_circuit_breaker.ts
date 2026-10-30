/**
 * Per-business circuit breaker for the central ai-flow-worker.
 *
 * When one business's runs keep failing terminally (the worker's failRun
 * path: permanent failures plus runs dead-lettered after the retry
 * budget), the scheduler stops claiming new runs for that business for
 * a cooldown, then lets a trial through before fully resuming. Transient
 * requeues are deliberately NOT counted: a single flaky run retrying is
 * the existing failure model's job, and only terminal failures, with no
 * successful run in between, are evidence that the business itself is
 * broken (bad credentials, a deleted flow, a dead provider).
 *
 * State machine per business:
 *   closed: claims allowed. Each terminal failure adds one consecutive
 *     failure; reaching the threshold trips the breaker to open.
 *   open: claims refused until the cooldown elapses. Failures recorded
 *     while open (in-flight runs from before the trip) do NOT extend
 *     the cooldown: the cooldown is fixed from the trip, so the breaker
 *     always recovers on schedule. Successes recorded while open are
 *     likewise ignored: only a trial may close the breaker.
 *   halfOpen (trial): entered when the cooldown elapses and the next
 *     claim is allowed. This is a probation window, not a single-flight
 *     gate: scheduler runs park for hours or days (waits, approvals),
 *     so holding every other run hostage to one parked trial would
 *     wedge the business. In probation, the next terminal failure
 *     re-trips immediately, and the next run that completes closes the
 *     breaker fully.
 *
 * Scope guarantees:
 *   - State is keyed by exact business id. One business tripping never
 *     affects another business's claims.
 *   - The breaker never blocks other businesses, and it never changes
 *     claim ordering: it is applied after the claim (the PR 3 priority
 *     lane and bulk cap still rank and lease in SQL), by requeueing a
 *     tripped business's claimed runs without executing them and
 *     without burning an attempt, exactly like the paused-business
 *     deferral. A tripped breaker therefore means no execution for
 *     that business regardless of priority; it does not reorder anyone.
 *   - Observability is the status() snapshot: state, consecutive
 *     failures, and the instant the cooldown ends (null unless open).
 *     The worker also logs every skipped run and reports a skipped
 *     count in its tick response.
 *
 * Production state lives in the public.ai_flow_business_breakers table
 * (see the PR 4 replacement migration), written only through the
 * aiflow_breaker_claim and aiflow_breaker_record security-definer RPCs,
 * which implement exactly this state machine atomically. The in-memory
 * implementation below is the reference model for that SQL: unit tests
 * prove the transitions here, and the worker-integration suite proves
 * the RPCs. Do not change one without changing the other.
 *
 * Transient requeues count toward the trip, not just terminal failures:
 * a business whose runs keep retrying on calendar timeouts or provider
 * 5xx responses is broken in exactly the way the breaker exists to stop
 * hammering, even though no run has failed terminally yet. Ordinary
 * step-logic failures (bad data, a 4xx, a flow error) are classified
 * out by isExternalDependencyError and never count.
 */

/** Default consecutive terminal failures that trip the breaker. */
export const BREAKER_FAILURE_THRESHOLD_DEFAULT = 5;
/** Default cooldown before a tripped business gets a trial. */
export const BREAKER_COOLDOWN_MS_DEFAULT = 15 * 60 * 1000;

export type BreakerState = "closed" | "open" | "halfOpen";

export type BreakerStatus = {
  state: BreakerState;
  consecutiveFailures: number;
  /** Epoch ms when an open breaker becomes triable, null unless open. */
  openUntilMs: number | null;
};

/**
 * Resolve the failure threshold from an env var value. Missing,
 * non-numeric, or below-one values fall back (a threshold below one
 * would trip on the first failure, which is never what an operator
 * configuring this wants; the floor is one, not zero).
 */
export function resolveBreakerFailureThreshold(
  raw: string | undefined,
  fallback: number = BREAKER_FAILURE_THRESHOLD_DEFAULT
): number {
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.floor(parsed);
}

/**
 * Resolve the cooldown from an env var value. Missing, non-numeric, or
 * negative values fall back; zero is allowed and means a tripped
 * breaker is triable on the very next claim.
 */
export function resolveBreakerCooldownMs(
  raw: string | undefined,
  fallbackMs: number = BREAKER_COOLDOWN_MS_DEFAULT
): number {
  if (raw === undefined) return fallbackMs;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallbackMs;
  return Math.floor(parsed);
}

/**
 * Whether a thrown run error is an external dependency failure: a
 * timeout or a 5xx response from a calendar or provider call. These are
 * the requeues that count toward the breaker trip. Everything else is
 * ordinary step logic and returns false:
 *   - thrown objects carrying an HTTP status in the 500-599 range;
 *   - messages naming a timeout (TimeoutError, AbortError, "timed out",
 *     ETIMEDOUT, a 524) or a server-side failure (a 5xx status, "bad
 *     gateway", "service unavailable", "gateway timeout", "server
 *     error", "temporarily unavailable");
 *   - a 429 rate limit is deliberately NOT counted: throttling is a
 *     pacing signal for one caller, not evidence the business is
 *     broken, and the existing per-run backoff already handles it.
 * A 4xx, a validation or flow error, and a message with no transient
 * signal all return false.
 */
export function isExternalDependencyError(error: unknown): boolean {
  if (error !== null && typeof error === "object") {
    const record = error as Record<string, unknown>;
    for (const key of ["status", "statusCode", "httpStatus"]) {
      const value = record[key];
      if (typeof value === "number" && value >= 500 && value <= 599) return true;
    }
    const name = record["name"];
    if (name === "TimeoutError" || name === "AbortError") return true;
  }
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (!message) return false;
  if (/\b(5\d\d)\b/.test(message)) return true;
  const lower = message.toLowerCase();
  return (
    lower.includes("timed out") ||
    lower.includes("timeout") ||
    lower.includes("etimedout") ||
    lower.includes("bad gateway") ||
    lower.includes("service unavailable") ||
    lower.includes("gateway timeout") ||
    lower.includes("server error") ||
    lower.includes("temporarily unavailable")
  );
}

/**
 * Undo one claim's attempt_count bump. claim_ai_flow_runs increments
 * attempt_count when it leases a run, so a requeue that skips a run
 * because of the breaker must give that increment back, or repeated
 * skips drain the run's attempt budget without the run ever executing.
 * Floored at zero: a skip never drives the count negative.
 */
export function undoClaimAttemptCount(attemptCount: number): number {
  return Math.max(0, attemptCount - 1);
}

export type BusinessCircuitBreaker = {
  /**
   * Whether this business may claim right now. Transitions an expired
   * open breaker to halfOpen (trial) as a side effect; otherwise pure
   * for closed and halfOpen, and refusing for open.
   */
  claimAllowed(businessId: string, nowMs: number): boolean;
  /** A run completed: closes the breaker from closed or halfOpen, ignored while open. */
  recordSuccess(businessId: string): void;
  /** A run failed terminally: counts toward the threshold, trips, or re-trips from halfOpen. */
  recordFailure(businessId: string, nowMs: number): void;
  /**
   * A run was requeued after an external dependency error (see
   * isExternalDependencyError): counts exactly like a terminal failure,
   * so repeated transient requeues trip the breaker. Callers must
   * classify first; this method trusts its caller.
   */
  recordTransientRequeue(businessId: string, nowMs: number): void;
  /**
   * The observable snapshot for this business. Reports the effective
   * state (an expired open breaker reads as halfOpen, triable) without
   * mutating stored state; only claimAllowed performs the transition.
   */
  status(businessId: string, nowMs: number): BreakerStatus;
};

type BreakerEntry = {
  state: BreakerState;
  consecutiveFailures: number;
  openUntilMs: number | null;
};

export function createBusinessCircuitBreaker(opts: {
  failureThreshold: number;
  cooldownMs: number;
}): BusinessCircuitBreaker {
  const failureThreshold =
    Number.isFinite(opts.failureThreshold) && opts.failureThreshold >= 1
      ? Math.floor(opts.failureThreshold)
      : BREAKER_FAILURE_THRESHOLD_DEFAULT;
  const cooldownMs =
    Number.isFinite(opts.cooldownMs) && opts.cooldownMs >= 0
      ? Math.floor(opts.cooldownMs)
      : BREAKER_COOLDOWN_MS_DEFAULT;
  const entries = new Map<string, BreakerEntry>();

  function entryFor(businessId: string): BreakerEntry {
    let entry = entries.get(businessId);
    if (!entry) {
      entry = { state: "closed", consecutiveFailures: 0, openUntilMs: null };
      entries.set(businessId, entry);
    }
    return entry;
  }

  return {
    claimAllowed(businessId, nowMs) {
      const entry = entryFor(businessId);
      if (entry.state === "closed" || entry.state === "halfOpen") return true;
      if (entry.openUntilMs !== null && nowMs >= entry.openUntilMs) {
        entry.state = "halfOpen";
        entry.openUntilMs = null;
        return true;
      }
      return false;
    },
    recordSuccess(businessId) {
      const entry = entryFor(businessId);
      if (entry.state === "open") return;
      entry.state = "closed";
      entry.consecutiveFailures = 0;
      entry.openUntilMs = null;
    },
    recordFailure(businessId, nowMs) {
      const entry = entryFor(businessId);
      if (entry.state === "open") return;
      if (entry.state === "halfOpen") {
        entry.state = "open";
        entry.consecutiveFailures = failureThreshold;
        entry.openUntilMs = nowMs + cooldownMs;
        return;
      }
      entry.consecutiveFailures += 1;
      if (entry.consecutiveFailures >= failureThreshold) {
        entry.state = "open";
        entry.openUntilMs = nowMs + cooldownMs;
      }
    },
    recordTransientRequeue(businessId, nowMs) {
      // Same transition as a terminal failure: the business is broken
      // whether its runs fail outright or keep retrying against a dead
      // dependency. Success still resets, so a recovery clears the count.
      const entry = entryFor(businessId);
      if (entry.state === "open") return;
      if (entry.state === "halfOpen") {
        entry.state = "open";
        entry.consecutiveFailures = failureThreshold;
        entry.openUntilMs = nowMs + cooldownMs;
        return;
      }
      entry.consecutiveFailures += 1;
      if (entry.consecutiveFailures >= failureThreshold) {
        entry.state = "open";
        entry.openUntilMs = nowMs + cooldownMs;
      }
    },
    status(businessId, nowMs) {
      const entry = entryFor(businessId);
      if (
        entry.state === "open" &&
        entry.openUntilMs !== null &&
        nowMs >= entry.openUntilMs
      ) {
        return {
          state: "halfOpen",
          consecutiveFailures: entry.consecutiveFailures,
          openUntilMs: null
        };
      }
      return {
        state: entry.state,
        consecutiveFailures: entry.consecutiveFailures,
        openUntilMs: entry.state === "open" ? entry.openUntilMs : null
      };
    }
  };
}
