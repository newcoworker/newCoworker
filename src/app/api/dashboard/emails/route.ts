/**
 * Paged email activity.
 *
 * GET /api/dashboard/emails?businessId=&cursor=&sort=&dir=&q=&view=&folder=&label=&mailbox=&address=
 *   → { rows, nextCursor }
 *
 * The first page is server-rendered. This route is the next page, and the
 * page the client asks for again when the search or the sort changes.
 */

import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { rateLimit } from "@/lib/rate-limit";
import { listEmailLogPage } from "@/lib/db/email-log";
import {
  coerceEmailsFiltersForMailbox,
  emailListFiltersFromView,
  parseEmailsViewFilter
} from "@/lib/dashboard/email-filters";
import { DASHBOARD_PAGE_SIZE } from "@/lib/dashboard/keyset";

export const dynamic = "force-dynamic";

const RATE = { interval: 60 * 1000, maxRequests: 60 };

const querySchema = z.object({
  businessId: z.string().uuid(),
  cursor: z.string().max(500).optional(),
  sort: z.enum(["created_at", "subject", "importance"]).optional(),
  dir: z.enum(["asc", "desc"]).optional(),
  q: z.string().max(200).optional(),
  view: z.string().max(40).optional(),
  folder: z.string().max(120).optional(),
  label: z.string().max(120).optional(),
  mailbox: z.string().max(80).optional(),
  address: z.string().max(320).optional()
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
      q: url.searchParams.get("q") ?? undefined,
      view: url.searchParams.get("view") ?? undefined,
      folder: url.searchParams.get("folder") ?? undefined,
      label: url.searchParams.get("label") ?? undefined,
      mailbox: url.searchParams.get("mailbox") ?? undefined,
      address: url.searchParams.get("address") ?? undefined
    });
    if (!user.isAdmin) await requireBusinessRole(parsed.businessId, "operate_messages");
    const limiter = rateLimit(`dashboard-emails:${parsed.businessId}:${user.userId}`, RATE);
    if (!limiter.success) {
      return errorResponse("CONFLICT", "Too many requests, please slow down.", 429);
    }
    const mailbox = parsed.mailbox ?? "";
    const { view, folder } = coerceEmailsFiltersForMailbox({
      view: parseEmailsViewFilter(parsed.view),
      folder: parsed.folder ?? "",
      mailbox
    });
    const filters = emailListFiltersFromView({
      view,
      folder,
      label: parsed.label ?? "",
      mailbox,
      limit: DASHBOARD_PAGE_SIZE
    });
    const page = await listEmailLogPage(parsed.businessId, {
      ...filters,
      cursor: parsed.cursor ?? null,
      query: parsed.q ?? null,
      sort: parsed.sort,
      dir: parsed.dir,
      ourAddress: parsed.address
    });
    return successResponse({ rows: page.rows, nextCursor: page.nextCursor });
  } catch (err) {
    return handleRouteError(err);
  }
}
