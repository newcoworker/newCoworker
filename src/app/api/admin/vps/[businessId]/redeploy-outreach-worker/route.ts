/**
 * POST /api/admin/vps/:businessId/redeploy-outreach-worker
 *
 * Admin-only Outreach (Prospecting) worker redeploy for a single tenant's
 * VPS. Packs `vps/outreach-worker` from THIS deployment's bundle, streams
 * it to the box over SSH, and rebuilds only the outreach-worker container.
 * The box's `.env` (BUSINESS_ID, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
 * is preserved.
 *
 * The outreach-worker is a background worker (no HTTP endpoint); health is
 * reported via heartbeat rows in Supabase, not a health port.
 */
import { handleServiceRedeploy, serviceSpec } from "@/lib/vps/redeploy-shared";

export const maxDuration = 300;

export async function POST(
  request: Request,
  ctx: { params: Promise<{ businessId: string }> }
) {
  return handleServiceRedeploy(request, ctx, serviceSpec("outreach-worker"));
}
