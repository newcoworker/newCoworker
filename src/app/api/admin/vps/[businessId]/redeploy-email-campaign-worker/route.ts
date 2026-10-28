/**
 * POST /api/admin/vps/:businessId/redeploy-email-campaign-worker
 *
 * Admin-only email campaign sender worker redeploy for a single tenant's
 * VPS. Packs `vps/email-campaign-worker` from THIS deployment's bundle,
 * streams it to the box over SSH, and rebuilds only the
 * email-campaign-worker container. The box's `.env` (BUSINESS_ID,
 * SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, RESEND_API_KEY) is preserved.
 *
 * Note: this service is scaffolding in the scoping PR (see
 * vps/email-campaign-worker/README.md). The worker container builds and
 * starts but does NOT yet promote campaigns or send mail; full send logic
 * is follow-up work. Deploying it now is safe (it just logs heartbeats)
 * but does not change campaign sending, which still goes through the
 * central email-campaign-sweep.
 */
import { handleServiceRedeploy, serviceSpec } from "@/lib/vps/redeploy-shared";

export const maxDuration = 300;

export async function POST(
  request: Request,
  ctx: { params: Promise<{ businessId: string }> }
) {
  return handleServiceRedeploy(request, ctx, serviceSpec("email-campaign-worker"));
}
