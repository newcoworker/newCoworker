/**
 * POST /api/admin/vps/:businessId/redeploy-aiflow-worker
 *
 * Admin-only AiFlow run worker redeploy for a single tenant's VPS.
 * Packs `vps/aiflow-worker` from THIS deployment's bundle, streams it to
 * the box over SSH, and rebuilds only the aiflow-worker container. The
 * box's `.env` (BUSINESS_ID, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY) is
 * preserved.
 *
 * Note: this service is scaffolding in the scoping PR (see
 * vps/aiflow-worker/README.md). The worker container builds and starts but
 * does NOT yet claim or execute runs; full execution logic is follow-up work.
 * Deploying it now is safe (it just logs heartbeats) but does not change
 * run processing, which still goes through the central Edge Function.
 */
import { handleServiceRedeploy, serviceSpec } from "@/lib/vps/redeploy-shared";

export const maxDuration = 300;

export async function POST(
  request: Request,
  ctx: { params: Promise<{ businessId: string }> }
) {
  return handleServiceRedeploy(request, ctx, serviceSpec("aiflow-worker"));
}
