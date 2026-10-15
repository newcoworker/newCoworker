/**
 * Dashboard chat for the browser extension.
 *
 * Auth is the extension access token. The turn itself is the dashboard
 * chat pipeline: same coworker, same tools, same permissions, same AI
 * spend meter, and the same per-business request cap. An optional page
 * snapshot is attached to this turn only.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { errorResponse, handleRouteError } from "@/lib/api-response";
import { DASHBOARD_CHAT_RATE } from "@/lib/dashboard-chat/rate";
import { handleDashboardChatPost, loadDashboardChatView } from "@/app/api/dashboard/chat/route";
import { assertCanOperateMessages } from "@/lib/extension/access";
import { applyExtensionCors } from "@/lib/extension/cors";
import { isHttpPageUrl, pageContextSchema } from "@/lib/extension/page-context";
import { authUserFromAccessToken, readBearerToken } from "@/lib/extension/tokens";
import { rateLimit } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  businessId: z.string().uuid(),
  message: z.string().trim().min(1, "Message is empty").max(16_000, "Message is too long (max 16000 chars)"),
  threadId: z.string().uuid().optional(),
  newThread: z.boolean().optional(),
  pageContext: pageContextSchema.nullable().optional()
});

function json(request: Request, response: Response): Response {
  return applyExtensionCors(request, response);
}

export function OPTIONS(request: Request) {
  return json(request, new NextResponse(null, { status: 204 }));
}

function userFrom(request: Request) {
  return authUserFromAccessToken(readBearerToken(request.headers.get("authorization")) ?? "");
}

export async function GET(request: Request) {
  try {
    const user = userFrom(request);
    if (!user) return json(request, errorResponse("UNAUTHORIZED", "Authentication required"));
    const businessId = z.string().uuid().parse(new URL(request.url).searchParams.get("businessId") ?? "");
    if (!user.isAdmin) await assertCanOperateMessages(user, businessId);
    const view = await loadDashboardChatView(businessId);
    if (!view) return json(request, errorResponse("NOT_FOUND", "Business not found"));
    return json(request, NextResponse.json({ ok: true, data: view }));
  } catch (err) {
    return json(request, handleRouteError(err));
  }
}

export async function POST(request: Request) {
  try {
    const user = userFrom(request);
    if (!user) return json(request, errorResponse("UNAUTHORIZED", "Authentication required"));

    const body = bodySchema.parse(await request.json());
    if (body.pageContext && !isHttpPageUrl(body.pageContext.url)) {
      return json(request, errorResponse("VALIDATION_ERROR", "Page URL must be an http or https address"));
    }
    if (!user.isAdmin) await assertCanOperateMessages(user, body.businessId);

    const limiter = rateLimit(`dashboard-chat:${body.businessId}`, DASHBOARD_CHAT_RATE);
    if (!limiter.success) {
      return json(
        request,
        errorResponse("CONFLICT", "Too many messages, please wait a minute.", 429)
      );
    }

    const pipeline = new Request("https://internal.invalid/api/dashboard/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        businessId: body.businessId,
        message: body.message,
        ...(body.threadId ? { threadId: body.threadId } : {}),
        ...(body.newThread ? { newThread: true } : {}),
        ...(body.pageContext ? { pageContext: body.pageContext } : {})
      })
    });
    const response = await handleDashboardChatPost(pipeline, {
      user,
      rateLimitAlreadyChecked: true
    });
    return json(request, response);
  } catch (err) {
    return json(request, handleRouteError(err));
  }
}
