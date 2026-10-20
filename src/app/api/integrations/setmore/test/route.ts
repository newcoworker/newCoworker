/**
 * POST /api/integrations/setmore/test
 *
 * Writes a sample Setmore cancellation and deletes it. No AiFlow, no text.
 */
import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { rateLimit } from "@/lib/rate-limit";
import { runSetmoreWebhookTest } from "@/lib/setmore/deliver";

export const dynamic = "force-dynamic";

const TEST_RATE = { interval: 60 * 1000, maxRequests: 10 };

export async function POST(request: Request) {
  try {
    const body = z.object({ businessId: z.string().uuid() }).parse(await request.json());
    const user = await getAuthUser();
    if (!user?.email) return errorResponse("UNAUTHORIZED", "Authentication required");
    if (!user.isAdmin) await requireBusinessRole(body.businessId, "manage_settings");
    const limiter = rateLimit(`setmore-test:${body.businessId}`, TEST_RATE);
    if (!limiter.success) return errorResponse("CONFLICT", "Rate limit exceeded, retry shortly.", 429);
    const result = await runSetmoreWebhookTest(body.businessId);
    return successResponse(result);
  } catch (err) {
    return handleRouteError(err);
  }
}
