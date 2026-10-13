/**
 * Paged call history.
 *
 * GET /api/dashboard/calls?businessId=&cursor=&sort=&dir=&q=
 *   → { rows, nextCursor }
 *
 * The first page is server-rendered. This route is the next page, and the
 * page the client asks for again when the search or the sort changes.
 */

import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { rateLimit } from "@/lib/rate-limit";
import { listCallHistoryPage } from "@/lib/dashboard/call-history";
import { callerLabel } from "@/components/dashboard/voice-transcript-helpers";

export const dynamic = "force-dynamic";

const RATE = { interval: 60 * 1000, maxRequests: 60 };

const querySchema = z.object({
  businessId: z.string().uuid(),
  cursor: z.string().max(500).optional(),
  sort: z.enum(["startedAt", "label", "direction", "status"]).optional(),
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
    const limiter = rateLimit(`dashboard-calls:${parsed.businessId}:${user.userId}`, RATE);
    if (!limiter.success) {
      return errorResponse("CONFLICT", "Too many requests, please slow down.", 429);
    }
    const page = await listCallHistoryPage(parsed.businessId, {
      cursor: parsed.cursor ?? null,
      sort: parsed.sort,
      dir: parsed.dir,
      query: parsed.q ?? null
    });
    return successResponse({
      nextCursor: page.nextCursor,
      rows: page.rows.map((row) => ({
        id: row.id,
        label: row.display_name?.trim() || callerLabel(row.caller_e164),
        e164: row.caller_e164,
        badgeKind: row.badge_kind,
        status: row.status,
        direction: row.direction,
        callKind: row.call_kind,
        forwardedTo: row.forwarded_to_e164,
        startedAt: row.started_at,
        endedAt: row.ended_at,
        summary: row.summary ?? null,
        sentiment: row.sentiment ?? null,
        answeringMachineResult: row.answering_machine_result ?? null,
        voicemailLeft: row.voicemail_left === true
      }))
    });
  } catch (err) {
    return handleRouteError(err);
  }
}
