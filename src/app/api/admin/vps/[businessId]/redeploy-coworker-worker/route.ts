/**
 * POST /api/admin/vps/:businessId/redeploy-coworker-worker
 *
 * Admin-only coworker reply worker redeploy for a single tenant's VPS.
 * Packs `vps/coworker-worker` from THIS deployment's bundle, streams it to
 * the box over SSH, and rebuilds only the coworker-worker container. The
 * box's `.env` (BUSINESS_ID, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY) is
 * preserved.
 *
 * Note: this service is scaffolding in the scoping PR (see
 * vps/coworker-worker/README.md). The worker container builds and starts but
 * does NOT yet claim or execute reply jobs; full adapter + turn logic is
 * follow-up work. Deploying it now is safe (it just logs heartbeats) but
 * does not change reply processing, which still goes through the central
 * coworker worker.
 *
 * This service is distinct from vps/chat-worker (Rowboat-based chat agent
 * tooling). coworker-worker is the reply-queue drain for coworker_jobs.
 */
import { handleServiceRedeploy, serviceSpec } from "@/lib/vps/redeploy-shared";

export const maxDuration = 300;

export async function POST(
  request: Request,
  ctx: { params: Promise<{ businessId: string }> }
) {
  return handleServiceRedeploy(request, ctx, serviceSpec("coworker-worker"));
}
