/**
 * SMS short links: the owner's on/off switch plus never-shorten domains.
 *
 * PUT { businessId, enabled, neverShortenDomains } → writes
 * `businesses.sms_shortening_enabled` and
 * `businesses.sms_never_shorten_domains` for that business. Both fields
 * are required on every write: the Settings card always sends the pair,
 * so a partial write can never leave the switch and the list out of
 * sync with what the owner saw.
 *
 * Domain entries are normalized server-side (lowercase, no www, no
 * scheme, invalid entries dropped, deduped) by
 * updateSmsShorteningSettings, and the route caps the list at 50 entries
 * so a pasted block cannot grow the column unboundedly.
 *
 * `manage_settings` (owner or manager; platform admin passes) and an
 * explicit businessId, so an admin in view-as flips the tenant they are
 * viewing rather than their own. Same shape as the Facebook publish
 * route. There is no GET: the Channels page server-renders the current
 * values, so a read endpoint would be a second source of truth.
 */
import { z } from "zod";
import { requireBusinessRole } from "@/lib/auth";
import { updateSmsShorteningSettings } from "@/lib/db/businesses";
import { successResponse, errorResponse, handleRouteError } from "@/lib/api-response";

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  businessId: z.string().uuid(),
  enabled: z.boolean(),
  neverShortenDomains: z.array(z.string().max(253)).max(50)
});

export async function PUT(request: Request) {
  try {
    const body = bodySchema.parse(await request.json());
    await requireBusinessRole(body.businessId, "manage_settings");
    await updateSmsShorteningSettings(body.businessId, {
      shorteningEnabled: body.enabled,
      neverShortenDomains: body.neverShortenDomains
    });
    return successResponse({
      enabled: body.enabled,
      neverShortenDomains: body.neverShortenDomains
    });
  } catch (err) {
    if (err instanceof z.ZodError) {
      return errorResponse("VALIDATION_ERROR", err.issues[0]?.message ?? "Invalid body");
    }
    return handleRouteError(err);
  }
}
