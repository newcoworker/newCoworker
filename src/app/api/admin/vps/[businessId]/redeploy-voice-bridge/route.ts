/**
 * POST /api/admin/vps/:businessId/redeploy-voice-bridge
 *
 * Admin-only voice-bridge redeploy. Refuses while a call is live unless
 * `{ "force": true }` (a rebuild hangs up anyone mid-call).
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { partitionVoiceSessions, VOICE_SESSION_MAX_AGE_MS } from "@/lib/telnyx/active-session";
import { logger } from "@/lib/logger";
import {
  handleServiceRedeploy,
  serviceSpec,
  REDEPLOY_MAX_DURATION
} from "@/lib/vps/redeploy-shared";

export const maxDuration = REDEPLOY_MAX_DURATION;

async function liveCallCount(businessId: string): Promise<number | null> {
  try {
    const db = await createSupabaseServiceClient();
    const { data, error } = await db
      .from("voice_active_sessions")
      .select("call_control_id, ended_at, last_seen_at, media_started_at")
      .eq("business_id", businessId)
      .is("ended_at", null);
    if (error) throw new Error(error.message);
    const { live, stale } = partitionVoiceSessions(data ?? []);
    if (stale.length > 0) {
      logger.warn("redeploy-voice-bridge: ignoring leaked session rows", {
        businessId,
        staleCount: stale.length,
        maxAgeMs: VOICE_SESSION_MAX_AGE_MS
      });
    }
    return live.length;
  } catch (err) {
    logger.warn("redeploy-voice-bridge: could not check live calls", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return null;
  }
}

export async function POST(
  request: Request,
  ctx: { params: Promise<{ businessId: string }> }
) {
  return handleServiceRedeploy(request, ctx, serviceSpec("voice-bridge"), {
    checkLive: liveCallCount,
    liveBlockMessage: (n) =>
      `${n} call(s) in progress; pass force:true to hang them up and redeploy anyway`
  });
}
