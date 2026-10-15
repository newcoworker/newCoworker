/**
 * Businesses the signed-in owner can open in the extension.
 * Same set the dashboard switcher shows, limited to people who can chat.
 */

import { NextResponse } from "next/server";
import { can } from "@/lib/authz/policy";
import { listAccessibleBusinesses } from "@/lib/dashboard/active-business";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { applyExtensionCors } from "@/lib/extension/cors";
import { authUserFromAccessToken, readBearerToken } from "@/lib/extension/tokens";

export const dynamic = "force-dynamic";

function json(request: Request, response: Response): Response {
  return applyExtensionCors(request, response);
}

export function OPTIONS(request: Request) {
  return json(request, new NextResponse(null, { status: 204 }));
}

export async function GET(request: Request) {
  try {
    const user = authUserFromAccessToken(readBearerToken(request.headers.get("authorization")) ?? "");
    if (!user || !user.email) {
      return json(request, errorResponse("UNAUTHORIZED", "Authentication required"));
    }
    const accessible = await listAccessibleBusinesses(user);
    const businesses = accessible
      .filter((row) => can(row.role, "operate_messages"))
      .map((row) => ({ id: row.businessId, name: row.name, role: row.role }));
    return json(request, successResponse({ businesses, user: { id: user.userId, email: user.email } }));
  } catch (err) {
    return json(request, handleRouteError(err));
  }
}
