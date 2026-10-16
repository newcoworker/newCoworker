/**
 * Poll one dashboard chat job from the extension.
 * Ownership is the job row's business, not a business id in the query.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { getChatJobById, serializeChatJobStatus } from "@/lib/db/dashboard-chat-jobs";
import { assertCanOperateMessages } from "@/lib/extension/access";
import { applyExtensionCors } from "@/lib/extension/cors";
import { authUserFromAccessToken, readBearerToken } from "@/lib/extension/tokens";

export const dynamic = "force-dynamic";

const jobIdSchema = z.string().uuid();

function json(request: Request, response: Response): Response {
  return applyExtensionCors(request, response);
}

export function OPTIONS(request: Request) {
  return json(request, new NextResponse(null, { status: 204 }));
}

export async function GET(request: Request, context: { params: Promise<{ jobId: string }> }) {
  try {
    const user = authUserFromAccessToken(readBearerToken(request.headers.get("authorization")) ?? "");
    if (!user) return json(request, errorResponse("UNAUTHORIZED", "Authentication required"));

    const { jobId: rawJobId } = await context.params;
    const jobId = jobIdSchema.parse(rawJobId);
    const job = await getChatJobById(jobId);
    if (!job) return json(request, errorResponse("NOT_FOUND", "Job not found"));
    if (!user.isAdmin) await assertCanOperateMessages(user, job.business_id);

    return json(request, successResponse(serializeChatJobStatus(job)));
  } catch (err) {
    return json(request, handleRouteError(err));
  }
}
