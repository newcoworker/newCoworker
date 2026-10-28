/**
 * Shared VPS worker heartbeat + fallback sweeper.
 *
 * One system for all seven per-tenant VPS workers (aiflow, coworker,
 * messenger, social, email, sms, outreach). Each worker upserts its
 * `vps_worker_heartbeats` row every 60s via the
 * `record_vps_worker_heartbeat` RPC. This sweeper runs every 2 minutes
 * (pg_cron -> Edge bridge -> /api/internal/vps-worker-fallback-sweep) and:
 *
 *   - Flags a heartbeat older than STALE_AFTER_MS (5 min) that still has
 *     queued work as fallback_active, and logs a warn row to system_logs.
 *   - Clears the flag (and logs) once the heartbeat resumes.
 *
 * The flag is the contract, not the claim itself. The sweeper never executes
 * runs: each worker type's central path claims a tenant's work while the
 * flag is set. Central ai-flow-worker claims globally today, so aiflow work
 * is covered while fallback is active; once central claim exclusion lands
 * (skip tenants with active VPS workers), it must exempt fallback_active
 * tenants, or a down VPS would stall its tenant instead of falling back.
 * The same rule applies to each worker type's central sweep as it migrates.
 *
 * A heartbeat row existing at all means the tenant HAS a VPS worker
 * deployed. Tenants with no row were never migrated; their central sweeps
 * remain primary and need no fallback, so the sweeper ignores them.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logger";

export const WORKER_TYPES = [
  "aiflow",
  "coworker",
  "messenger",
  "social",
  "email",
  "sms",
  "outreach"
] as const;

export type VpsWorkerType = (typeof WORKER_TYPES)[number];

/** A heartbeat older than this is stale (workers report every 60s). */
export const STALE_AFTER_MS = 5 * 60 * 1000;

export type VpsWorkerHeartbeatRow = {
  business_id: string;
  worker_type: VpsWorkerType;
  last_seen_at: string;
  worker_version: string | null;
  fallback_active: boolean;
  fallback_activated_at: string | null;
};

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/**
 * Does this tenant have queued work for this worker type? One cheap
 * existence check per type, against the queue table each central sweep
 * already reads. Add a case here when adding a worker type; the check must
 * match what that type's central sweep would pick up next.
 */
export async function hasQueuedWork(
  db: SupabaseClient,
  workerType: VpsWorkerType,
  businessId: string
): Promise<boolean> {
  switch (workerType) {
    case "aiflow": {
      const { data, error } = await db
        .from("ai_flow_runs")
        .select("id")
        .eq("business_id", businessId)
        .eq("status", "queued")
        .or(
          `earliest_claim_at.is.null,earliest_claim_at.lte.${new Date().toISOString()}`
        )
        .limit(1);
      if (error) throw error;
      return (data?.length ?? 0) > 0;
    }
    case "coworker": {
      const { data, error } = await db
        .from("coworker_jobs")
        .select("id")
        .eq("business_id", businessId)
        .eq("status", "queued")
        .limit(1);
      if (error) throw error;
      return (data?.length ?? 0) > 0;
    }
    case "messenger": {
      const { data, error } = await db
        .from("messenger_jobs")
        .select("id")
        .eq("business_id", businessId)
        .eq("status", "queued")
        .limit(1);
      if (error) throw error;
      return (data?.length ?? 0) > 0;
    }
    case "social": {
      const { data, error } = await db
        .from("social_posts")
        .select("id")
        .eq("business_id", businessId)
        .eq("status", "scheduled")
        .lte("publish_at", new Date().toISOString())
        .limit(1);
      if (error) throw error;
      return (data?.length ?? 0) > 0;
    }
    case "email": {
      const { data, error } = await db
        .from("email_campaigns")
        .select("id")
        .eq("business_id", businessId)
        .in("status", ["scheduled", "sending"])
        .limit(1);
      if (error) throw error;
      return (data?.length ?? 0) > 0;
    }
    case "sms": {
      const { data, error } = await db
        .from("scheduled_sms")
        .select("id")
        .eq("business_id", businessId)
        .eq("status", "pending")
        .lte("send_at", new Date().toISOString())
        .limit(1);
      if (error) throw error;
      return (data?.length ?? 0) > 0;
    }
    case "outreach": {
      const { data, error } = await db
        .from("outreach_prospects")
        .select("id")
        .eq("business_id", businessId)
        .eq("status", "queued")
        .limit(1);
      if (error) throw error;
      return (data?.length ?? 0) > 0;
    }
  }
}

async function logFallbackEvent(
  db: SupabaseClient,
  row: VpsWorkerHeartbeatRow,
  event: "fallback_activated" | "fallback_deactivated",
  message: string
): Promise<void> {
  const { error } = await db.from("system_logs").insert({
    business_id: row.business_id,
    source: "vps-worker-fallback",
    level: event === "fallback_activated" ? "warn" : "info",
    event,
    message,
    payload: {
      worker_type: row.worker_type,
      worker_version: row.worker_version,
      last_seen_at: row.last_seen_at
    }
  });
  if (error) {
    logger.warn("vps-worker-fallback: system_logs insert failed", {
      business_id: row.business_id,
      worker_type: row.worker_type,
      event,
      error: error.message
    });
  }
}

export type FallbackSweepSummary = {
  staleChecked: number;
  activated: number;
  deactivated: number;
  stillActive: number;
};

/**
 * One sweeper pass. Never throws per row: a bad row must not block the
 * other tenants' fallback transitions.
 */
export async function runVpsWorkerFallbackSweep(): Promise<FallbackSweepSummary> {
  const db = await createSupabaseServiceClient();
  const staleCutoff = new Date(Date.now() - STALE_AFTER_MS).toISOString();

  const { data: staleRows, error: staleError } = await db
    .from("vps_worker_heartbeats")
    .select("*")
    .lt("last_seen_at", staleCutoff);
  if (staleError) throw staleError;

  const { data: activeRows, error: activeError } = await db
    .from("vps_worker_heartbeats")
    .select("*")
    .eq("fallback_active", true)
    .gte("last_seen_at", staleCutoff);
  if (activeError) throw activeError;

  const summary: FallbackSweepSummary = {
    staleChecked: staleRows?.length ?? 0,
    activated: 0,
    deactivated: 0,
    stillActive: 0
  };

  for (const row of (staleRows ?? []) as VpsWorkerHeartbeatRow[]) {
    try {
      if (row.fallback_active) {
        summary.stillActive += 1;
        continue;
      }
      const queued = await hasQueuedWork(db, row.worker_type, row.business_id);
      if (!queued) continue;
      const { error } = await db
        .from("vps_worker_heartbeats")
        .update({
          fallback_active: true,
          fallback_activated_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        })
        .eq("business_id", row.business_id)
        .eq("worker_type", row.worker_type);
      if (error) throw error;
      summary.activated += 1;
      await logFallbackEvent(
        db,
        row,
        "fallback_activated",
        `VPS ${row.worker_type} worker heartbeat stale since ${row.last_seen_at}; central fallback active until the worker resumes.`
      );
    } catch (err) {
      logger.warn("vps-worker-fallback: stale row failed", {
        business_id: row.business_id,
        worker_type: row.worker_type,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  for (const row of (activeRows ?? []) as VpsWorkerHeartbeatRow[]) {
    try {
      const { error } = await db
        .from("vps_worker_heartbeats")
        .update({
          fallback_active: false,
          fallback_activated_at: null,
          updated_at: new Date().toISOString()
        })
        .eq("business_id", row.business_id)
        .eq("worker_type", row.worker_type);
      if (error) throw error;
      summary.deactivated += 1;
      await logFallbackEvent(
        db,
        row,
        "fallback_deactivated",
        `VPS ${row.worker_type} worker heartbeat resumed; central fallback stood down.`
      );
    } catch (err) {
      logger.warn("vps-worker-fallback: deactivation failed", {
        business_id: row.business_id,
        worker_type: row.worker_type,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  return summary;
}
