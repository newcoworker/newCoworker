/**
 * POST /api/admin/vps/:businessId/redeploy-scheduled-sms-worker
 *
 * Admin-only scheduled SMS worker redeploy for a single tenant's VPS.
 * Packs `vps/scheduled-sms-worker` from THIS deployment's bundle, streams it to
 * the box over SSH, and rebuilds only the scheduled-sms-worker container. The
 * box's `.env` (BUSINESS_ID, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, Telnyx
 * platform env) is preserved.
 *
 * Note: this service is scaffolding in the scoping PR (see
 * vps/scheduled-sms-worker/README.md). The worker container builds and starts
 * but does NOT yet claim or send SMS; full dispatch logic is follow-up work.
 * Deploying it now is safe (it just logs heartbeats) but does not change SMS
 * dispatch, which still goes through the central Edge Function.
 */
import { handleServiceRedeploy, serviceSpec } from "@/lib/vps/redeploy-shared";

export const maxDuration = 300;

export async function POST(
  request: Request,
  ctx: { params: Promise<{ businessId: string }> }
) {
  return handleServiceRedeploy(request, ctx, serviceSpec("scheduled-sms-worker"));
}
