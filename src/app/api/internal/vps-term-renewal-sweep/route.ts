/**
 * Internal, cron-triggered fleet term-renewal sweep.
 *
 * Call chain: pg_cron (daily) → Edge fn `vps-term-renewal-sweep` → this route.
 * Bearer: `Authorization: Bearer <INTERNAL_CRON_SECRET>`.
 *
 * Migrates at most one Stripe-backed tenant onto a fresh first-period-priced
 * Hostinger box when renewal is approaching and the live catalog undercuts
 * renewal by at least 10%. See src/lib/vps/term-renewal-sweep.ts.
 */

import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, successResponse, handleRouteError } from "@/lib/api-response";
import { withSweepRun } from "@/lib/cron/sweep-run";
import { logger } from "@/lib/logger";
import { listBusinesses } from "@/lib/db/businesses";
import {
  listBusinessIdsWithLiveSubscription,
  listSubscriptionsByBusinessIds,
  listSubscriptionTiersByBusinessIds,
  getSubscription,
  updateSubscription
} from "@/lib/db/subscriptions";
import {
  releaseVpsToPool,
  markVpsNeverRenew
} from "@/lib/db/vps-inventory";
import {
  hasActiveVpsMigrationLock,
  tryClaimVpsMigration,
  releaseVpsMigrationLock
} from "@/lib/db/vps-migration-locks";
import { getBusiness } from "@/lib/db/businesses";
import { getActiveVpsSshKey } from "@/lib/db/vps-ssh-keys";
import { backupBusinessData, restoreBusinessData } from "@/lib/hostinger/data-migration";
import { HostingerClient, DEFAULT_HOSTINGER_BASE_URL } from "@/lib/hostinger/client";
import { orchestrateProvisioning } from "@/lib/provisioning/orchestrate";
import { runTermRenewalSweep } from "@/lib/vps/term-renewal-sweep";
import { sendOpsHardwareMigrationEmail } from "@/lib/email/ops-notify";
import { recordFailure } from "@/lib/db/system-logs";
import { applyHostingerListFlakePaging } from "@/lib/vps/hostinger-list-load";

export const maxDuration = 1800;
export const runtime = "nodejs";

async function runSweep(request: Request): Promise<Response> {
  if (!assertCronAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }
  try {
    const hostinger = new HostingerClient({
      /* c8 ignore next 2 -- trivial env-default fallbacks */
      baseUrl: process.env.HOSTINGER_API_BASE_URL ?? DEFAULT_HOSTINGER_BASE_URL,
      token: process.env.HOSTINGER_API_TOKEN ?? ""
    });

    const sweepResult = await runTermRenewalSweep(
      {
        listBusinesses,
        listBusinessIdsWithLiveSubscription,
        listSubscriptionsByBusinessIds,
        listSubscriptionTiersByBusinessIds,
        listCatalog: () => hostinger.listCatalog("VPS"),
        listBillingSubscriptions: () => hostinger.listBillingSubscriptions(),
        hasActiveVpsMigrationLock,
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
      },
      // KYP, Nov 27 2026: one phase per invocation, so no single run can
      // hit the 30-minute Vercel cap the way the all-in-one migration did.
      // The watchdog resumes the next persisted phase on its next tick.
      { chunked: true }
    );
    const result = await applyHostingerListFlakePaging(
      sweepResult,
      "vps-term-renewal-sweep",
      recordFailure
    );

    logger.info("vps term-renewal sweep complete", {
      checked: result.checked,
      skippedEconomics: result.skippedEconomics,
      migrated: result.migrated,
      findings: result.findings.length,
      hostingerUnavailable: result.hostingerUnavailable ?? null
    });

    return successResponse(result);
  } catch (err) {
    return handleRouteError(err);
  }
}

// Every run lands in public.cron_sweep_runs; see src/lib/cron/sweep-run.ts.
export const POST = withSweepRun("vps-term-renewal-sweep", runSweep);
