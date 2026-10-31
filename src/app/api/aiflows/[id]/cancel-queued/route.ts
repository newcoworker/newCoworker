/**
 * Cancel queued first sends of one flow.
 *
 * Owners, and the platform admin only after MFA (hasAdminMfa via
 * requireBusinessRole manage_aiflows). By default only
 * queued step-0 runs are canceled. `includeInFlight: true` also cancels
 * queued runs past step 0 (a follow-up that is still queued). Uses the same
 * cancel semantics as stopping a single run. Runs that are running or
 * waiting stay in flight. Other flows are not touched.
 */
import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { cancelQueuedFlowRuns } from "@/lib/ai-flows/db";

const idSchema = z.string().uuid();
const bodySchema = z.object({
  businessId: z.string().uuid(),
  includeInFlight: z.boolean().optional()
});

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
    const canceled = await cancelQueuedFlowRuns({
      businessId: body.businessId,
      flowId: id,
      canceledBy: user.userId ?? null,
      reason: "cancel_queued",
      ...(body.includeInFlight === true ? { includeInFlight: true } : {})
    });
    return successResponse({ flowId: id, canceled });
  } catch (err) {
    return handleRouteError(err);
  }
}
