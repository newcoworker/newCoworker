/**
 * GET /api/admin/ops/jobs/:jobId
 *
 * Admin + MFA. Returns one job with a redacted log.
 */
import { z } from "zod";
import { requireAdmin } from "@/lib/auth";
import { getAdminOpsJob, toPublicOpsJob } from "@/lib/admin/ops-jobs";
import { secretValuesFromEnv } from "@/lib/admin/ops-redact";
import { successResponse, errorResponse, handleRouteError } from "@/lib/api-response";

export const dynamic = "force-dynamic";

const paramsSchema = z.object({ jobId: z.string().uuid() });

export async function GET(_request: Request, ctx: { params: Promise<{ jobId: string }> }) {
  try {
    await requireAdmin();
    const { jobId } = paramsSchema.parse(await ctx.params);
    const job = await getAdminOpsJob(jobId);
    if (!job) return errorResponse("NOT_FOUND", "Job not found");
    return successResponse({ job: toPublicOpsJob(job, secretValuesFromEnv(process.env)) });
  } catch (err) {
    return handleRouteError(err);
  }
}
