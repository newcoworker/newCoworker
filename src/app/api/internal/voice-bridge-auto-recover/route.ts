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
import {
  HostingerApiError,
  HostingerClient,
  DEFAULT_HOSTINGER_BASE_URL
} from "@/lib/hostinger/client";
import { restartVoiceBridgeContainer } from "@/lib/voice/bridge-auto-recover";
import {
  hostingerListStatus,
  interpretHostingerFields,
  isHostingerMaintenanceState
} from "../../../../../supabase/functions/_shared/hostinger_vm_state";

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
  const rec = body as { businessId?: unknown; vmId?: unknown; op?: unknown };
  const businessId = typeof rec.businessId === "string" ? rec.businessId.trim() : "";
  const vmId = typeof rec.vmId === "string" ? rec.vmId.trim() : "";
  const op = typeof rec.op === "string" ? rec.op.trim() : "";
  if (!businessId || !vmId) {
    return errorResponse("VALIDATION_ERROR", "businessId and vmId are required", 400);
  }
  if (op && op !== "read_state" && op !== "start" && op !== "restart") {
    return errorResponse("VALIDATION_ERROR", "op must be read_state, start, or restart", 400);
  }
  if (op === "read_state" || op === "start" || op === "restart") {
    return hostingerVmOp(vmId, op);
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

function hostingerClient(): HostingerClient {
  return new HostingerClient({
    baseUrl: process.env.HOSTINGER_API_BASE_URL || DEFAULT_HOSTINGER_BASE_URL,
    token: process.env.HOSTINGER_API_TOKEN ?? ""
  });
}

/**
 * Power and state calls return HTTP 200 with `data.ok` / `data.power`.
 * The Edge reader treats a non-2xx body as an unreadable failure and
 * would drop the Hostinger status the recovery email needs.
 */
async function hostingerVmOp(vmId: string, op: "read_state" | "start" | "restart"): Promise<Response> {
  const vmNum = /^\d+$/.test(vmId) ? Number.parseInt(vmId, 10) : Number.NaN;
  if (!Number.isFinite(vmNum) || vmNum <= 0) {
    if (op === "read_state") {
      return successResponse({ state: null, power: "unknown", reason: "non_numeric_vm_id" });
    }
    return successResponse({ ok: false, status: 0 });
  }
  const client = hostingerClient();
  if (op === "read_state") {
    try {
      const vm = await client.getVirtualMachine(vmNum);
      let status = (vm as { status?: unknown }).status;
      if (!isHostingerMaintenanceState(typeof status === "string" ? status : null)) {
        try {
          const listed = await client.listVirtualMachines();
          const fromList = hostingerListStatus(listed, String(vmNum));
          if (isHostingerMaintenanceState(fromList)) status = fromList;
        } catch {
          // The detail read still stands when the list call fails.
        }
      }
      const read = interpretHostingerFields({ state: vm.state, status });
      return successResponse({ state: read.state, power: read.power, reason: read.reason });
    } catch (err) {
      const detail = err instanceof Error && err.message ? err.message : "threw";
      return successResponse({
        state: null,
        power: "unknown",
        reason: `hostinger:${detail}`.slice(0, 180)
      });
    }
  }
  try {
    if (op === "start") await client.startVirtualMachine(vmNum);
    else await client.restartVirtualMachine(vmNum);
    return successResponse({ ok: true, status: 200 });
  } catch (err) {
    const status = err instanceof HostingerApiError ? err.status : 0;
    return successResponse({ ok: false, status });
  }
}
