// Type declarations for queue-rpc-errors.mjs (plain-ESM worker module). The
// worker itself runs the .mjs directly under node; these declarations exist so
// the TypeScript test suite (and `tsc --noEmit`) can import the helpers with
// types. Keep in sync with queue-rpc-errors.mjs.

/**
 * Allowlisted diagnostics captured at the fetch layer for one failed queue
 * RPC attempt. Never carries auth headers, query strings, or bodies.
 */
export type QueueRpcDiagnostics = {
  httpStatus?: number;
  rpc?: string;
  requestUrl?: string;
  cfRay?: string;
  cfCacheStatus?: string;
  server?: string;
  elapsedMs?: number;
};

/**
 * The subset of a postgrest-js response the classifier reads. Matches what
 * `supabase.rpc()` resolves to on failure. `diagnostics` / `attempts` /
 * `previousAttempt` are attached by the worker's RPC helper, not supabase-js.
 */
export type QueueRpcResult = {
  error?: { message?: string; code?: string | null } | string | null;
  status?: number;
  statusText?: string;
  diagnostics?: QueueRpcDiagnostics;
  attempts?: number;
  previousAttempt?: QueueRpcDiagnostics;
  recoveredFrom?: {
    failureCount: number;
    durationMs: number;
    diagnostics: QueueRpcDiagnostics;
  };
} | null | undefined;

export const QUEUE_RPC_RETRY_MS: number;

export const QUEUE_RPC_ERROR_AFTER: number;

export function isTransientRpcError(message: unknown): boolean;

export function describeQueueRpcError(result: QueueRpcResult): string;

export function classifyQueueRpcFailure(result: QueueRpcResult): "transient" | "defect";

export function queueRpcNameFromUrl(url: unknown): string | null;

export function buildQueueRpcDiagnostics(input?: {
  url?: unknown;
  status?: number;
  headers?:
    | { get(name: string): string | null }
    | Record<string, string | undefined>
    | null;
  elapsedMs?: number;
}): QueueRpcDiagnostics;

export function createQueueRpcDiagnosticsCapture(opts?: { maxAgeMs?: number }): {
  record(input: {
    url?: unknown;
    status?: number;
    headers?:
      | { get(name: string): string | null }
      | Record<string, string | undefined>
      | null;
    elapsedMs?: number;
    nowMs?: number;
  }): QueueRpcDiagnostics | null;
  take(rpc: string, nowMs?: number): QueueRpcDiagnostics | null;
};

export function queueRpcRecoveredEvent(event: string): string;

export function runQueueRpcWithTransientRetry<T extends QueueRpcResult>(
  attempt: () => Promise<T>,
  opts: { sleep: (ms: number) => Promise<unknown>; retryMs?: number; now?: () => number }
): Promise<
  T & {
    diagnostics?: QueueRpcDiagnostics;
    recoveredFrom?: {
      failureCount: number;
      durationMs: number;
      diagnostics: QueueRpcDiagnostics;
    };
    attempts?: number;
    previousAttempt?: QueueRpcDiagnostics;
  }
>;

export function createQueueRpcFailureTracker(opts?: { errorAfter?: number }): {
  record(
    event: string,
    result: QueueRpcResult,
    opts?: { nonTransientLevel?: string; nowMs?: number }
  ): {
    level: string;
    event: string;
    data: {
      error: string;
      consecutiveFailures?: number;
      attempts?: number;
      previousAttempt?: QueueRpcDiagnostics;
    } & QueueRpcDiagnostics;
  };
  clear(
    event: string,
    opts?: {
      nowMs?: number;
      inlineFailureCount?: number;
      inlineDurationMs?: number;
      diagnostics?: QueueRpcDiagnostics;
    }
  ): {
    failureCount: number;
    durationMs: number;
    diagnostics?: QueueRpcDiagnostics;
  } | null;
};
