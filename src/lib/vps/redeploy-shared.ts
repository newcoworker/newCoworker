/**
 * Shared handler for the admin VPS service redeploy routes.
 *
 * Each service (voice-bridge, chat-worker, aiflow-render) gets a thin route
 * that calls `handleServiceRedeploy` with its spec key. The voice-bridge
 * route adds a live-call guard on top; the others use this directly.
 */

import { z } from "zod";
import { requireAdmin } from "@/lib/auth";
import { getBusiness } from "@/lib/db/businesses";
import { getActiveVpsSshKeyForBusiness } from "@/lib/db/vps-ssh-keys";
import { HostingerClient } from "@/lib/hostinger/client";
import {
  redeployVpsService,
  deploymentCommitSha,
  ServiceSourcePackError,
  VPS_SERVICES,
  type VpsServiceSpec
} from "@/lib/vps/vps-service-redeploy";
import { logger } from "@/lib/logger";
import { errorResponse, successResponse, handleRouteError } from "@/lib/api-response";

/** Redeploy route config: maxDuration must be a literal 300 in each route
 * file (Next.js requires statically analyzable segment configs). */

const paramsSchema = z.object({
  businessId: z.string().uuid()
});

const bodySchema = z.object({
  force: z.boolean().optional().default(false)
});

type LiveCallChecker = (businessId: string) => Promise<number | null>;

export async function handleServiceRedeploy(
  request: Request,
  ctx: { params: Promise<{ businessId: string }> },
  spec: VpsServiceSpec,
  opts: {
    /** Optional guard; return non-null live count to block, null to fail closed. */
    checkLive?: LiveCallChecker;
    liveBlockMessage?: (count: number) => string;
  } = {}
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

    if (opts.checkLive && !force) {
      const live = await opts.checkLive(businessId);
      if (live === null) {
        return errorResponse(
          "CONFLICT",
          "Could not verify no blocking work is in progress; pass force:true to override"
        );
      }
      if (live > 0) {
        return errorResponse(
          "CONFLICT",
          opts.liveBlockMessage?.(live) ??
            `${live} blocking task(s) in progress; pass force:true to redeploy anyway`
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
    const logKey = `redeploy-${spec.key}`;
    logger.info(`${logKey}: starting`, {
      businessId,
      vpsId: key.hostinger_vps_id,
      ip,
      commit,
      force,
      adminId: admin.userId,
      adminEmail: admin.email
    });

    const result = await redeployVpsService({
      spec,
      target: {
        host: ip,
        username: key.ssh_username || "root",
        privateKeyPem: key.private_key_pem
      },
      onLog: (chunk) =>
        logger.info(`${logKey}: remote output`, {
          businessId,
          chunk: chunk.slice(0, 2000)
        })
    });

    logger.info(`${logKey}: finished`, {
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
        "INTERNAL_SERVER_ERROR",
        `${spec.key} redeploy failed: ${result.outputTail ?? "unknown error"}`
      );
    }

    return successResponse({
      businessId,
      vpsId: key.hostinger_vps_id,
      service: spec.key,
      commit: result.commit,
      archiveSha256: result.archiveSha256,
      forced: force
    });
  } catch (err) {
    if (err instanceof ServiceSourcePackError) {
      logger.error("Unhandled route error", {
        errorMessage: err.message,
        errorName: err.name,
        errorStack: err.stack
      });
      return errorResponse("INTERNAL_SERVER_ERROR", err.message);
    }
    return handleRouteError(err);
  }
}

export function serviceSpec(key: string): VpsServiceSpec {
  const spec = VPS_SERVICES[key];
  if (!spec) throw new Error(`unknown VPS service ${JSON.stringify(key)}`);
  return spec;
}
