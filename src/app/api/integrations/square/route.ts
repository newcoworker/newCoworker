/**
 * Owner-facing Square connection.
 *
 *   GET    ?businessId=  connection state, no token material
 *   DELETE {businessId} cancel open checkouts, revoke, delete the row
 *
 * Connect is the browser OAuth flow under /api/integrations/square/connect.
 */
import { z } from "zod";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { getPublicSquareConnection } from "@/lib/db/square-connections";
import { disconnectSquare } from "@/lib/square/disconnect";

const businessIdSchema = z.string().uuid();

async function authorize(businessId: string) {
  const user = await getAuthUser();
  if (!user?.email) return null;
  if (!user.isAdmin) {
    await requireBusinessRole(businessId, "manage_settings");
  }
  return user;
}

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const parsed = businessIdSchema.safeParse(url.searchParams.get("businessId"));
    if (!parsed.success) {
      return errorResponse("VALIDATION_ERROR", "businessId is required");
    }
    const user = await authorize(parsed.data);
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");
    const row = await getPublicSquareConnection(parsed.data);
    return successResponse(row);
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function DELETE(request: Request) {
  try {
    const body = z.object({ businessId: z.string().uuid() }).parse(await request.json());
    const user = await authorize(body.businessId);
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");
    await disconnectSquare(body.businessId);
    return successResponse({ deleted: true });
  } catch (err) {
    return handleRouteError(err);
  }
}
