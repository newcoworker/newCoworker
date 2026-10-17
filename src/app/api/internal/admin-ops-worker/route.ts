/**
 * POST /api/internal/admin-ops-worker
 *
 * Bearer: INTERNAL_CRON_SECRET. Runs one step of an admin ops job, then
 * kicks the next invocation when targets remain. maxDuration covers one
 * box (a full deploy-client SSH is 15 minutes). OPS_LEASE_MS in
 * src/lib/admin/ops-runner.ts must stay longer than this number.
 */
import { after } from "next/server";
import { z } from "zod";
import { assertCronAuth } from "@/lib/cron-auth";
import { liveOpsIo } from "@/lib/admin/ops-live";
import { runAdminOpsInvocation } from "@/lib/admin/ops-runner";
import { successResponse, errorResponse, handleRouteError } from "@/lib/api-response";
import { logger } from "@/lib/logger";

export const dynamic = "force-dynamic";
export const maxDuration = 1800;

const bodySchema = z.object({ jobId: z.string().uuid() });

export async function POST(request: Request) {
  try {
    if (!assertCronAuth(request)) return errorResponse("UNAUTHORIZED", "Unauthorized");
    const json = await request.json().catch(() => null);
    const { jobId } = bodySchema.parse(json);
    after(async () => {
      try {
        await runAdminOpsInvocation(jobId, liveOpsIo());
      } catch (err) {
        logger.error("admin ops worker step failed", {
          jobId,
          errorMessage: err instanceof Error ? err.message : String(err)
        });
      }
    });
    return successResponse({ accepted: true }, 202);
  } catch (err) {
    return handleRouteError(err);
  }
}
