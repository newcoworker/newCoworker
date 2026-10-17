/**
 * admin_ops_jobs persistence. Service role only. Callers are the admin
 * routes (after requireAdmin) and the internal worker (cron bearer).
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { isOpsKind, publicOpsParams, type OpsKind, type OpsScope } from "@/lib/admin/ops-catalog";
import { redactSecrets } from "@/lib/admin/ops-redact";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export type OpsTarget = {
  businessId: string;
  businessName: string;
  vpsId: string;
};

export type OpsStepResult = {
  businessId: string;
  ok: boolean;
  detail: string;
};

type OpsJobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "pending";

export type OpsJobRow = {
  id: string;
  kind: OpsKind;
  scope: OpsScope;
  business_id: string | null;
  dry_run: boolean;
  params: Record<string, unknown>;
  status: OpsJobStatus;
  actor_email: string;
  log: string;
  step_index: number;
  step_total: number;
  targets: OpsTarget[];
  results: OpsStepResult[];
  inflight_index: number | null;
  error: string | null;
  lease_until: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
};

export type PublicOpsJob = {
  id: string;
  kind: OpsKind;
  scope: OpsScope;
  businessId: string | null;
  dryRun: boolean;
  params: Record<string, unknown>;
  status: OpsJobStatus;
  actorEmail: string;
  log: string;
  stepIndex: number;
  stepTotal: number;
  results: OpsStepResult[];
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
};

const STATUSES: readonly OpsJobStatus[] = [
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "pending"
];

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function asTargets(value: unknown): OpsTarget[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const row = asObject(item);
    if (typeof row.businessId !== "string") return [];
    return [
      {
        businessId: row.businessId,
        businessName: typeof row.businessName === "string" ? row.businessName : row.businessId,
        vpsId: typeof row.vpsId === "string" ? row.vpsId : ""
      }
    ];
  });
}

function asResults(value: unknown): OpsStepResult[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const row = asObject(item);
    if (typeof row.ok !== "boolean") return [];
    return [
      {
        businessId: typeof row.businessId === "string" ? row.businessId : "",
        ok: row.ok,
        detail: typeof row.detail === "string" ? row.detail : ""
      }
    ];
  });
}

function rowToOpsJob(raw: unknown): OpsJobRow {
  const row = asObject(raw);
  if (!isOpsKind(row.kind)) throw new Error("admin_ops_jobs row has an unknown kind");
  if (row.scope !== "tenant" && row.scope !== "fleet") {
    throw new Error("admin_ops_jobs row has an unknown scope");
  }
  if (typeof row.status !== "string" || !(STATUSES as readonly string[]).includes(row.status)) {
    throw new Error("admin_ops_jobs row has an unknown status");
  }
  if (typeof row.id !== "string") throw new Error("admin_ops_jobs row is missing id");
  return {
    id: row.id,
    kind: row.kind,
    scope: row.scope,
    business_id: typeof row.business_id === "string" ? row.business_id : null,
    dry_run: row.dry_run === true,
    params: asObject(row.params),
    status: row.status as OpsJobStatus,
    actor_email: typeof row.actor_email === "string" ? row.actor_email : "",
    log: typeof row.log === "string" ? row.log : "",
    step_index: typeof row.step_index === "number" ? row.step_index : 0,
    step_total: typeof row.step_total === "number" ? row.step_total : 0,
    targets: asTargets(row.targets),
    results: asResults(row.results),
    inflight_index: typeof row.inflight_index === "number" ? row.inflight_index : null,
    error: typeof row.error === "string" ? row.error : null,
    lease_until: typeof row.lease_until === "string" ? row.lease_until : null,
    created_at: typeof row.created_at === "string" ? row.created_at : "",
    updated_at: typeof row.updated_at === "string" ? row.updated_at : "",
    started_at: typeof row.started_at === "string" ? row.started_at : null,
    finished_at: typeof row.finished_at === "string" ? row.finished_at : null
  };
}

export function toPublicOpsJob(row: OpsJobRow, secrets: readonly string[]): PublicOpsJob {
  return {
    id: row.id,
    kind: row.kind,
    scope: row.scope,
    businessId: row.business_id,
    dryRun: row.dry_run,
    params: publicOpsParams(row.kind, row.params),
    status: row.status,
    actorEmail: row.actor_email,
    log: redactSecrets(row.log, secrets),
    stepIndex: row.step_index,
    stepTotal: row.step_total,
    results: row.results,
    error: row.error,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at
  };
}

/** PostgREST `or` filter: a free lease, or one that has expired. An ISO timestamp has no quotes. */ // pragma: allowlist secret
function opsLeaseOrFilter(nowIso: string): string {
  return `lease_until.is.null,lease_until.lt."${nowIso}"`;
}

export type NewOpsJob = {
  kind: OpsKind;
  scope: OpsScope;
  businessId: string | null;
  dryRun: boolean;
  params: Record<string, unknown>;
  actorEmail: string;
  stepTotal: number;
  targets: OpsTarget[];
};

export async function insertAdminOpsJob(input: NewOpsJob, client?: SupabaseClient): Promise<OpsJobRow> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("admin_ops_jobs")
    .insert({
      kind: input.kind,
      scope: input.scope,
      business_id: input.businessId,
      dry_run: input.dryRun,
      params: input.params,
      status: "queued",
      actor_email: input.actorEmail,
      step_total: input.stepTotal,
      targets: input.targets
    })
    .select("*")
    .single();
  if (error) throw new Error(`insertAdminOpsJob: ${error.message}`);
  return rowToOpsJob(data);
}

export async function getAdminOpsJob(id: string, client?: SupabaseClient): Promise<OpsJobRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db.from("admin_ops_jobs").select("*").eq("id", id).maybeSingle();
  if (error) throw new Error(`getAdminOpsJob: ${error.message}`);
  if (!data) return null;
  return rowToOpsJob(data);
}

export async function listAdminOpsJobs(limit: number, client?: SupabaseClient): Promise<OpsJobRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("admin_ops_jobs")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error(`listAdminOpsJobs: ${error.message}`);
  return (data ?? []).map((row) => rowToOpsJob(row));
}

/**
 * Take the lease if nobody else holds it. Returns null when another
 * invocation is still inside the lease window, or the job is already terminal.
 */
export async function claimAdminOpsJob(
  id: string,
  leaseMs: number,
  now: Date,
  client?: SupabaseClient
): Promise<OpsJobRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const nowIso = now.toISOString();
  const until = new Date(now.getTime() + leaseMs).toISOString();
  const { data, error } = await db
    .from("admin_ops_jobs")
    .update({ status: "running", lease_until: until, updated_at: nowIso })
    .eq("id", id)
    .in("status", ["queued", "running", "pending"])
    .or(opsLeaseOrFilter(nowIso))
    .select("*")
    .maybeSingle();
  if (error) throw new Error(`claimAdminOpsJob: ${error.message}`);
  if (!data) return null;
  const job = rowToOpsJob(data);
  if (job.started_at) return job;
  const stamped = await db
    .from("admin_ops_jobs")
    .update({ started_at: nowIso })
    .eq("id", id)
    .is("started_at", null)
    .select("*")
    .maybeSingle();
  if (stamped.error) throw new Error(`claimAdminOpsJob started_at: ${stamped.error.message}`);
  if (!stamped.data) return job;
  return rowToOpsJob(stamped.data);
}

export async function markAdminOpsInflight(id: string, index: number, client?: SupabaseClient): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { error } = await db
    .from("admin_ops_jobs")
    .update({ inflight_index: index, updated_at: new Date().toISOString() })
    .eq("id", id);
  if (error) throw new Error(`markAdminOpsInflight: ${error.message}`);
}

type OpsJobProgress = {
  status: OpsJobStatus;
  log: string;
  step_index: number;
  params: Record<string, unknown>;
  results: OpsStepResult[];
  inflight_index: number | null;
  error: string | null;
  lease_until: string | null;
  finished_at: string | null;
};

export async function saveAdminOpsJob(job: OpsJobRow, client?: SupabaseClient): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const patch: OpsJobProgress & { updated_at: string } = {
    status: job.status,
    log: job.log,
    step_index: job.step_index,
    params: job.params,
    results: job.results,
    inflight_index: job.inflight_index,
    error: job.error,
    lease_until: job.lease_until,
    finished_at: job.finished_at,
    updated_at: new Date().toISOString()
  };
  // A cancel during a long step sets status to cancelled. This update must
  // not put the row back to running, or the worker would continue the fleet.
  const { data, error } = await db
    .from("admin_ops_jobs")
    .update(patch)
    .eq("id", job.id)
    .in("status", ["queued", "running"])
    .select("id")
    .maybeSingle();
  if (error) throw new Error(`saveAdminOpsJob: ${error.message}`);
  return data !== null;
}

const STALL_LIST_LIMIT = 100;

type AdminOpsStallRow = {
  id: string;
  kind: string;
  stepIndex: number;
  stepTotal: number;
  stallKicks: number;
  stallAlertedAt: string | null;
  businessId: string | null;
  updatedAt: string;
  leaseUntil: string | null;
  status: string;
};

function asStallRow(raw: unknown): AdminOpsStallRow | null {
  const row = asObject(raw);
  if (typeof row.id !== "string") return null;
  return {
    id: row.id,
    kind: typeof row.kind === "string" ? row.kind : "",
    stepIndex: typeof row.step_index === "number" ? row.step_index : 0,
    stepTotal: typeof row.step_total === "number" ? row.step_total : 0,
    stallKicks: typeof row.stall_kicks === "number" ? row.stall_kicks : 0,
    stallAlertedAt: typeof row.stall_alerted_at === "string" ? row.stall_alerted_at : null,
    businessId: typeof row.business_id === "string" ? row.business_id : null,
    updatedAt: typeof row.updated_at === "string" ? row.updated_at : "",
    leaseUntil: typeof row.lease_until === "string" ? row.lease_until : null,
    status: typeof row.status === "string" ? row.status : ""
  };
}

/**
 * Running jobs, oldest quiet row first. The stall sweep filters lease and
 * age in process, then recordAdminOpsStallKick re-checks them in SQL so a
 * row the worker claimed in between is not kicked.
 */
export async function listRunningAdminOpsJobs(client?: SupabaseClient): Promise<AdminOpsStallRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("admin_ops_jobs")
    .select(
      "id, kind, step_index, step_total, stall_kicks, stall_alerted_at, business_id, updated_at, lease_until, status"
    )
    .eq("status", "running")
    .order("updated_at", { ascending: true })
    .limit(STALL_LIST_LIMIT);
  if (error) throw new Error(`listRunningAdminOpsJobs: ${error.message}`);
  return (data ?? []).flatMap((row) => {
    const parsed = asStallRow(row);
    return parsed ? [parsed] : [];
  });
}

/**
 * Count one re-kick only while the row is still the stalled snapshot the
 * sweep read. Does not take the worker lease. A miss returns null and the
 * sweep does not kick.
 */
export async function recordAdminOpsStallKick(
  id: string,
  expectedKicks: number,
  seenUpdatedAt: string,
  now: Date,
  client?: SupabaseClient
): Promise<number | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const nowIso = now.toISOString();
  const { data, error } = await db
    .from("admin_ops_jobs")
    .update({ stall_kicks: expectedKicks + 1, updated_at: nowIso })
    .eq("id", id)
    .eq("status", "running")
    .eq("stall_kicks", expectedKicks)
    .eq("updated_at", seenUpdatedAt)
    .or(opsLeaseOrFilter(nowIso))
    .select("stall_kicks")
    .maybeSingle();
  if (error) throw new Error(`recordAdminOpsStallKick: ${error.message}`);
  if (!data) return null;
  const kicks = asObject(data).stall_kicks;
  return typeof kicks === "number" ? kicks : null;
}

/** Stamp the ops alert once. A second sweep does not send the mail again. */
export async function markAdminOpsStallAlerted(
  id: string,
  at: string,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { error } = await db
    .from("admin_ops_jobs")
    .update({ stall_alerted_at: at })
    .eq("id", id)
    .is("stall_alerted_at", null);
  if (error) throw new Error(`markAdminOpsStallAlerted: ${error.message}`);
}

/** Swaps that are queued, running, or waiting on an unreachable VM. */
export async function listOpenSwapJobs(client?: SupabaseClient): Promise<OpsJobRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("admin_ops_jobs")
    .select("*")
    .eq("kind", "swap_vps")
    .in("status", ["queued", "running", "pending"]);
  if (error) throw new Error(`listOpenSwapJobs: ${error.message}`);
  return (data ?? []).map((row) => rowToOpsJob(row));
}

export async function cancelAdminOpsJob(id: string, now: Date, client?: SupabaseClient): Promise<OpsJobRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const nowIso = now.toISOString();
  const { data, error } = await db
    .from("admin_ops_jobs")
    .update({
      status: "cancelled",
      finished_at: nowIso,
      lease_until: null,
      updated_at: nowIso
    })
    .eq("id", id)
    .in("status", ["queued", "running", "pending"])
    .select("*")
    .maybeSingle();
  if (error) throw new Error(`cancelAdminOpsJob: ${error.message}`);
  if (!data) return null;
  return rowToOpsJob(data);
}
