/**
 * Over-cap behavior setting.
 *
 * The owner chooses what happens when the AI budget is used up:
 * 'local' keeps replying on the free local model (default), 'pause' stops
 * AI-generated replies until more usage is bought. Switchable any time,
 * even before the cap is hit. No precondition: unlike Safe Mode there is
 * nothing to validate, the choice only changes which over-cap path the
 * routers take.
 */

import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { setOverCapBehavior } from "@/lib/db/businesses";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";

const bodySchema = z.object({
  businessId: z.string().uuid(),
  behavior: z.enum(["local", "pause"])
});

export async function POST(request: Request) {
  try {
    const user = await getAuthUser();
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");

    const body = bodySchema.parse(await request.json());

    if (!user.isAdmin) await requireBusinessRole(body.businessId, "manage_settings");

    await setOverCapBehavior(body.businessId, body.behavior);
    return successResponse({ overCapBehavior: body.behavior });
  } catch (err) {
    return handleRouteError(err);
  }
}
