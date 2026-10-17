/**
 * POST /api/admin/ops/jobs/:jobId/cancel
 *
 * Stops a queued or running job before the next target. The target already
 * in flight finishes or is left marked interrupted.
 */
import { z } from "zod";
import { requireAdmin } from "@/lib/auth";
import { cancelAdminOpsJob, toPublicOpsJob } from "@/lib/admin/ops-jobs";
import { secretValuesFromEnv } from "@/lib/admin/ops-redact";
import { successResponse, errorResponse, handleRouteError } from "@/lib/api-response";

export const dynamic = "force-dynamic";

const paramsSchema = z.object({ jobId: z.string().uuid() });

export async function POST(_request: Request, ctx: { params: Promise<{ jobId: string }> }) {
  try {
    await requireAdmin();
    const { jobId } = paramsSchema.parse(await ctx.params);
    const job = await cancelAdminOpsJob(jobId, new Date());
    if (!job) return errorResponse("CONFLICT", "That job is not running");
    return successResponse({ job: toPublicOpsJob(job, secretValuesFromEnv(process.env)) });
  } catch (err) {
    return handleRouteError(err);
  }
}
