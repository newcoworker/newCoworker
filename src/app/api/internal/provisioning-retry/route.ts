/**
 * Internal, cron-triggered provisioning watchdog.
 *
 * Call chain: pg_cron (every 5 min) → Edge fn `provisioning-watchdog` →
 * this route. Bearer: `Authorization: Bearer <INTERNAL_CRON_SECRET>`.
 *
 * Claims ONE stalled provisioning job (queued-never-started or running
 * with a heartbeat older than ~10 minutes, see
 * src/lib/provisioning/jobs.ts) and re-runs the orchestrator, which is
 * idempotent end to end. Exists because the Stripe-webhook function that
 * runs signup provisioning inline can be torn down by the runtime
 * mid-provision (Truly Insurance Jul 8 2026, KYP Ads Jul 14 2026, both
 * stuck at "started 5%" until a human re-ran them by hand).
 *
 * One job per tick keeps a tick's work bounded; multiple stalled jobs
 * drain across consecutive 5-minute ticks.
 */

import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, successResponse, handleRouteError } from "@/lib/api-response";
import { withSweepRun } from "@/lib/cron/sweep-run";
import { logger } from "@/lib/logger";
import { retryStalledProvisioningJob } from "@/lib/provisioning/jobs";
import { orchestrateProvisioning } from "@/lib/provisioning/orchestrate";
import {
  alertFromWatchdogResult,
  scanAndAlertStuckProvisioning
} from "@/lib/provisioning/stuck-alert";
import { resumeMigration } from "@/lib/vps/term-renewal-sweep";
import { getBusiness } from "@/lib/db/businesses";
import { getSubscription, updateSubscription } from "@/lib/db/subscriptions";
import { getActiveVpsSshKey } from "@/lib/db/vps-ssh-keys";
import {
  tryClaimVpsMigration,
  releaseVpsMigrationLock
} from "@/lib/db/vps-migration-locks";
import { releaseVpsToPool, markVpsNeverRenew } from "@/lib/db/vps-inventory";
import { backupBusinessData, restoreBusinessData } from "@/lib/hostinger/data-migration";
import { HostingerClient, DEFAULT_HOSTINGER_BASE_URL } from "@/lib/hostinger/client";
import { sendOpsHardwareMigrationEmail } from "@/lib/email/ops-notify";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { healPlanChangeAftereffects } from "@/lib/billing/heal-plan-change-aftereffects";
import { resumePendingSwapsLive } from "@/lib/vps/swap-live";
import { sweepAbandonedPlanChanges } from "@/lib/billing/plan-change-rollback";

// Vercel Pro ceiling: a full adopt/purchase provision runs ~8-12 minutes.
// The Edge bridge / pg_cron may stop awaiting sooner, harmless, the
// function runs to completion (same acceptance as vps-billing-posture).
export const maxDuration = 1800;
export const runtime = "nodejs";

async function runSweep(request: Request): Promise<Response> {
  if (!assertCronAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }
  try {
    // Same 1800s route budget as term-renewal. Captured here, before the
    // claim, so a full re-provision gives the deploy poll what is left
    // rather than a flat 28 minutes. A migration resume uses the budget
    // persisted in its own migration state instead (the 8-minute cutover
    // reserve is computed from the original sweep start, never reset per
    // tick).
    const budgetStartedAtMs = Date.now();
    const hostinger = new HostingerClient({
      /* c8 ignore next 2 -- trivial env-default fallbacks */
      baseUrl: process.env.HOSTINGER_API_BASE_URL ?? DEFAULT_HOSTINGER_BASE_URL,
      token: process.env.HOSTINGER_API_TOKEN ?? ""
    });
    const result = await retryStalledProvisioningJob({
      getBusinessStatus: async (businessId) => (await getBusiness(businessId))?.status ?? null,
      // KYP, Nov 27 2026: a stalled migration resumes its persisted
      // phases (deploy, restore, verify, cutover) instead of failing
      // closed on deploy-complete. The migrate deps below are the
      // production defaults for everything else (ledger, progress,
      // lock renew, owner email).
      resumeMigration: async (input) =>
        resumeMigration(input, {
          tryClaimVpsMigration,
          releaseVpsMigrationLock,
          getBusiness,
          getSubscription,
          updateSubscription,
          getActiveVpsSshKey,
          hostinger,
          backupBusinessData,
          restoreBusinessData,
          orchestrateProvisioning,
          releaseVpsToPool,
          markVpsNeverRenew,
          sendOpsEmail: sendOpsHardwareMigrationEmail
        }),
      orchestrate: async (input) => {
        const out = await orchestrateProvisioning({
          businessId: input.businessId,
          tier: input.tier,
          vpsSize: input.vpsSize,
          billingPeriod: input.billingPeriod,
          // The term the sweep COMPUTED and stored on the job row. Must be
          // forwarded: the purchase default is monthly now, so a stalled
          // term_renewal or contract_upgrade job that falls through to a full
          // re-provision would otherwise buy a monthly box and quietly defeat
          // the sweep that enqueued it. This object is rebuilt field by field
          // rather than spread, so anything not listed here is dropped.
          hostingerTerm: input.hostingerTerm,
          suppressOwnerNotify: input.suppressOwnerNotify,
          skipPoolAdopt: input.skipPoolAdopt,
          notifyOpsNewSignup: input.suppressOwnerNotify !== true,
          deployBudgetStartedAtMs: budgetStartedAtMs
        });
        // Same post-success persistence the webhook's inline runner does,
        // without it a watchdog-recovered signup would be missing the
        // Hostinger billing linkage the cancel lifecycle needs.
        if (out.hostingerBillingSubscriptionId) {
          try {
            const sub = await getSubscription(input.businessId);
            if (sub) {
              await updateSubscription(sub.id, {
                hostinger_billing_subscription_id: out.hostingerBillingSubscriptionId
              });
            }
          } catch (err) {
            logger.warn("watchdog: hostinger_billing_subscription_id persist failed", {
              businessId: input.businessId,
              error: err instanceof Error ? err.message : String(err)
            });
          }
        }
        return out;
      }
    });

    if (result.kind !== "idle" || result.exhaustedFailed) {
      logger.info("provisioning watchdog tick", result);
      // Telemetry so ops dashboards/alerts can watch recovery activity,
      // a retry firing at all means an inline provision died.
      try {
        const db = await createSupabaseServiceClient();
        await db.rpc("telemetry_record", {
          p_event_type: "provisioning_watchdog_retry",
          p_payload: result
        });
      } catch (err) {
        logger.warn("provisioning watchdog telemetry emit failed", {
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }

    try {
      await alertFromWatchdogResult(result);
    } catch (err) {
      logger.warn("provisioning stuck alert (watchdog result) failed", {
        error: err instanceof Error ? err.message : String(err)
      });
    }

    let stuckScan: { alerted: string[] } = { alerted: [] };
    try {
      stuckScan = await scanAndAlertStuckProvisioning({
        listCandidates: listStuckScanCandidatesFromDb
      });
      if (stuckScan.alerted.length > 0) {
        logger.info("provisioning stuck progress scan alerted", stuckScan);
      }
    } catch (err) {
      logger.warn("provisioning stuck progress scan failed", {
        error: err instanceof Error ? err.message : String(err)
      });
    }

    let planChangeHeal: Awaited<ReturnType<typeof healPlanChangeAftereffects>> = {
      scanned: 0,
      actions: []
    };
    try {
      planChangeHeal = await healPlanChangeAftereffects();
      if (planChangeHeal.actions.length > 0) {
        logger.info("plan-change aftereffects heal", planChangeHeal);
      }
    } catch (err) {
      logger.warn("plan-change aftereffects heal failed", {
        error: err instanceof Error ? err.message : String(err)
      });
    }

    // Plan-change cutover guard: a change-plan or resubscribe webhook run
    // that died past the 30-minute route budget without committing is
    // rolled back here (old box re-pointed, fresh Stripe sub cancelled and
    // its first charge refunded), so a killed run never keeps charging.
    let planChangeRollback: { rolledBack: string[]; errors: string[] } = {
      rolledBack: [],
      errors: []
    };
    try {
      planChangeRollback = await sweepAbandonedPlanChanges();
      if (planChangeRollback.rolledBack.length > 0 || planChangeRollback.errors.length > 0) {
        logger.info("abandoned plan-change rollback", planChangeRollback);
      }
    } catch (err) {
      logger.warn("abandoned plan-change rollback failed", {
        error: err instanceof Error ? err.message : String(err)
      });
    }

    let swapResume: { kicked: string[]; waiting: string[]; errors: string[] } = {
      kicked: [],
      waiting: [],
      errors: []
    };
    try {
      swapResume = await resumePendingSwapsLive();
      if (swapResume.kicked.length > 0 || swapResume.errors.length > 0) {
        logger.info("pending vps swap resume", swapResume);
      }
    } catch (err) {
      logger.warn("pending vps swap resume failed", {
        error: err instanceof Error ? err.message : String(err)
      });
    }

    return successResponse({
      ...result,
      stuckScan,
      planChangeHeal,
      planChangeRollback,
      swapResume
    });
  } catch (err) {
    return handleRouteError(err);
  }
}

async function listStuckScanCandidatesFromDb(): Promise<
  import("@/lib/provisioning/stuck-alert").StuckScanCandidate[]
> {
  const db = await createSupabaseServiceClient();
  const { data: logs, error } = await db
    .from("coworker_logs")
    .select("business_id, created_at, status, log_payload")
    .eq("task_type", "provisioning")
    .order("created_at", { ascending: false })
    .limit(200);

  if (error) throw new Error(`stuck scan logs: ${error.message}`);
  if (!logs?.length) return [];

  const latestByBiz = new Map<string, (typeof logs)[number]>();
  for (const row of logs) {
    const id = row.business_id as string;
    if (!latestByBiz.has(id)) latestByBiz.set(id, row);
  }

  const businessIds = [...latestByBiz.keys()];
  const { data: businesses } = await db
    .from("businesses")
    .select("id, status")
    .in("id", businessIds);
  const statusById = new Map(
    (businesses ?? []).map((b) => [b.id as string, (b.status as string) ?? null])
  );

  const { data: jobs } = await db
    .from("provisioning_jobs")
    .select("business_id, status, purpose")
    .in("business_id", businessIds);
  const jobById = new Map(
    (jobs ?? []).map((j) => [
      j.business_id as string,
      {
        status: (j.status as string) ?? null,
        purpose: (j.purpose as string) ?? "signup"
      }
    ])
  );

  const out: import("@/lib/provisioning/stuck-alert").StuckScanCandidate[] = [];
  for (const [businessId, row] of latestByBiz) {
    const payload = (row.log_payload ?? {}) as {
      phase?: unknown;
      percent?: unknown;
    };
    if (payload.phase === "ops_provisioning_stuck_alert_sent") continue;
    out.push({
      businessId,
      phase: typeof payload.phase === "string" ? payload.phase : "",
      percent: typeof payload.percent === "number" ? payload.percent : 0,
      updatedAt: row.created_at as string,
      logStatus: (row.status as string) ?? null,
      businessStatus: statusById.get(businessId) ?? null,
      purpose: jobById.get(businessId)?.purpose ?? "signup",
      jobStatus: jobById.get(businessId)?.status ?? null
    });
  }
  return out;
}

// Every run lands in public.cron_sweep_runs; see src/lib/cron/sweep-run.ts.
export const POST = withSweepRun("provisioning-retry", runSweep);
