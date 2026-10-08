/**
 * POST /api/admin/vps/:businessId/redeploy-chat-worker
 *
 * Admin-only chat-worker redeploy for a single tenant's VPS. Packs
 * `vps/chat-worker` from THIS deployment's bundle, streams it to the box
 * over SSH, and rebuilds only the chat-worker container. The box's `.env`
 * is preserved.
 *
 * The chat-worker is a background worker (no live-call concept); the
 * rebuild is quick and safe to run anytime.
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
  return handleServiceRedeploy(request, ctx, serviceSpec("chat-worker"));
}
