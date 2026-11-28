import { randomUUID } from "crypto";
import { insertCoworkerLog, type LogRow } from "@/lib/db/logs";
import { recordSystemLog } from "@/lib/db/system-logs";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { heartbeatProvisioningJob } from "@/lib/provisioning/jobs";
import type { CoworkerLog } from "@/lib/db/schema";
import { resolveVpsSize, type VpsSize } from "@/lib/vps/size";
import type { UnresolvedPurchase } from "@/lib/hostinger/provision";

export type ProvisioningLogRowStatus = CoworkerLog["status"];

export type ProvisioningSource = "orchestrator" | "vps";

export type ProvisioningLogPayload = {
  phase: string;
  percent: number;
  message: string;
  source: ProvisioningSource;
  /**
   * Extra progress detail stored on the row (order id, purchase start,
   * hostname). The pending poll re-emits purchase_pending every minute,
   * so `purchaseStartedAt` (the order's first pending time) is what the
   * no-second-purchase refusal and the stale-match cutoff read back.
   */
  [key: string]: unknown;
};

function clampPercent(n: number): number {
  return Math.max(0, Math.min(100, Math.round(n)));
}

function resolveStatus(
  percent: number,
  explicit?: "thinking" | "success" | "error"
): CoworkerLog["status"] {
  if (explicit === "error") return "error";
  if (explicit === "success") return "success";
  if (percent >= 100) return "success";
  return "thinking";
}

/**
 * Inserts a coworker_logs row for provisioning/deploy progress (admin-visible message in log_payload).
 */
export async function recordProvisioningProgress(params: {
  businessId: string;
  phase: string;
  percent: number;
  message: string;
  source: ProvisioningSource;
  status?: "thinking" | "success" | "error";
  /**
   * Extra progress detail stored on the row (order id, purchase start,
   * hostname). Spread first so the base fields always win.
   */
  detail?: Record<string, unknown>;
}): Promise<LogRow> {
  const percent = clampPercent(params.percent);
  const payload: ProvisioningLogPayload = {
    ...params.detail,
    phase: params.phase,
    percent,
    message: params.message,
    source: params.source
  };
  const status = resolveStatus(percent, params.status);

  // The coworker_logs row is the authoritative deploy timeline, write it
  // first so the unified stream below can never show an event the timeline
  // doesn't have (recordSystemLog itself never throws).
  const row = await insertCoworkerLog({
    id: randomUUID(),
    business_id: params.businessId,
    task_type: "provisioning",
    status,
    log_payload: payload as unknown as Record<string, unknown>
  });

  // Mirror into the unified system_logs stream so provisioning/deploy failures
  // also surface in the fleet-wide error feed alongside runtime AI failures.
  await recordSystemLog({
    businessId: params.businessId,
    source: "provisioning",
    level: status === "error" ? "error" : status === "success" ? "info" : "debug",
    event: `provisioning_${status}`,
    message: `[${params.phase} ${percent}%] ${params.message}`,
    payload: { phase: params.phase, percent, source: params.source }
  });

  // Liveness signal for the provisioning watchdog: every progress write,
  // orchestrator phases AND the in-deploy VPS callbacks, proves the run
  // is still alive, so the watchdog only re-claims jobs that truly died.
  // Never throws (see heartbeatProvisioningJob).
  await heartbeatProvisioningJob(params.businessId);

  return row;
}

export type LatestProvisioningStatus = {
  percent: number;
  updatedAt: string;
  phase: string;
  /** Row status from coworker_logs (error = deploy/orchestrator failure at partial percent). */
  logStatus: ProvisioningLogRowStatus;
} | null;

function normalizeLogStatus(raw: unknown): ProvisioningLogRowStatus {
  if (raw === "thinking" || raw === "success" || raw === "error" || raw === "urgent_alert") {
    return raw;
  }
  return "thinking";
}

/** `online` and `high_load` are both live/running infra states (see businesses.status). */
export function isBusinessRunningStatus(status: string): boolean {
  return status === "online" || status === "high_load";
}

/**
 * Whether to show the owner-only provisioning progress UI (no labels).
 * Hide when the business is already running (online or high_load) and provisioning is done or never recorded.
 * Also hide the in-progress bar when the latest row is an error (terminal failure, use failed state instead).
 */
export function shouldShowProvisioningProgress(
  businessStatus: string,
  latest: LatestProvisioningStatus | null
): boolean {
  if (latest?.logStatus === "error") return false;
  if (!isBusinessRunningStatus(businessStatus)) return true;
  if (latest === null) return false;
  if ((latest.percent ?? 0) >= 100) return false;
  return true;
}

/**
 * Mount the provisioning widget when the owner should see either an in-progress bar or a terminal failure message.
 */
export function shouldMountProvisioningWidget(
  businessStatus: string,
  latest: LatestProvisioningStatus | null
): boolean {
  if (latest?.logStatus === "error") return true;
  return shouldShowProvisioningProgress(businessStatus, latest);
}

/** Latest provisioning row for owner progress UI (percent is source of truth). */
export type LatestPurchaseStatus = {
  phase: string;
  updatedAt: string;
} | null;

/**
 * Latest purchase-lifecycle row for the business: the newest
 * `purchase_pending` or `purchase_completed` progress row. The plain latest
 * row is usually a terminal `failed` row after a bad attempt, which would
 * hide a still-settling order; the purchase lifecycle is what the
 * no-second-purchase refusal keys on. A pending row with no completed row
 * after it means a Hostinger order is still settling (or died unsettled).
 *
 * `updatedAt` is the order's FIRST pending time, not the latest row's
 * created_at: the pending poll re-emits purchase_pending every minute, so
 * created_at keeps advancing and the stale-match cutoff would exclude the
 * box created at purchase time. The poll stamps the order's start on
 * every emit as `purchaseStartedAt`; rows written before that field
 * existed fall back to created_at.
 */
export async function getLatestPurchaseStatus(
  businessId: string
): Promise<LatestPurchaseStatus> {
  const db = await createSupabaseServiceClient();
  const { data, error } = await db
    .from("coworker_logs")
    .select("log_payload, created_at")
    .eq("business_id", businessId)
    .eq("task_type", "provisioning")
    .in("log_payload->>phase", ["purchase_pending", "purchase_completed"])
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) throw new Error(`getLatestPurchaseStatus: ${error.message}`);
  if (!data?.log_payload) return null;

  const p = data.log_payload as ProvisioningLogPayload;
  const startedAt = typeof p.purchaseStartedAt === "string" ? p.purchaseStartedAt : null;
  return {
    phase: typeof p.phase === "string" ? p.phase : "",
    updatedAt:
      startedAt && Number.isFinite(Date.parse(startedAt))
        ? startedAt
        : (data.created_at as string)
  };
}

/**
 * Other businesses with a purchase that started in the window and has
 * not resolved to a completed purchase. Their box could appear as an
 * unbuilt candidate during our poll or reconcile, so while one is open
 * the callers skip unbuilt attribution (poll) or throw before any side
 * effect (reconcile).
 *
 * Latest purchase-lifecycle row per business decides "unresolved": a
 * business whose newest row is `purchase_pending` is still settling; a
 * `purchase_completed` after it means the order landed. The start is
 * the row's `purchaseStartedAt` (the order's first pending time), with
 * created_at as the fallback for rows written before that field
 * existed.
 *
 * The created_at bound is safe: a row whose purchaseStartedAt is in
 * the window has created_at >= purchaseStartedAt >= windowStart, and
 * the pending poll re-emits every minute, so a still-pending order's
 * latest row is always recent. Size comes from the business row (tier
 * + vps_size pin); a business whose size cannot be resolved is
 * INCLUDED (fail closed: its box cannot be ruled out as a different
 * size). A failed read throws: callers fail closed on it, never guess
 * attribution is safe.
 */
export async function listUnresolvedPurchasesAtSize(opts: {
  vpsSize: VpsSize;
  windowStartMs: number;
  windowEndMs: number;
  excludeBusinessId: string;
}): Promise<UnresolvedPurchase[]> {
  const db = await createSupabaseServiceClient();
  const { data, error } = await db
    .from("coworker_logs")
    .select("business_id, log_payload, created_at")
    .eq("task_type", "provisioning")
    .in("log_payload->>phase", ["purchase_pending", "purchase_completed"])
    .gte("created_at", new Date(opts.windowStartMs).toISOString())
    .order("created_at", { ascending: false })
    .limit(500);
  if (error) throw new Error(`listUnresolvedPurchasesAtSize: ${error.message}`);
  const latestByBusiness = new Map<string, { phase: string; startedAtMs: number }>();
  for (const row of (data ?? []) as Array<Record<string, unknown>>) {
    const businessId = row.business_id;
    if (typeof businessId !== "string" || latestByBusiness.has(businessId)) continue;
    const payload = row.log_payload as ProvisioningLogPayload | null;
    const phase = typeof payload?.phase === "string" ? payload.phase : "";
    const startedRaw =
      typeof payload?.purchaseStartedAt === "string" ? payload.purchaseStartedAt : null;
    const startedAtMs =
      startedRaw && Number.isFinite(Date.parse(startedRaw))
        ? Date.parse(startedRaw)
        : Date.parse(typeof row.created_at === "string" ? row.created_at : "");
    latestByBusiness.set(businessId, { phase, startedAtMs });
  }
  const candidates = [...latestByBusiness.entries()].filter(
    ([businessId, { phase, startedAtMs }]) =>
      businessId !== opts.excludeBusinessId &&
      phase === "purchase_pending" &&
      Number.isFinite(startedAtMs) &&
      startedAtMs >= opts.windowStartMs &&
      startedAtMs <= opts.windowEndMs
  );
  if (candidates.length === 0) return [];
  const { data: businesses, error: bizError } = await db
    .from("businesses")
    .select("id, tier, vps_size")
    .in(
      "id",
      candidates.map(([businessId]) => businessId)
    );
  if (bizError) throw new Error(`listUnresolvedPurchasesAtSize: ${bizError.message}`);
  const sizeById = new Map<string, { tier?: unknown; vps_size?: unknown }>();
  for (const row of (businesses ?? []) as Array<Record<string, unknown>>) {
    if (typeof row.id === "string") sizeById.set(row.id, row);
  }
  return candidates
    .filter(([businessId]) => {
      const row = sizeById.get(businessId);
      // No business row, or a tier we cannot map: fail closed.
      if (!row) return true;
      const tier = row.tier;
      if (tier !== "starter" && tier !== "standard" && tier !== "enterprise") return true;
      return (
        resolveVpsSize(tier, typeof row.vps_size === "string" ? row.vps_size : null) ===
        opts.vpsSize
      );
    })
    .map(([businessId, { startedAtMs }]) => ({ businessId, purchaseStartedAtMs: startedAtMs }));
}

/** Latest migration-phase row for a business, with its persisted state bag. */
export type LatestMigrationStatus = {
  phase: string;
  percent: number;
  updatedAt: string;
  logStatus: ProvisioningLogRowStatus;
  detail: Record<string, unknown>;
} | null;

/**
 * Latest `migration_*` progress row for the business: the durable state of
 * a term-renewal (or contract-upgrade) migration. The detail bag carries
 * the migration's inputs and durable facts (old/new VM ids, billing ids,
 * backup path, budget start) so a watchdog tick can resume at the first
 * incomplete phase without re-deriving them from the live rows.
 */
export async function getLatestMigrationStatus(
  businessId: string
): Promise<LatestMigrationStatus> {
  const db = await createSupabaseServiceClient();
  const { data, error } = await db
    .from("coworker_logs")
    .select("log_payload, created_at, status")
    .eq("business_id", businessId)
    .eq("task_type", "provisioning")
    .like("log_payload->>phase", "migration_%")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) throw new Error(`getLatestMigrationStatus: ${error.message}`);
  if (!data?.log_payload) return null;

  const p = data.log_payload as ProvisioningLogPayload;
  const { phase: _phase, percent: _percent, message: _message, source: _source, ...detail } = p;
  return {
    phase: typeof p.phase === "string" ? p.phase : "",
    percent: clampPercent(typeof p.percent === "number" ? p.percent : 0),
    updatedAt: data.created_at as string,
    logStatus: normalizeLogStatus((data as { status?: unknown }).status),
    detail
  };
}

export async function getLatestProvisioningStatus(
  businessId: string
): Promise<LatestProvisioningStatus> {
  const db = await createSupabaseServiceClient();
  const { data, error } = await db
    .from("coworker_logs")
    .select("log_payload, created_at, status")
    .eq("business_id", businessId)
    .eq("task_type", "provisioning")
    // The stuck-alert dedupe marker is ops bookkeeping, not tenant progress.
    // It is written as `thinking` at whatever percent the alert path knew,
    // which is 0 when the latest-status lookup itself threw. Being the newest
    // provisioning row it would then become "the latest status" and put a 0%
    // provisioning ring on a live tenant's dashboard. The retry route's
    // candidate scan already skips this phase for the same reason.
    .not("log_payload->>phase", "eq", "ops_provisioning_stuck_alert_sent")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) throw new Error(`getLatestProvisioningStatus: ${error.message}`);
  if (!data?.log_payload) return null;

  const p = data.log_payload as ProvisioningLogPayload;
  return {
    percent: clampPercent(typeof p.percent === "number" ? p.percent : 0),
    updatedAt: data.created_at as string,
    phase: typeof p.phase === "string" ? p.phase : "",
    logStatus: normalizeLogStatus((data as { status?: unknown }).status)
  };
}

/** True when this business already finished a successful first-time provision. */
export async function hasPriorSuccessfulProvision(businessId: string): Promise<boolean> {
  const db = await createSupabaseServiceClient();
  const { data, error } = await db
    .from("coworker_logs")
    .select("id")
    .eq("business_id", businessId)
    .eq("task_type", "provisioning")
    .eq("status", "success")
    .filter("log_payload->>phase", "eq", "complete")
    .limit(1)
    .maybeSingle();

  if (error) throw new Error(`hasPriorSuccessfulProvision: ${error.message}`);
  return data != null;
}

/** True when the ops new-signup alert was already sent for this business. */
export async function hasPriorOpsNewSignupAlert(businessId: string): Promise<boolean> {
  const db = await createSupabaseServiceClient();
  const { data, error } = await db
    .from("coworker_logs")
    .select("id")
    .eq("business_id", businessId)
    .eq("task_type", "provisioning")
    .filter("log_payload->>phase", "eq", "ops_new_signup_alert_sent")
    .limit(1)
    .maybeSingle();

  if (error) throw new Error(`hasPriorOpsNewSignupAlert: ${error.message}`);
  return data != null;
}

/**
 * How far back a stuck alert dedupes.
 *
 * Long enough to cover one incident end to end: the 1800s route budget plus
 * the watchdog's three retries at a 5-minute cadence, with slack. Short enough
 * that a genuinely new incident weeks or months later still pages ops.
 */
export const STUCK_ALERT_DEDUPE_WINDOW_MS = 6 * 60 * 60 * 1000;

/**
 * True when an ops provisioning-stuck alert was already sent for this business
 * *in the current incident window*.
 *
 * This deliberately does NOT match the lifetime semantics of
 * hasPriorOpsNewSignupAlert. A tenant signs up once, so once-per-business is
 * right there. A tenant can get stuck many times, and the copy of that helper
 * meant ops heard about the first incident a tenant ever had and never again:
 * a later real freeze (dual-assigned box, both boxes billing) was silent.
 */
export async function hasPriorOpsProvisioningStuckAlert(
  businessId: string,
  nowMs: number = Date.now()
): Promise<boolean> {
  const db = await createSupabaseServiceClient();
  const since = new Date(nowMs - STUCK_ALERT_DEDUPE_WINDOW_MS).toISOString();
  const { data, error } = await db
    .from("coworker_logs")
    .select("id")
    .eq("business_id", businessId)
    .eq("task_type", "provisioning")
    .filter("log_payload->>phase", "eq", "ops_provisioning_stuck_alert_sent")
    .gte("created_at", since)
    .limit(1)
    .maybeSingle();

  if (error) throw new Error(`hasPriorOpsProvisioningStuckAlert: ${error.message}`);
  return data != null;
}

/** Admin: recent provisioning/deploy log rows (newest first). */
export async function getProvisioningLogs(businessId: string, limit = 50): Promise<LogRow[]> {
  const db = await createSupabaseServiceClient();
  const { data, error } = await db
    .from("coworker_logs")
    .select()
    .eq("business_id", businessId)
    .eq("task_type", "provisioning")
    .order("created_at", { ascending: false })
    .limit(limit);

  if (error) throw new Error(`getProvisioningLogs: ${error.message}`);
  return (data ?? []) as LogRow[];
}
