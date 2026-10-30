/**
 * Scoped per-business execution API: lease, claim, heartbeat, complete, fail.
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
 * business id must equal the business id in the request body.
 *
 * State lives in public.vps_execution_leases (migration
 * 20261030000948_vps_execution_leases.sql). At most one active lease
 * (leased or claimed) exists per (business, run, run kind), enforced by a
 * partial unique index; the core below is written against a small store
 * interface so the logic is unit-testable without a database, and the
 * route supplies the Supabase-backed store.
 *
 * Lease duration: VPS_EXECUTION_LEASE_MS, default 5 minutes. That matches
 * the 5 minute stale threshold in src/lib/vps/worker-heartbeat.ts (workers
 * report every 60s), so a worker heartbeating on its normal cadence never
 * loses a lease, while a dead worker frees its run within one window.
 * Heartbeat refreshes the expiry to now plus the lease duration.
 *
 * Idempotency: complete on an already completed run returns success with
 * alreadyCompleted true and applies nothing twice. Lease on an already
 * leased run returns the existing lease. Claim on an already claimed run
 * returns the existing claim. Fail on an already failed run returns the
 * original failure reason unchanged.
 *
 * This is the API only. No VPS executor lives here (that is PR 6), and no
 * file under vps/ is touched.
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

export type ExecutionOperation = "lease" | "claim" | "heartbeat" | "complete" | "fail";

export type ExecutionInput = {
  businessId: string;
  runId: string;
  runKind: string;
  workerId?: string;
  failureReason?: string;
};

export type ExecutionResult = {
  lease: ExecutionLease;
  /** True when this call replayed an existing lease, claim, completion, or failure. */
  alreadyDone?: boolean;
};

/** Lease-state error, with the HTTP status the route maps it to. */
export class ScopedExecutionError extends Error {
  constructor(
    public code: string,
    message: string,
    public status: number
  ) {
    super(message);
    this.name = "ScopedExecutionError";
  }
}

function conflict(code: string, message: string): ScopedExecutionError {
  return new ScopedExecutionError(code, message, 409);
}

/** Store interface: the core below never sees Supabase directly. */
export type ExecutionLeaseStore = {
  findActive(
    businessId: string,
    runId: string,
    runKind: string
  ): Promise<ExecutionLease | null>;
  findCompleted(
    businessId: string,
    runId: string,
    runKind: string
  ): Promise<ExecutionLease | null>;
  insertLease(input: {
    businessId: string;
    runId: string;
    runKind: string;
    workerId: string | null;
    leaseExpiresAt: string;
    leasedAt: string;
  }): Promise<ExecutionLease>;
  updateLease(
    id: string,
    patch: Partial<ExecutionLease>
  ): Promise<ExecutionLease>;
};

/** In-memory store, for tests and for callers that embed the core. */
export function createMemoryExecutionLeaseStore(): ExecutionLeaseStore {
  const rows: ExecutionLease[] = [];
  let seq = 0;
  const latest = (
    businessId: string,
    runId: string,
    runKind: string,
    status: LeaseStatus | null
  ): ExecutionLease | null => {
    const matches = rows.filter(
      (r) =>
        r.businessId === businessId &&
        r.runId === runId &&
        r.runKind === runKind &&
        (status === null || r.status === status)
    );
    return matches.length > 0 ? matches[matches.length - 1] : null;
  };
  return {
    async findActive(businessId, runId, runKind) {
      const leased = rows.filter(
        (r) =>
          r.businessId === businessId &&
          r.runId === runId &&
          r.runKind === runKind &&
          (r.status === "leased" || r.status === "claimed")
      );
      return leased.length > 0 ? leased[leased.length - 1] : null;
    },
    async findCompleted(businessId, runId, runKind) {
      return latest(businessId, runId, runKind, "completed");
    },
    async insertLease(input) {
      seq += 1;
      const lease: ExecutionLease = {
        id: `lease-${seq}`,
        businessId: input.businessId,
        runId: input.runId,
        runKind: input.runKind,
        workerId: input.workerId,
        status: "leased",
        leasedAt: input.leasedAt,
        leaseExpiresAt: input.leaseExpiresAt,
        claimedAt: null,
        lastHeartbeatAt: null,
        completedAt: null,
        failedAt: null,
        failureReason: null
      };
      rows.push(lease);
      return lease;
    },
    async updateLease(id, patch) {
      const row = rows.find((r) => r.id === id);
      if (!row) throw new Error(`updateLease: unknown lease ${id}`);
      Object.assign(row, patch);
      return row;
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

function toRowPatch(patch: Partial<ExecutionLease>): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  if (patch.status !== undefined) row.status = patch.status;
  if (patch.leaseExpiresAt !== undefined) row.lease_expires_at = patch.leaseExpiresAt;
  if (patch.claimedAt !== undefined) row.claimed_at = patch.claimedAt;
  if (patch.lastHeartbeatAt !== undefined) row.last_heartbeat_at = patch.lastHeartbeatAt;
  if (patch.completedAt !== undefined) row.completed_at = patch.completedAt;
  if (patch.failedAt !== undefined) row.failed_at = patch.failedAt;
  if (patch.failureReason !== undefined) row.failure_reason = patch.failureReason;
  row.updated_at = new Date().toISOString();
  return row;
}

/** Supabase-backed store for the route. Service-role client, central side only. */
export function createSupabaseExecutionLeaseStore(
  client?: Awaited<ReturnType<typeof createSupabaseServiceClient>>
): ExecutionLeaseStore {
  const getClient = async () => client ?? (await createSupabaseServiceClient());
  return {
    async findActive(businessId, runId, runKind) {
      const db = await getClient();
      const { data, error } = await db
        .from("vps_execution_leases")
        .select("*")
        .eq("business_id", businessId)
        .eq("run_id", runId)
        .eq("run_kind", runKind)
        .in("status", ["leased", "claimed"])
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw new Error(`findActive lease: ${error.message}`);
      return data ? toLease(data as LeaseRow) : null;
    },
    async findCompleted(businessId, runId, runKind) {
      const db = await getClient();
      const { data, error } = await db
        .from("vps_execution_leases")
        .select("*")
        .eq("business_id", businessId)
        .eq("run_id", runId)
        .eq("run_kind", runKind)
        .eq("status", "completed")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw new Error(`findCompleted lease: ${error.message}`);
      return data ? toLease(data as LeaseRow) : null;
    },
    async insertLease(input) {
      const db = await getClient();
      const { data, error } = await db
        .from("vps_execution_leases")
        .insert({
          business_id: input.businessId,
          run_id: input.runId,
          run_kind: input.runKind,
          worker_id: input.workerId,
          status: "leased",
          leased_at: input.leasedAt,
          lease_expires_at: input.leaseExpiresAt
        })
        .select("*")
        .single();
      if (error) throw new Error(`insertLease: ${error.message}`);
      return toLease(data as LeaseRow);
    },
    async updateLease(id, patch) {
      const db = await getClient();
      const { data, error } = await db
        .from("vps_execution_leases")
        .update(toRowPatch(patch))
        .eq("id", id)
        .select("*")
        .single();
      if (error) throw new Error(`updateLease: ${error.message}`);
      return toLease(data as LeaseRow);
    }
  };
}

function isExpired(lease: ExecutionLease, now: Date): boolean {
  return new Date(lease.leaseExpiresAt).getTime() <= now.getTime();
}

/**
 * Lazily free a stale active lease. Returns null when the lease was
 * expired (the run is free again), otherwise the unchanged lease.
 */
async function requireLiveActive(
  store: ExecutionLeaseStore,
  lease: ExecutionLease | null,
  now: Date
): Promise<ExecutionLease | null> {
  if (!lease) return null;
  if (!isExpired(lease, now)) return lease;
  await store.updateLease(lease.id, { status: "expired" });
  return null;
}

async function requireNotCompleted(
  store: ExecutionLeaseStore,
  input: ExecutionInput
): Promise<void> {
  const completed = await store.findCompleted(input.businessId, input.runId, input.runKind);
  if (completed) {
    throw conflict("RUN_COMPLETED", "Run is already completed");
  }
}

export async function executeLease(
  store: ExecutionLeaseStore,
  input: ExecutionInput,
  now: Date = new Date(),
  leaseMs: number = leaseDurationMs()
): Promise<ExecutionResult> {
  const active = await requireLiveActive(
    store,
    await store.findActive(input.businessId, input.runId, input.runKind),
    now
  );
  if (active) return { lease: active, alreadyDone: true };
  await requireNotCompleted(store, input);
  const lease = await store.insertLease({
    businessId: input.businessId,
    runId: input.runId,
    runKind: input.runKind,
    workerId: input.workerId ?? null,
    leasedAt: now.toISOString(),
    leaseExpiresAt: new Date(now.getTime() + leaseMs).toISOString()
  });
  return { lease };
}

export async function executeClaim(
  store: ExecutionLeaseStore,
  input: ExecutionInput,
  now: Date = new Date(),
  leaseMs: number = leaseDurationMs()
): Promise<ExecutionResult> {
  const active = await requireLiveActive(
    store,
    await store.findActive(input.businessId, input.runId, input.runKind),
    now
  );
  if (!active) {
    await requireNotCompleted(store, input);
    throw conflict("NO_LEASE", "No live lease for this run; lease it first");
  }
  if (active.status === "claimed") return { lease: active, alreadyDone: true };
  const lease = await store.updateLease(active.id, {
    status: "claimed",
    claimedAt: now.toISOString(),
    leaseExpiresAt: new Date(now.getTime() + leaseMs).toISOString()
  });
  return { lease };
}

export async function executeHeartbeat(
  store: ExecutionLeaseStore,
  input: ExecutionInput,
  now: Date = new Date(),
  leaseMs: number = leaseDurationMs()
): Promise<ExecutionResult> {
  const active = await requireLiveActive(
    store,
    await store.findActive(input.businessId, input.runId, input.runKind),
    now
  );
  if (!active) {
    await requireNotCompleted(store, input);
    throw conflict("NO_LEASE", "No live lease for this run; heartbeat cannot refresh an expired lease");
  }
  const lease = await store.updateLease(active.id, {
    lastHeartbeatAt: now.toISOString(),
    leaseExpiresAt: new Date(now.getTime() + leaseMs).toISOString()
  });
  return { lease };
}

export async function executeComplete(
  store: ExecutionLeaseStore,
  input: ExecutionInput,
  now: Date = new Date()
): Promise<ExecutionResult> {
  const completed = await store.findCompleted(input.businessId, input.runId, input.runKind);
  if (completed) return { lease: completed, alreadyDone: true };
  const active = await requireLiveActive(
    store,
    await store.findActive(input.businessId, input.runId, input.runKind),
    now
  );
  if (!active) throw conflict("NO_LEASE", "No live lease for this run; cannot complete it");
  const lease = await store.updateLease(active.id, {
    status: "completed",
    completedAt: now.toISOString()
  });
  return { lease };
}

export async function executeFail(
  store: ExecutionLeaseStore,
  input: ExecutionInput,
  now: Date = new Date()
): Promise<ExecutionResult> {
  const active = await requireLiveActive(
    store,
    await store.findActive(input.businessId, input.runId, input.runKind),
    now
  );
  if (!active) {
    await requireNotCompleted(store, input);
    throw conflict("NO_LEASE", "No live lease for this run; cannot fail it");
  }
  const lease = await store.updateLease(active.id, {
    status: "failed",
    failedAt: now.toISOString(),
    failureReason: input.failureReason ?? "unspecified"
  });
  return { lease };
}

export async function executeScopedOperation(
  store: ExecutionLeaseStore,
  operation: ExecutionOperation,
  input: ExecutionInput,
  now: Date = new Date(),
  leaseMs: number = leaseDurationMs()
): Promise<ExecutionResult> {
  switch (operation) {
    case "lease":
      return executeLease(store, input, now, leaseMs);
    case "claim":
      return executeClaim(store, input, now, leaseMs);
    case "heartbeat":
      return executeHeartbeat(store, input, now, leaseMs);
    case "complete":
      return executeComplete(store, input, now);
    case "fail":
      return executeFail(store, input, now);
  }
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
