/**
 * POST /api/admin/vps/:businessId/redeploy-voice-bridge
 *
 * Admin-only voice-bridge redeploy for a single tenant's VPS. Packs
 * `vps/voice-bridge` from THIS deployment's bundle (so the code is always the
 * latest merged main), streams it to the box over SSH, and rebuilds only the
 * voice-bridge container. The box's `.env` secrets are never touched.
 *
 * Safety: refuses when the tenant has a live call in progress unless
 * `{ "force": true }` is passed. A redeploy force-recreates the container,
 * which hangs up anyone mid-call.
 *
 * Long-running: up to ~5 minutes for a docker rebuild. `maxDuration = 300`.
 */
import { z } from "zod";
import { requireAdmin } from "@/lib/auth";
import { getBusiness } from "@/lib/db/businesses";
import { getActiveVpsSshKeyForBusiness } from "@/lib/db/vps-ssh-keys";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { HostingerClient } from "@/lib/hostinger/client";
import { partitionVoiceSessions, VOICE_SESSION_MAX_AGE_MS } from "@/lib/telnyx/active-session";
import {
  redeployVoiceBridgeToBox,
  deploymentCommitSha
} from "@/lib/vps/voice-bridge-redeploy";
import { logger } from "@/lib/logger";
import { errorResponse, successResponse, handleRouteError } from "@/lib/api-response";

export const maxDuration = 300;

const paramsSchema = z.object({
  businessId: z.string().uuid()
});

const bodySchema = z.object({
  /** Skip the live-call guard. The caller accepts hanging up in-progress calls. */
  force: z.boolean().optional().default(false)
});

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
  try {
    const admin = await requireAdmin();
    const { businessId } = paramsSchema.parse(await ctx.params);
    const { force } = bodySchema.parse(await request.json().catch(() => ({})));

    const business = await getBusiness(businessId);
    if (!business) return errorResponse("NOT_FOUND", "Business not found");

    const key = await getActiveVpsSshKeyForBusiness(businessId);
    if (!key) {
      return errorResponse(
        "NOT_FOUND",
        "No active VPS SSH key for this business (provision has not run or keys were rotated)"
      );
    }

    if (!force) {
      const live = await liveCallCount(businessId);
      if (live === null) {
        return errorResponse(
          "CONFLICT",
          "Could not verify no calls are in progress; pass force:true to override"
        );
      }
      if (live > 0) {
        return errorResponse(
          "CONFLICT",
          `${live} call(s) in progress; pass force:true to hang them up and redeploy anyway`
        );
      }
    }

    const hostinger = new HostingerClient({
      baseUrl:
        process.env.HOSTINGER_API_BASE_URL ?? "https://developers.hostinger.com/api",
      token: process.env.HOSTINGER_API_TOKEN ?? ""
    });
    const vm = await hostinger.getVirtualMachine(Number(key.hostinger_vps_id));
    const ip = vm.ipv4?.[0]?.address;
    if (!ip) {
      return errorResponse(
        "NOT_FOUND",
        `No IPv4 for VPS ${key.hostinger_vps_id} (still provisioning or destroyed)`
      );
    }

    const commit = deploymentCommitSha();
    logger.info("redeploy-voice-bridge: starting", {
      businessId,
      vpsId: key.hostinger_vps_id,
      ip,
      commit,
      force,
      adminId: admin.userId,
      adminEmail: admin.email
    });

    const result = await redeployVoiceBridgeToBox({
      target: {
        host: ip,
        username: key.ssh_username || "root",
        privateKeyPem: key.private_key_pem
      },
      onLog: (chunk) =>
        logger.info("redeploy-voice-bridge: remote output", {
          businessId,
          chunk: chunk.slice(0, 2000)
        })
    });

    logger.info("redeploy-voice-bridge: finished", {
      businessId,
      vpsId: key.hostinger_vps_id,
      ok: result.ok,
      commit: result.commit,
      archiveSha256: result.archiveSha256,
      adminId: admin.userId,
      adminEmail: admin.email
    });

    if (!result.ok) {
      return errorResponse(
        "DEPLOY_FAILED",
        `Voice-bridge redeploy failed: ${result.outputTail ?? "unknown error"}`
      );
    }

    return successResponse({
      businessId,
      vpsId: key.hostinger_vps_id,
      commit: result.commit,
      archiveSha256: result.archiveSha256,
      forced: force
    });
  } catch (err) {
    return handleRouteError(err);
  }
}
