/**
 * Always-allow rules for routine owner approvals.
 *
 * GET lists the live rules. POST { businessId, ruleId } revokes one.
 * Grants happen when the owner replies "always allow" to a held action.
 * Destructive and billing actions cannot be granted.
 *
 * Auth: manage_settings (owner or manager). Admins bypass.
 */
import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { listActiveAlwaysAllowRules, revokeAlwaysAllowRule } from "@/lib/owner-approvals/rules";

const revokeSchema = z.object({
  businessId: z.string().uuid(),
  ruleId: z.string().uuid()
});

export async function GET(request: Request) {
  try {
    const user = await getAuthUser();
    if (!user?.email) return errorResponse("UNAUTHORIZED", "Authentication required");
    const businessId = new URL(request.url).searchParams.get("businessId") ?? "";
    if (!z.string().uuid().safeParse(businessId).success) {
      return errorResponse("VALIDATION_ERROR", "businessId is invalid");
    }
    if (!user.isAdmin) await requireBusinessRole(businessId, "manage_settings");
    const rules = await listActiveAlwaysAllowRules(businessId);
    return successResponse({ rules });
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function POST(request: Request) {
  try {
    const user = await getAuthUser();
    if (!user?.email) return errorResponse("UNAUTHORIZED", "Authentication required");
    const body = revokeSchema.parse(await request.json());
    if (!user.isAdmin) await requireBusinessRole(body.businessId, "manage_settings");
    const result = await revokeAlwaysAllowRule({ businessId: body.businessId, ruleId: body.ruleId });
    if (!result.ok) {
      const status = result.reason === "not_found" ? 404 : 500;
      return errorResponse(result.reason === "not_found" ? "NOT_FOUND" : "DB_ERROR", "Could not turn that rule off", status);
    }
    return successResponse({ ok: true }); // pragma: allowlist secret
  } catch (err) {
    return handleRouteError(err);
  }
}
