/**
 * POST /api/admin/ops/jobs/:jobId/resume
 *
 * Kicks the worker again. A live lease is left alone (the claim returns
 * busy). Use this when a chain died and the lease has expired.
 */
import { z } from "zod";
import { requireAdmin } from "@/lib/auth";
import { kickAdminOpsWorker } from "@/lib/admin/ops-kick";
import { getAdminOpsJob, toPublicOpsJob } from "@/lib/admin/ops-jobs";
import { secretValuesFromEnv } from "@/lib/admin/ops-redact";
import { successResponse, errorResponse, handleRouteError } from "@/lib/api-response";

export const dynamic = "force-dynamic";

const paramsSchema = z.object({ jobId: z.string().uuid() });

export async function POST(_request: Request, ctx: { params: Promise<{ jobId: string }> }) {
  try {
    await requireAdmin();
    const { jobId } = paramsSchema.parse(await ctx.params);
    const job = await getAdminOpsJob(jobId);
    if (!job) return errorResponse("NOT_FOUND", "Job not found");
    if (job.status !== "queued" && job.status !== "running" && job.status !== "pending") {
      return errorResponse("CONFLICT", "That job has already finished");
    }
    if (job.lease_until && Date.parse(job.lease_until) > Date.now()) {
      return errorResponse("CONFLICT", "That step is still running");
    }
    const kicked = await kickAdminOpsWorker(job.id);
    return successResponse({
      job: toPublicOpsJob(job, secretValuesFromEnv(process.env)),
      workerStarted: kicked.ok,
      workerNote: kicked.ok ? null : kicked.skipped
    });
  } catch (err) {
    return handleRouteError(err);
  }
}
