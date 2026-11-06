/**
 * Per-business calendar circuit breaker.
 *
 * Repeated provider failures open the breaker. Bulk and drip runs then
 * wait together, with jitter so they do not all retry on the same tick.
 * Lead, referral, and inbound runs are not given that backoff. They keep
 * the existing precheck and the handoff the live path already uses.
 *
 * The decision functions are pure. The row lives in calendar_circuit_breakers.
 * The Node precheck records provider outcomes. The worker records its own
 * precheck timeout, because that abort never reaches the Node recorder.
 */

const CIRCUIT_FAILURES_TO_OPEN = 3;
/** Longer than the 5 minute snapshot TTL cap, so one calendar can fail across refreshes. */
const CIRCUIT_WINDOW_MS = 30 * 60 * 1000;
const CIRCUIT_OPEN_MS = 5 * 60 * 1000;
const CIRCUIT_JITTER_MS = 45 * 1000;

const BULK_CHANNELS = new Set(["contact_created", "tag_changed", "birthday", "schedule"]);

export type CircuitState = "closed" | "open" | "half_open";

export type CircuitView = {
  state: CircuitState;
  failureCount: number;
  windowStartedAtMs: number | null;
  openUntilMs: number | null;
  probeId: string | null;
  probeUntilMs: number | null;
  /** The calendar key whose failures this count is about. */
  failingKey: string | null;
};

export type CircuitFailureOptions = {
  failuresToOpen?: number;
  windowMs?: number;
  openMs?: number;
};

export function emptyCircuit(): CircuitView {
  return {
    state: "closed",
    failureCount: 0,
    windowStartedAtMs: null,
    openUntilMs: null,
    probeId: null,
    probeUntilMs: null,
    failingKey: null
  };
}

/** Bulk/drip waits out an open breaker. Everything else is live. */
export function calendarRunClass(input: { channel: string | null; drip: boolean }): "bulk" | "live" {
  if (input.drip) return "bulk";
  if (input.channel && BULK_CHANNELS.has(input.channel)) return "bulk";
  return "live";
}

/** Stable spread so a cohort does not wake on one tick. */
function circuitJitterMs(runId: string, spanMs: number): number {
  if (!Number.isFinite(spanMs) || spanMs <= 0) return 0;
  let hash = 0;
  for (let i = 0; i < runId.length; i += 1) {
    hash = (hash * 33 + runId.charCodeAt(i)) >>> 0;
  }
  return hash % Math.floor(spanMs);
}

function ms(value: unknown): number | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function circuitViewFromRow(data: unknown): CircuitView | null {
  if (!data || typeof data !== "object") return null;
  const row = data as Record<string, unknown>;
  const state = row.state === "open" || row.state === "half_open" ? row.state : "closed";
  const count = row.failure_count;
  const failureCount = typeof count === "number" && Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  return {
    state,
    failureCount,
    windowStartedAtMs: ms(row.window_started_at),
    openUntilMs: ms(row.open_until),
    probeId: typeof row.probe_id === "string" && row.probe_id.length > 0 ? row.probe_id : null,
    probeUntilMs: ms(row.probe_until),
    failingKey: typeof row.failing_key === "string" && row.failing_key.length > 0 ? row.failing_key : null
  };
}

export function noteCircuitFailure(
  row: CircuitView,
  nowMs: number,
  calendarKey: string,
  opts: CircuitFailureOptions = {}
): { row: CircuitView; opened: boolean; changed: boolean } {
  const failuresToOpen = opts.failuresToOpen ?? CIRCUIT_FAILURES_TO_OPEN;
  const windowMs = opts.windowMs ?? CIRCUIT_WINDOW_MS;
  const openMs = opts.openMs ?? CIRCUIT_OPEN_MS;
  const openHasLapsed =
    row.state === "open" && (row.openUntilMs === null || row.openUntilMs <= nowMs);
  if (row.state === "half_open" || openHasLapsed) {
    return {
      opened: true,
      row: {
        state: "open",
        failureCount: failuresToOpen,
        windowStartedAtMs: nowMs,
        openUntilMs: nowMs + openMs,
        probeId: null,
        probeUntilMs: null,
        failingKey: calendarKey
      },
      changed: true
    };
  }
  if (row.state === "open") {
    return { row, opened: false, changed: false };
  }
  let failureCount = 1;
  let windowStartedAtMs = nowMs;
  const started = row.windowStartedAtMs;
  const inWindow = started !== null && nowMs - started < windowMs;
  // Another calendar must not add to this streak and must not wipe it.
  // A success on that other calendar already leaves the row alone.
  if (inWindow && row.failingKey !== null && row.failingKey !== calendarKey) {
    return { row, opened: false, changed: false };
  }
  if (inWindow) {
    failureCount = row.failureCount + 1;
    windowStartedAtMs = started;
  }
  if (failureCount >= failuresToOpen) {
    return {
      opened: true,
      row: {
        state: "open",
        failureCount,
        windowStartedAtMs,
        openUntilMs: nowMs + openMs,
        probeId: null,
        probeUntilMs: null,
        failingKey: calendarKey
      },
      changed: true
    };
  }
  return {
    opened: false,
    changed: true,
    row: {
      state: "closed",
      failureCount,
      windowStartedAtMs,
      openUntilMs: null,
      probeId: null,
      probeUntilMs: null,
      failingKey: calendarKey
    }
  };
}

/**
 * While the breaker is closed or still open, a success clears the streak
 * only for the key that was failing. A healthy calendar must not wipe
 * failures recorded for a different one, and must not end the open window
 * early. A half-open probe closes only when the failing key itself
 * succeeds. Another calendar in that same check must not close it first.
 * If the probe ends and the row is still half-open, the failing calendar
 * was not read, and that finish closes it.
 */
export function noteCircuitSuccess(
  row: CircuitView,
  calendarKey: string
): { row: CircuitView; closed: boolean; changed: boolean } {
  const sameKey = row.failingKey === null || row.failingKey === calendarKey;
  if ((row.state === "open" || row.state === "half_open") && sameKey) {
    return { closed: true, changed: true, row: emptyCircuit() };
  }
  if (row.state === "open" || row.state === "half_open") {
    return { row, closed: false, changed: false };
  }
  if (row.failingKey !== null && row.failingKey !== calendarKey) {
    return { row, closed: false, changed: false };
  }
  if (row.failureCount === 0 && row.failingKey === null) {
    return { row, closed: false, changed: false };
  }
  return { closed: false, changed: true, row: emptyCircuit() };
}

/** Close a probe that is still half-open after every calendar in the check was read. */
export function noteProbeFinished(row: CircuitView): { row: CircuitView; closed: boolean; changed: boolean } {
  if (row.state !== "half_open") return { row, closed: false, changed: false };
  return { closed: true, changed: true, row: emptyCircuit() };
}

export type BulkCircuitDecision =
  | { action: "proceed" }
  | { action: "backoff"; resumeAtMs: number }
  | { action: "probe" };

/**
 * What a bulk or drip run should do. Live runs do not call this.
 * An open breaker waits until open_until plus jitter. After that, one
 * probe is allowed. The run that already owns the half-open probe is
 * told to probe again, so a retry still refreshes instead of reading cache.
 */
export function bulkCircuitDecision(
  row: CircuitView | null,
  runId: string,
  nowMs: number,
  jitterSpanMs = CIRCUIT_JITTER_MS
): BulkCircuitDecision {
  if (!row || row.state === "closed") return { action: "proceed" };
  if (row.state === "open") {
    if (row.openUntilMs === null || row.openUntilMs <= nowMs) return { action: "probe" };
    return { action: "backoff", resumeAtMs: row.openUntilMs + circuitJitterMs(runId, jitterSpanMs) };
  }
  if (row.probeId === runId) return { action: "probe" };
  if (row.probeUntilMs !== null && row.probeUntilMs > nowMs) {
    const span = Math.min(jitterSpanMs, 5_000);
    return { action: "backoff", resumeAtMs: row.probeUntilMs + circuitJitterMs(runId, span) };
  }
  return { action: "probe" };
}

/**
 * Worker-side precheck timeouts share one key when no calendar is already
 * failing. Three of them inside the window open the breaker. A timeout
 * while some other key is already failing counts toward that key, so it
 * does not hide the calendar that was already in trouble.
 */
export const WORKER_PRECHECK_TIMEOUT_KEY = "precheck:worker-timeout";

export function noteWorkerPrecheckTimeout(
  row: CircuitView,
  nowMs: number
): { row: CircuitView; opened: boolean; changed: boolean } {
  // An open window and a half-open probe belong to the run that is already
  // waiting or probing. A timeout must not replace that row.
  if (row.state === "open" || row.state === "half_open") {
    return { row, opened: false, changed: false };
  }
  const key = row.failingKey ?? WORKER_PRECHECK_TIMEOUT_KEY;
  return noteCircuitFailure(row, nowMs, key);
}

export type CircuitRpcArgs = {
  p_business_id: string;
  p_op: "timeout" | "failure" | "success" | "probe_finish";
  p_calendar_key: string;
  p_now: string;
};

export type CircuitRpcDb = {
  rpc: (
    fn: "record_calendar_circuit",
    args: CircuitRpcArgs
  ) => PromiseLike<{ data: unknown; error: { message: string } | null }>;
};

export type CircuitRpcView = {
  changed: boolean;
  opened: boolean;
  closed: boolean;
  failureCount: number;
  /** ISO timestamp, or null when the breaker is not open. */
  openUntil: string | null;
};

/** Reads the jsonb from record_calendar_circuit. Junk becomes a no-op. */
export function circuitRpcView(data: unknown): CircuitRpcView {
  if (!data || typeof data !== "object") {
    return { changed: false, opened: false, closed: false, failureCount: 0, openUntil: null };
  }
  const row = data as Record<string, unknown>;
  const count = row.failure_count;
  return {
    changed: row.changed === true,
    opened: row.opened === true,
    closed: row.closed === true,
    failureCount: typeof count === "number" && Number.isFinite(count) ? count : 0,
    openUntil: typeof row.open_until === "string" && row.open_until.length > 0 ? row.open_until : null
  };
}

export type WorkerTimeoutRecord = {
  opened: boolean;
  error: string | null;
  openUntil: string | null;
  failureCount: number;
};

/**
 * Count one worker-side precheck timeout through the locked SQL function.
 * Never throws: a bookkeeping failure must not replace the hold.
 */
export async function recordWorkerPrecheckTimeout(
  db: CircuitRpcDb,
  businessId: string,
  nowMs: number
): Promise<WorkerTimeoutRecord> {
  const quiet = { opened: false, error: null, openUntil: null, failureCount: 0 };
  try {
    const { data, error } = await db.rpc("record_calendar_circuit", {
      p_business_id: businessId,
      p_op: "timeout",
      p_calendar_key: WORKER_PRECHECK_TIMEOUT_KEY,
      p_now: new Date(nowMs).toISOString()
    });
    if (error) return { ...quiet, error: error.message };
    const view = circuitRpcView(data);
    return {
      opened: view.opened,
      error: null,
      openUntil: view.openUntil,
      failureCount: view.failureCount
    };
  } catch (err) {
    return {
      ...quiet,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

/**
 * After the precheck fetch. A timeout is recorded under the row lock.
 * The open log is started and not awaited, so the hold is not stuck on it.
 */
export async function afterBookingPrecheckFetch(input: {
  read: { kind: string; cause?: string };
  recordTimeout: () => Promise<WorkerTimeoutRecord>;
  onOpened: (recorded: WorkerTimeoutRecord) => Promise<void>;
}): Promise<void> {
  if (input.read.kind !== "unread" || input.read.cause !== "timeout") return;
  let recorded: WorkerTimeoutRecord;
  try {
    recorded = await input.recordTimeout();
  } catch (err) {
    console.error(
      "booking precheck timeout circuit record failed",
      err instanceof Error ? err.message : String(err)
    );
    return;
  }
  if (recorded.error) {
    console.error("booking precheck timeout circuit record failed", recorded.error);
    return;
  }
  if (!recorded.opened) return;
  void input.onOpened(recorded);
}
