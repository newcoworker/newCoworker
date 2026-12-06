/**
 * Paged Messenger, Instagram, and WhatsApp threads.
 *
 * GET /api/dashboard/messenger?businessId=&cursor=&q=&platform=&pageId=
 *   → { rows, nextCursor }
 */

import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { rateLimit } from "@/lib/rate-limit";
import { listMessengerConversationPage } from "@/lib/messenger/db";
import { listPublicMetaConnections } from "@/lib/db/meta-connections";
import {
  messengerIndexRow,
  metaPageDisplayNames
} from "@/components/dashboard/channel-index-rows";

export const dynamic = "force-dynamic";

const RATE = { interval: 60 * 1000, maxRequests: 60 };

const querySchema = z.object({
  businessId: z.string().uuid(),
  cursor: z.string().max(500).optional(),
  q: z.string().max(200).optional(),
  platform: z.enum(["messenger", "instagram", "whatsapp"]).optional(),
  /** Meta page_id: the inbox Page filter (PR 6). */
  pageId: z.string().max(100).optional()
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
      platform: url.searchParams.get("platform") ?? undefined,
      pageId: url.searchParams.get("pageId") ?? undefined
    });
    if (!user.isAdmin) await requireBusinessRole(parsed.businessId, "view_dashboard");
    const limiter = rateLimit(`dashboard-messenger:${parsed.businessId}:${user.userId}`, RATE);
    if (!limiter.success) {
      return errorResponse("CONFLICT", "Too many requests, please slow down.", 429);
    }
    const page = await listMessengerConversationPage(parsed.businessId, {
      cursor: parsed.cursor ?? null,
      query: parsed.q ?? null,
      platform: parsed.platform,
      pageId: parsed.pageId ?? null
    });
    // The Page badge (PR 6): resolve each thread's page_id to the display
    // name the owner chose (label, else Page name). A failed read leaves
    // the rows unbadged rather than failing the page.
    const connections = await listPublicMetaConnections(parsed.businessId).catch(() => []);
    const pageNames = metaPageDisplayNames(connections);
    return successResponse({
      rows: page.rows.map((row) => messengerIndexRow(row, pageNames.get(row.page_id) ?? null)),
      nextCursor: page.nextCursor
    });
  } catch (err) {
    return handleRouteError(err);
  }
}
