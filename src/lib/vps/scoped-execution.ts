/**
 * Scoped per-business execution API: lease, heartbeat, complete, fail.
 *
 * Central-side only. A VPS worker calls the route in
 * src/app/api/internal/vps-execution/route.ts with its own business's
 * vps_gateway_tokens credential (see src/lib/db/vps-gateway-tokens.ts:
 * per-business, SHA-256 indexed, revocable). It never calls the queue
 * tables directly and never holds a platform secret, and this module
 * never returns a platform secret to a caller.
 *
 * Auth rule, stricter than the shared gatewayBusinessGuard used by the
 * voice-tool adapters: ONLY a per-business token row authorizes this API.
 * The shared ROWBOAT_GATEWAY_TOKEN, the Supabase service-role key, the
 * internal cron secret, and any other unscoped credential are rejected
 * outright, even though the older adapters still accept the shared token
 * as a platform-internal fallback. A revoked token resolves to nothing
 * (resolveGatewayTokenBinding filters revoked_at), so it stops working.
 * A token for business A never authorizes business B: the binding's
 * business id must equal the business id in the request body. Note that
 * a pending token also authorizes: the resolver filters only revoked
 * rows, so a token minted but not yet confirmed on the box still
 * resolves, which is what lets a fresh box call home during rotation.
 *
 * State lives in public.vps_execution_leases (migration
 * 20261030011204_vps_execution_leases.sql) and every state change runs
 * inside one SQL RPC, never as a read followed by a write from this
 * process. That is the whole atomicity story: the route never decides
 * from a row it read a moment ago, so there is no window for a second
 * worker, a heartbeat, or an expiry to slip between the check and the
 * write. The RPCs are:
 *
 * - lease_ai_flow_run: lease plus claim in one RPC. It claims through
 *   claim_ai_flow_runs, the same claim path the central worker uses, so
 *   the priority lane and the per-business bulk cap apply to VPS leases
 *   exactly as they apply centrally, and a token can never lease an
 *   arbitrary UUID: claim only ever returns a queued run of the caller's
 *   own business. The lease row is written in the same transaction, so
 *   lease and claim cannot diverge.
 * - heartbeat_vps_execution_lease: conditional refresh requiring a live
 *   lease (active status, expiry in the future, matching worker_id).
 *   Nothing matches for an expired, completed, or foreign lease, and the
 *   route maps that to a 409. A successful heartbeat also refreshes the
 *   run claimed_at, so reclaim_stale_ai_flow_runs cannot fire on a
 *   healthy VPS execution. Lazy expiry is a single statement that only
 *   matches rows whose expiry already passed, so it cannot expire a
 *   lease a heartbeat just refreshed: whichever statement commits first
 *   wins cleanly, and there is no read-then-write gap between them.
 * - complete_vps_execution_lease: idempotent. Repeating it for the same
 *   run returns success with alreadyDone true and the original
 *   completed lease, applying no side effect twice.
 * - fail_vps_execution_lease: terminal. A failed run is never claimable
 *   again, so it cannot be re-leased forever, and a queued run that
 *   already used its max_attempts is flipped to failed by the lease RPC
 *   instead of being leased.
 *
 * An expired lease hands the run back without double execution: expiry
 * flips the run from running back to queued in the same transaction, and
 * after that the old worker's heartbeat, complete, and fail all return a
 * conflict, so the old worker cannot acknowledge work that was already
 * handed back. reclaim_stale_ai_flow_runs (15 minutes) stays the backstop
 * for a run whose worker died without any later API operation ever
 * triggering lazy expiry. The bound this does not give is exactly-once
 * side effects: a worker that already sent an SMS and then loses its
 * lease sees its late complete rejected, and the reclaimed run may
 * perform that side effect again. Workers must treat a conflict on
 * complete as "stop, the run was reclaimed", never as "retry the work".
 *
 * Rollout: vps_execution_rollout gates new leases per business, default
 * off (no row means off). Turning a business off stops new leases but
 * never strands in-flight work: heartbeat, complete, and fail do not
 * check the flag.
 *
 * Lease duration: VPS_EXECUTION_LEASE_MS, default 5 minutes. That matches
 * the 5 minute stale threshold in src/lib/vps/worker-heartbeat.ts (workers
 * report every 60s), so a worker heartbeating on its normal cadence never
 * loses a lease, while a dead worker frees its run within one window.
 *
 * This is the API only. No VPS executor lives here (that is PR 6), and no
 * file under vps/ is touched. There is deliberately no separate claim
 * operation anymore: the original draft's lease-then-claim split let a
 * lease exist without a claim and a claim race a lease, so the rework
 * merged them into the single lease RPC above.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { extractBearerToken } from "@/lib/rowboat/gateway-token";
import { resolveGatewayTokenBinding } from "@/lib/db/vps-gateway-tokens";
import { timingSafeEqualUtf8 } from "@/lib/timing-safe-utf8";

/** Default lease window in milliseconds (5 minutes). */
export const DEFAULT_LEASE_MS = 5 * 60 * 1000;

/**
 * Lease duration in milliseconds, from VPS_EXECUTION_LEASE_MS when it
 * parses to a positive integer, otherwise the default. Read per call so
 * a deploy-time env change takes effect without a code change.
 */
export function leaseDurationMs(): number {
  const raw = process.env.VPS_EXECUTION_LEASE_MS?.trim() ?? "";
  if (raw === "") return DEFAULT_LEASE_MS;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) return DEFAULT_LEASE_MS;
  return parsed;
}

export type LeaseStatus = "leased" | "claimed" | "completed" | "failed" | "expired";

export type ExecutionLease = {
  id: string;
  businessId: string;
  runId: string;
  runKind: string;
  workerId: string | null;
  status: LeaseStatus;
  leasedAt: string;
  leaseExpiresAt: string;
  claimedAt: string | null;
  lastHeartbeatAt: string | null;
  completedAt: string | null;
  failedAt: string | null;
  failureReason: string | null;
};

export type ExecutionRun = {
  id: string;
  status: string;
  attemptCount: number;
  maxAttempts: number;
};

export type ExecutionOperation = "lease" | "heartbeat" | "complete" | "fail";

export type ExecutionInput = {
  businessId: string;
  runId?: string;
  runKind: string;
  workerId: string;
  failureReason?: string;
};

export type ExecutionResult = {
  lease: ExecutionLease | null;
  run: ExecutionRun | null;
  /** True when this call replayed an existing completion or failure. */
  alreadyDone?: boolean;
  /** True only for lease: a lease row was written for a claimed run. */
  leased?: boolean;
  /** Machine-readable reason when leased is false (no_queued_runs and friends). */
  reason?: string;
  /** The conflicting active lease, when the RPC rejected a duplicate. */
  existingLease?: ExecutionLease | null;
};

/** Lease-state error, with the HTTP status the route maps it to. */
export class ScopedExecutionError extends Error {
  constructor(
    public code: string,
    message: string,
    public status: number,
    public data?: Record<string, unknown>
  ) {
    super(message);
    this.name = "ScopedExecutionError";
  }
}

function conflict(code: string, message: string, data?: Record<string, unknown>): ScopedExecutionError {
  return new ScopedExecutionError(code, message, 409, data);
}

/* ------------------------------------------------------------------ */
/* Database adapter: the only surface the core needs from Supabase.   */
/* The route supplies the service-role adapter; tests supply a fake.   */
/* ------------------------------------------------------------------ */

export type ScopedExecutionDb = {
  rpc(
    name: string,
    args: Record<string, unknown>
  ): Promise<{ data: unknown; error: { message: string } | null }>;
};

/** Supabase-backed adapter for the route. Service-role client, central side only. */
export function createSupabaseScopedExecutionDb(
  client?: Awaited<ReturnType<typeof createSupabaseServiceClient>>
): ScopedExecutionDb {
  const getClient = async () => client ?? (await createSupabaseServiceClient());
  return {
    async rpc(name, args) {
      const db = await getClient();
      const { data, error } = await db.rpc(name, args);
      return { data, error: error ? { message: error.message } : null };
    }
  };
}

type LeaseRow = {
  id: string;
  business_id: string;
  run_id: string;
  run_kind: string;
  worker_id: string | null;
  status: LeaseStatus;
  leased_at: string;
  lease_expires_at: string;
  claimed_at: string | null;
  last_heartbeat_at: string | null;
  completed_at: string | null;
  failed_at: string | null;
  failure_reason: string | null;
};

function toLease(row: LeaseRow): ExecutionLease {
  return {
    id: row.id,
    businessId: row.business_id,
    runId: row.run_id,
    runKind: row.run_kind,
    workerId: row.worker_id,
    status: row.status,
    leasedAt: row.leased_at,
    leaseExpiresAt: row.lease_expires_at,
    claimedAt: row.claimed_at,
    lastHeartbeatAt: row.last_heartbeat_at,
    completedAt: row.completed_at,
    failedAt: row.failed_at,
    failureReason: row.failure_reason
  };
}

function toRun(row: {
  id: string;
  status: string;
  attempt_count: number;
  max_attempts: number;
}): ExecutionRun {
  return {
    id: row.id,
    status: row.status,
    attemptCount: row.attempt_count,
    maxAttempts: row.max_attempts
  };
}

type RpcJson = {
  leased?: boolean;
  ok?: boolean;
  reason?: string;
  alreadyDone?: boolean;
  lease?: LeaseRow | null;
  run?: {
    id: string;
    status: string;
    attempt_count: number;
    max_attempts: number;
  } | null;
  existing_lease?: LeaseRow | null;
};

async function callRpc(
  db: ScopedExecutionDb,
  name: string,
  args: Record<string, unknown>
): Promise<RpcJson> {
  const { data, error } = await db.rpc(name, args);
  if (error) throw new Error(`${name}: ${error.message}`);
  if (!data || typeof data !== "object") throw new Error(`${name}: unexpected RPC result`);
  return data as RpcJson;
}

function leaseSeconds(leaseMs: number): number {
  return Math.max(30, Math.floor(leaseMs / 1000));
}

export async function executeScopedOperation(
  db: ScopedExecutionDb,
  operation: ExecutionOperation,
  input: ExecutionInput,
  leaseMs: number = leaseDurationMs()
): Promise<ExecutionResult> {
  if (operation === "lease") {
    if (input.runId) {
      throw new ScopedExecutionError(
        "VALIDATION_ERROR",
        "lease takes no runId; it claims the next queued run for the business",
        400
      );
    }
    const result = await callRpc(db, "lease_ai_flow_run", {
      p_business_id: input.businessId,
      p_worker_id: input.workerId,
      p_lease_seconds: leaseSeconds(leaseMs)
    });
    if (!result.leased) {
      if (result.reason === "rollout_disabled") {
        throw new ScopedExecutionError(
          "FORBIDDEN",
          "Scoped execution is not enabled for this business",
          403
        );
      }
      if (result.reason === "duplicate_lease") {
        throw conflict("DUPLICATE_LEASE", "An active lease already exists for this run", {
          existingLease: result.existing_lease ? toLease(result.existing_lease) : null
        });
      }
      return {
        lease: null,
        run: result.run ? toRun(result.run) : null,
        leased: false,
        reason: result.reason ?? "no_queued_runs"
      };
    }
    return {
      lease: result.lease ? toLease(result.lease) : null,
      run: result.run ? toRun(result.run) : null,
      leased: true
    };
  }

  if (!input.runId) {
    throw new ScopedExecutionError(
      "VALIDATION_ERROR",
      `${operation} requires runId`,
      400
    );
  }
  const runId = input.runId;
  if (operation === "heartbeat") {
    const result = await callRpc(db, "heartbeat_vps_execution_lease", {
      p_business_id: input.businessId,
      p_run_id: runId,
      p_worker_id: input.workerId,
      p_lease_seconds: leaseSeconds(leaseMs)
    });
    if (!result.ok) {
      throw conflict("NO_LEASE", "No live lease for this run; heartbeat cannot refresh an expired lease");
    }
    return { lease: result.lease ? toLease(result.lease) : null, run: null };
  }
  if (operation === "complete") {
    const result = await callRpc(db, "complete_vps_execution_lease", {
      p_business_id: input.businessId,
      p_run_id: runId,
      p_worker_id: input.workerId
    });
    if (!result.ok) {
      throw conflict("NO_LEASE", "No live lease for this run; cannot complete it");
    }
    return {
      lease: result.lease ? toLease(result.lease) : null,
      run: result.run ? toRun(result.run) : null,
      alreadyDone: result.alreadyDone ?? false
    };
  }
  const result = await callRpc(db, "fail_vps_execution_lease", {
    p_business_id: input.businessId,
    p_run_id: runId,
    p_worker_id: input.workerId,
    p_failure_reason: input.failureReason ?? "unspecified"
  });
  if (!result.ok) {
    throw conflict("NO_LEASE", "No live lease for this run; cannot fail it");
  }
  return {
    lease: result.lease ? toLease(result.lease) : null,
    run: null,
    alreadyDone: result.alreadyDone ?? false
  };
}

/* ------------------------------------------------------------------ */
/* Authentication: per-business token only, never a platform secret.  */
/* ------------------------------------------------------------------ */

/**
 * Env names whose values are platform credentials and must never
 * authorize this API, even if one of them were presented as a bearer.
 * The check runs before token resolution, so a platform key that also
 * happened to match a token row could not slip through either path.
 */
export const PLATFORM_CREDENTIAL_ENV_VARS = [
  "ROWBOAT_GATEWAY_TOKEN",
  "ROWBOAT_VPS_CHAT_BEARER",
  "SUPABASE_SERVICE_ROLE_KEY",
  "INTERNAL_CRON_SECRET"
] as const;

export function isPlatformCredential(token: string): boolean {
  if (!token) return false;
  return PLATFORM_CREDENTIAL_ENV_VARS.some((name) => {
    const value = process.env[name] ?? "";
    return value !== "" && timingSafeEqualUtf8(token, value);
  });
}

export type ScopedAuthResult =
  | { ok: true; businessId: string }
  | { ok: false; status: 401 | 403; message: string };

/**
 * Authenticate one scoped-execution request.
 *
 * - Empty bearer, unknown bearer, or revoked bearer: 401. Revoked rows
 *   are filtered by resolveGatewayTokenBinding itself, so revocation
 *   needs no extra check here.
 * - Bearer that resolves to a different business than the request body:
 *   403. The caller proves business A and asks about business B, which
 *   is exactly the cross-tenant case this API must reject.
 * - Bearer equal to any platform credential: 401, before resolution.
 * - The resolver is injectable so tests can prove the rejection cases
 *   without a database; the route passes the real resolver.
 */
export async function authenticateScopedExecution(
  request: Request,
  businessId: string,
  resolve: (
    token: string
  ) => Promise<{ businessId: string } | null> = resolveGatewayTokenBinding
): Promise<ScopedAuthResult> {
  const token = extractBearerToken(request);
  if (!token) return { ok: false, status: 401, message: "Missing bearer token" };
  if (isPlatformCredential(token)) {
    return { ok: false, status: 401, message: "Unscoped platform credential rejected" };
  }
  let binding: { businessId: string } | null;
  try {
    binding = await resolve(token);
  } catch {
    return { ok: false, status: 401, message: "Token verification failed" };
  }
  if (!binding) return { ok: false, status: 401, message: "Unknown or revoked token" };
  if (binding.businessId !== businessId) {
    return { ok: false, status: 403, message: "Token does not belong to this business" };
  }
  return { ok: true, businessId: binding.businessId };
}
