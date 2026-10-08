/**
 * GET /api/admin/vps/fleet
 *
 * Admin-only list of fleet redeploy targets: one row per tenant with an
 * active VPS (newest unrotated key per business, same selection rule as the
 * debug fleet scripts). The client drives the sweep by calling each
 * tenant's per-service redeploy endpoint sequentially.
 */
import { requireAdmin } from "@/lib/auth";
import {
  listActiveVpsSshKeys,
  newestKeyPerBusiness
} from "@/lib/db/vps-ssh-keys";
import { getBusiness } from "@/lib/db/businesses";
import { successResponse, handleRouteError } from "@/lib/api-response";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await requireAdmin();
    const keys = newestKeyPerBusiness(await listActiveVpsSshKeys());
    const targets = [];
    for (const key of keys) {
      const business = await getBusiness(key.business_id);
      targets.push({
        businessId: key.business_id,
        businessName: business?.name ?? key.business_id,
        vpsId: key.hostinger_vps_id,
        tier: business?.tier ?? null,
        status: business?.status ?? null
      });
    }
    return successResponse({ targets });
  } catch (err) {
    return handleRouteError(err);
  }
}
