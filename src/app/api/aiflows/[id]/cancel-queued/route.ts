/**
 * Cancel every queued run of one flow.
 *
 * Owners and admins (requireBusinessRole manage_aiflows). Uses the same
 * cancel semantics as stopping a single run: status becomes canceled, and
 * context.canceled records who stopped it. Runs that are already running
 * or waiting stay in flight. Other flows are not touched.
 */
import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { cancelQueuedFlowRuns } from "@/lib/ai-flows/db";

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
    await requireBusinessRole(body.businessId, "manage_aiflows");
    const canceled = await cancelQueuedFlowRuns({
      businessId: body.businessId,
      flowId: id,
      canceledBy: user.userId ?? null,
      reason: "cancel_queued",
      stepZeroOnly: false
    });
    return successResponse({ flowId: id, canceled });
  } catch (err) {
    return handleRouteError(err);
  }
}
