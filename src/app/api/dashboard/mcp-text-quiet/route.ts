/**
 * Hold MCP texts in quiet hours: the owner's on/off switch.
 *
 * PUT { businessId, enabled } → flip
 * `businesses.mcp_sms_quiet_hours_enabled`.
 *
 * There is no GET: the Business settings page server-renders the current
 * value, so a read endpoint would be a second source of truth for one
 * boolean.
 *
 * `manage_settings` (owner or manager; platform admin passes) and an explicit
 * businessId, so an admin in view-as flips the tenant they are viewing rather
 * than their own. Same shape as the Facebook publish route.
 */
import { z } from "zod";
import { requireBusinessRole } from "@/lib/auth";
import { updateMcpTextQuietEnabled } from "@/lib/db/businesses";
import { successResponse, errorResponse, handleRouteError } from "@/lib/api-response";

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  businessId: z.string().uuid(),
  enabled: z.boolean()
});

export async function PUT(request: Request) {
  try {
    const body = bodySchema.parse(await request.json());
    await requireBusinessRole(body.businessId, "manage_settings");
    await updateMcpTextQuietEnabled(body.businessId, body.enabled);
    return successResponse({ enabled: body.enabled });
  } catch (err) {
    if (err instanceof z.ZodError) {
      return errorResponse("VALIDATION_ERROR", err.issues[0]?.message ?? "Invalid body");
    }
    return handleRouteError(err);
  }
}
