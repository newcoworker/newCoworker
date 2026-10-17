/**
 * POST /api/admin/vps/:businessId/retry-term-renewal
 *
 * Admin-only retry of one failed term-renewal migration. The daily sweep
 * will not retry it (one migration per run, then a 168h cooldown that a
 * failed payment still trips). This route takes the business id from the
 * path and no other tenant.
 *
 * Eligibility is decided before the 202. The purchase runs in `after()`
 * through migrateTenantToFreshBox, the same engine as the sweep, and the
 * migration lock is claimed for the whole background run. A failure before
 * cutover leaves the old box running and renewing.
 */

import { after } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/auth";
import { getBusiness } from "@/lib/db/businesses";
import {
  getSubscription,
  listSubscriptionTiersForBusiness,
  updateSubscription
} from "@/lib/db/subscriptions";
import { getActiveVpsSshKey } from "@/lib/db/vps-ssh-keys";
import { tryClaimVpsMigration, releaseVpsMigrationLock } from "@/lib/db/vps-migration-locks";
import {
  listVpsInventoryForBusiness,
  markVpsNeverRenew,
  releaseVpsToPool
} from "@/lib/db/vps-inventory";
import { getProvisioningJob } from "@/lib/provisioning/jobs";
import { backupBusinessData, restoreBusinessData } from "@/lib/hostinger/data-migration";
import { HostingerClient, DEFAULT_HOSTINGER_BASE_URL } from "@/lib/hostinger/client";
import { orchestrateProvisioning } from "@/lib/provisioning/orchestrate";
import {
  assessTermRenewalRetry,
  retryFailedTermRenewal,
  type TermRenewalRetryDeps
} from "@/lib/vps/term-renewal-retry";
import { sendOpsHardwareMigrationEmail } from "@/lib/email/ops-notify";
import { successResponse, errorResponse, handleRouteError } from "@/lib/api-response";
import { logger } from "@/lib/logger";

// Same ceiling as migrate-size and the term-renewal sweep: the purchase
// runs for minutes after the 202.
export const maxDuration = 1800;

const paramsSchema = z.object({ businessId: z.string().uuid() });

function hostingerClient(): HostingerClient {
  return new HostingerClient({
    baseUrl: process.env.HOSTINGER_API_BASE_URL ?? DEFAULT_HOSTINGER_BASE_URL,
    token: process.env.HOSTINGER_API_TOKEN ?? ""
  });
}

function retryDeps(): TermRenewalRetryDeps {
  return {
    getProvisioningJob,
    listInventoryForBusiness: listVpsInventoryForBusiness,
    listSubscriptionTiers: listSubscriptionTiersForBusiness,
    getBusiness,
    getSubscription,
    updateSubscription,
    getActiveVpsSshKey,
    hostinger: hostingerClient(),
    backupBusinessData,
    restoreBusinessData,
    orchestrateProvisioning,
    releaseVpsToPool,
    markVpsNeverRenew,
    sendOpsEmail: sendOpsHardwareMigrationEmail
  };
}

export async function POST(
  _request: Request,
  ctx: { params: Promise<{ businessId: string }> }
) {
  try {
    const admin = await requireAdmin();
    const { businessId } = paramsSchema.parse(await ctx.params);
    const requestedBy = admin.email ?? admin.userId;
    const budgetStartedAtMs = Date.now();
    const deps = retryDeps();

    const assessment = await assessTermRenewalRetry(businessId, deps);
    if (!assessment.ok) {
      if (assessment.httpStatus === "not_found") {
        return errorResponse("NOT_FOUND", assessment.detail);
      }
      return errorResponse("CONFLICT", assessment.detail);
    }

    const claimed = await tryClaimVpsMigration(businessId, requestedBy, assessment.vpsSize);
    if (!claimed) {
      return errorResponse(
        "CONFLICT",
        "A hardware migration for this business is already in flight; wait for its ops email"
      );
    }

    logger.info("admin term-renewal retry requested", {
      businessId,
      fromSize: assessment.fromSize,
      toSize: assessment.vpsSize,
      requestedBy
    });

    after(async () => {
      try {
        const outcome = await retryFailedTermRenewal(
          { businessId, requestedBy, budgetStartedAtMs },
          deps
        );
        if (!outcome.ok) {
          logger.error("admin term-renewal retry failed (background)", {
            businessId,
            error: outcome.detail
          });
        }
      } catch (err) {
        logger.error("admin term-renewal retry crashed (background)", {
          businessId,
          error: err instanceof Error ? err.message : String(err)
        });
        await sendOpsHardwareMigrationEmail({
          phase: "failed",
          businessId,
          businessName: assessment.businessName,
          requestedBy,
          fromSize: assessment.fromSize,
          toSize: assessment.vpsSize,
          detail: `Unexpected crash before the term-renewal retry could report: ${
            err instanceof Error ? err.message : String(err)
          }`
        });
      } finally {
        try {
          await releaseVpsMigrationLock(businessId);
        } catch (releaseErr) {
          logger.warn("admin term-renewal retry lock release failed", {
            businessId,
            error: releaseErr instanceof Error ? releaseErr.message : String(releaseErr)
          });
        }
      }
    });

    return successResponse(
      {
        accepted: true,
        businessId,
        fromSize: assessment.fromSize,
        toSize: assessment.vpsSize
      },
      202
    );
  } catch (err) {
    return handleRouteError(err);
  }
}
