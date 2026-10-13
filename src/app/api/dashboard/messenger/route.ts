/**
 * Paged Messenger, Instagram, and WhatsApp threads.
 *
 * GET /api/dashboard/messenger?businessId=&cursor=&q=&platform=
 *   → { rows, nextCursor }
 */

import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { rateLimit } from "@/lib/rate-limit";
import { listMessengerConversationPage } from "@/lib/messenger/db";
import { messengerIndexRow } from "@/components/dashboard/channel-index-rows";

export const dynamic = "force-dynamic";

const RATE = { interval: 60 * 1000, maxRequests: 60 };

const querySchema = z.object({
  businessId: z.string().uuid(),
  cursor: z.string().max(500).optional(),
  q: z.string().max(200).optional(),
  platform: z.enum(["messenger", "instagram", "whatsapp"]).optional()
});

export async function GET(request: Request) {
  try {
    const user = await getAuthUser();
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");
    const url = new URL(request.url);
    const parsed = querySchema.parse({
      businessId: url.searchParams.get("businessId") ?? "",
      cursor: url.searchParams.get("cursor") ?? undefined,
      q: url.searchParams.get("q") ?? undefined,
      platform: url.searchParams.get("platform") ?? undefined
    });
    if (!user.isAdmin) await requireBusinessRole(parsed.businessId, "view_dashboard");
    const limiter = rateLimit(`dashboard-messenger:${parsed.businessId}:${user.userId}`, RATE);
    if (!limiter.success) {
      return errorResponse("CONFLICT", "Too many requests, please slow down.", 429);
    }
    const page = await listMessengerConversationPage(parsed.businessId, {
      cursor: parsed.cursor ?? null,
      query: parsed.q ?? null,
      platform: parsed.platform
    });
    return successResponse({
      rows: page.rows.map(messengerIndexRow),
      nextCursor: page.nextCursor
    });
  } catch (err) {
    return handleRouteError(err);
  }
}
