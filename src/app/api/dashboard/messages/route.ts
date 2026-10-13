/**
 * Paged text threads.
 *
 * GET /api/dashboard/messages?businessId=&cursor=&sort=&dir=&q=
 *   → { rows, nextCursor }
 */

import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { rateLimit } from "@/lib/rate-limit";
import { listSmsThreadPage } from "@/lib/dashboard/sms-threads";

export const dynamic = "force-dynamic";

const RATE = { interval: 60 * 1000, maxRequests: 60 };

const querySchema = z.object({
  businessId: z.string().uuid(),
  cursor: z.string().max(500).optional(),
  sort: z.enum(["lastMessageAt", "name", "messageCount"]).optional(),
  dir: z.enum(["asc", "desc"]).optional(),
  q: z.string().max(200).optional()
});

export async function GET(request: Request) {
  try {
    const user = await getAuthUser();
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");
    const url = new URL(request.url);
    const parsed = querySchema.parse({
      businessId: url.searchParams.get("businessId") ?? "",
      cursor: url.searchParams.get("cursor") ?? undefined,
      sort: url.searchParams.get("sort") ?? undefined,
      dir: url.searchParams.get("dir") ?? undefined,
      q: url.searchParams.get("q") ?? undefined
    });
    if (!user.isAdmin) await requireBusinessRole(parsed.businessId, "operate_messages");
    const limiter = rateLimit(`dashboard-messages-index:${parsed.businessId}:${user.userId}`, RATE);
    if (!limiter.success) {
      return errorResponse("CONFLICT", "Too many requests, please slow down.", 429);
    }
    const page = await listSmsThreadPage(parsed.businessId, {
      cursor: parsed.cursor ?? null,
      sort: parsed.sort,
      dir: parsed.dir,
      query: parsed.q ?? null
    });
    return successResponse({
      nextCursor: page.nextCursor,
      rows: page.rows.map((row) => ({
        customerE164: row.e164,
        name: row.display_name?.trim() || row.e164,
        badgeKind: row.badge_kind,
        lastMessage: row.preview,
        lastMessageAt: row.last_at,
        messageCount: row.message_count
      }))
    });
  } catch (err) {
    return handleRouteError(err);
  }
}
