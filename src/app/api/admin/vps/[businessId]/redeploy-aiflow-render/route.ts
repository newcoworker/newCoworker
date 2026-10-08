/**
 * POST /api/admin/vps/:businessId/redeploy-aiflow-render
 *
 * Admin-only AiFlow render service redeploy for a single tenant's VPS.
 * Packs `vps/aiflow-render` from THIS deployment's bundle, streams it to
 * the box over SSH, and rebuilds only the aiflow-render container. The
 * box's `.env` (AIFLOW_RENDER_TOKEN etc.) is preserved.
 *
 * Note: starter-tier boxes do not run this container (kvm1 cannot hold
 * Chromium beside the stack); the remote script will fail the health
 * check there, which is the correct signal.
 */
import {
  handleServiceRedeploy,
  serviceSpec,
  REDEPLOY_MAX_DURATION
} from "@/lib/vps/redeploy-shared";

export const maxDuration = REDEPLOY_MAX_DURATION;

export async function POST(
  request: Request,
  ctx: { params: Promise<{ businessId: string }> }
) {
  return handleServiceRedeploy(request, ctx, serviceSpec("aiflow-render"));
}
