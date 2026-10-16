/**
 * SSH restart of one tenant's voice-bridge container.
 *
 * Call chain: voice-bridge-health-alerts (Edge) -> this route.
 * Bearer: INTERNAL_CRON_SECRET, the same secret the rest of the
 * cron chain uses. Edge functions cannot open SSH, and the Hostinger
 * docker-project API is not how these stacks are deployed.
 *
 * A failure here is not the end of recovery. The Edge cron falls
 * back to a Hostinger VM restart when this returns non-2xx.
 */

import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, successResponse } from "@/lib/api-response";
import { getActiveVpsSshKey } from "@/lib/db/vps-ssh-keys";
import { sshExec } from "@/lib/hostinger/ssh";
import { HostingerClient, DEFAULT_HOSTINGER_BASE_URL } from "@/lib/hostinger/client";
import { restartVoiceBridgeContainer } from "@/lib/voice/bridge-auto-recover";

export const runtime = "nodejs";
export const maxDuration = 120;

export async function POST(request: Request): Promise<Response> {
  if (!assertCronAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorResponse("VALIDATION_ERROR", "Invalid JSON", 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return errorResponse("VALIDATION_ERROR", "businessId and vmId are required", 400);
  }
  const rec = body as { businessId?: unknown; vmId?: unknown };
  const businessId = typeof rec.businessId === "string" ? rec.businessId.trim() : "";
  const vmId = typeof rec.vmId === "string" ? rec.vmId.trim() : "";
  if (!businessId || !vmId) {
    return errorResponse("VALIDATION_ERROR", "businessId and vmId are required", 400);
  }

  const result = await restartVoiceBridgeContainer(vmId, {
    getVmIp: async (id) => {
      const client = new HostingerClient({
        baseUrl: process.env.HOSTINGER_API_BASE_URL || DEFAULT_HOSTINGER_BASE_URL,
        token: process.env.HOSTINGER_API_TOKEN ?? ""
      });
      const vm = await client.getVirtualMachine(id);
      return vm.ipv4?.find((addr) => addr?.address)?.address ?? null;
    },
    getSshKey: (id) => getActiveVpsSshKey(id),
    remoteExec: (args) => sshExec(args)
  });
  if (!result.ok) {
    return errorResponse("INTERNAL_SERVER_ERROR", result.detail, 502);
  }
  return successResponse({ businessId, vmId, detail: result.detail });
}
