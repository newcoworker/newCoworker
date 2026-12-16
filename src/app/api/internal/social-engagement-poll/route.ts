/**
 * Backfill Facebook and Instagram comments and Facebook Page reviews for
 * one business. Webhooks are the live path. This route is the poll the
 * same ingest uses, so a missed delivery can be caught up without a
 * second reply (the external id is unique).
 *
 * Bearer: `Authorization: Bearer <INTERNAL_CRON_SECRET>` (assertCronAuth).
 *
 * POST { businessId }
 */
import { z } from "zod";
import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { pollBusinessSocialEngagement } from "@/lib/social/engagement-runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.object({
  businessId: z.string().uuid()
});

export async function POST(request: Request) {
  if (!assertCronAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }
  try {
    const body = bodySchema.parse(await request.json());
    const summary = await pollBusinessSocialEngagement(body.businessId);
    return successResponse(summary);
  } catch (err) {
    return handleRouteError(err);
  }
}
