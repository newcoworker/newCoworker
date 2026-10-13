/**
 * Paged dashboard lists that are one table.
 *
 * GET /api/dashboard/lists?resource=&businessId=&cursor=&q=&dir=&equals=
 *   equals is a JSON object of extra equality filters (a flow id, a status).
 */

import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { rateLimit } from "@/lib/rate-limit";
import {
  DASHBOARD_RESOURCES,
  listDashboardResourcePage,
  type DashboardResource
} from "@/lib/dashboard/resource-page";

export const dynamic = "force-dynamic";

const RATE = { interval: 60 * 1000, maxRequests: 60 };
const RESOURCES = Object.keys(DASHBOARD_RESOURCES) as [DashboardResource, ...DashboardResource[]];

const querySchema = z.object({
  businessId: z.string().uuid(),
  resource: z.enum(RESOURCES),
  cursor: z.string().max(500).optional(),
  dir: z.enum(["asc", "desc"]).optional(),
  q: z.string().max(200).optional(),
  equals: z.string().max(1000).optional()
});

export async function GET(request: Request) {
  try {
    const user = await getAuthUser();
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");
    const url = new URL(request.url);
    const parsed = querySchema.parse({
      businessId: url.searchParams.get("businessId") ?? "",
      resource: url.searchParams.get("resource") ?? "",
      cursor: url.searchParams.get("cursor") ?? undefined,
      dir: url.searchParams.get("dir") ?? undefined,
      q: url.searchParams.get("q") ?? undefined,
      equals: url.searchParams.get("equals") ?? undefined
    });
    if (!user.isAdmin) await requireBusinessRole(parsed.businessId, "view_dashboard");
    const limiter = rateLimit(`dashboard-lists:${parsed.businessId}:${user.userId}`, RATE);
    if (!limiter.success) {
      return errorResponse("CONFLICT", "Too many requests, please slow down.", 429);
    }
    const equals = parsed.equals
      ? z.record(z.string(), z.string()).parse(JSON.parse(parsed.equals))
      : undefined;
    const page = await listDashboardResourcePage(parsed.businessId, parsed.resource, {
      cursor: parsed.cursor ?? null,
      dir: parsed.dir,
      query: parsed.q ?? null,
      equals
    });
    return successResponse(page);
  } catch (err) {
    return handleRouteError(err);
  }
}
