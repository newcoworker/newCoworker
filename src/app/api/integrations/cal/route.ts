/**
 * Dashboard Cal.com connection.
 *   GET    ?businessId=  public row (no tokens)
 *   DELETE { businessId }  soft-disable
 */
import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { deactivateCalConnection, getPublicCalConnection } from "@/lib/db/cal-connections";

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
    const businessId = businessIdSchema.parse(new URL(request.url).searchParams.get("businessId"));
    const user = await authorize(businessId);
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");
    const connection = await getPublicCalConnection(businessId);
    return successResponse({ connection });
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function DELETE(request: Request) {
  try {
    const body = z.object({ businessId: businessIdSchema }).parse(await request.json());
    const user = await authorize(body.businessId);
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");
    await deactivateCalConnection(body.businessId);
    return successResponse({ disconnected: true });
  } catch (err) {
    return handleRouteError(err);
  }
}
