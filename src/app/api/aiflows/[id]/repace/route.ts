/**
 * Re-pace one flow's queued drip sends.
 *
 * Owners, and the platform admin only after MFA (hasAdminMfa via
 * requireBusinessRole manage_aiflows). Recomputes slots
 * for queued step-0 drip runs of THIS flow only, in created_at order, spaced
 * by the flow's interval, starting now or at the next open window. Runs past
 * step 0, follow-up holds, and other flows are not touched.
 */
import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { repaceFlowDrip } from "@/lib/ai-flows/db";

const idSchema = z.string().uuid();
const bodySchema = z.object({ businessId: z.string().uuid() });

type Ctx = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Ctx) {
  try {
    const user = await getAuthUser();
    if (!user?.email) return errorResponse("UNAUTHORIZED", "Authentication required");
    const { id } = await params;
    if (!idSchema.safeParse(id).success) {
      return errorResponse("VALIDATION_ERROR", "id is invalid");
    }
    const body = bodySchema.parse(await request.json());
    await requireBusinessRole(body.businessId, "manage_aiflows", { adminRequiresMfa: true });
    const result = await repaceFlowDrip({ businessId: body.businessId, flowId: id });
    return successResponse({
      flowId: result.flowId,
      updated: result.updated,
      skipped: result.skipped
    });
  } catch (err) {
    if (err instanceof Error && /flow not found/.test(err.message)) {
      return errorResponse("NOT_FOUND", "AiFlow not found");
    }
    if (err instanceof Error && /no drip interval/.test(err.message)) {
      return errorResponse("VALIDATION_ERROR", "This automation has no drip interval");
    }
    return handleRouteError(err);
  }
}
