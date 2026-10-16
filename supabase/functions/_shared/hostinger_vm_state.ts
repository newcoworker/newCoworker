/**
 * Hostinger VM power state for the voice-health alert and auto-recovery.
 *
 * GET /api/vps/v1/virtual-machines/{id} reads state, the same endpoint
 * HostingerClient.getVirtualMachine uses. POST .../start and POST
 * .../restart are the recovery actions. A stopped VM is started. A running
 * VM whose bridge is stale is restarted only after the SSH container
 * restart fails. This module never stops a VM.
 */

/** Public Hostinger API origin. Lockstep with DEFAULT_HOSTINGER_BASE_URL. */
export const HOSTINGER_API_ORIGIN = "https://developers.hostinger.com"; // pragma: allowlist secret

export type VmPower = "running" | "stopped" | "unknown";

/**
 * Map a Hostinger `state` onto the two facts the alert can act on.
 * `suspended` is powered off from the caller's point of view. Anything
 * else (installing, error, a missing field, a failed read) stays unknown
 * so we do not claim the server is off when we did not see that.
 */
export function vmPowerFromHostingerState(state: string | null | undefined): VmPower {
  const normalized = (state ?? "").trim().toLowerCase();
  if (normalized === "stopped" || normalized === "suspended") return "stopped";
  if (normalized === "running") return "running";
  return "unknown";
}

/** Phrase the health email and the voice_bridge_stale log use. */
export function staleBridgeConditionPhrase(power: VmPower | undefined): string {
  return power === "stopped" ? "server powered off" : "bridge stale";
}

export type HostingerVmRead = {
  power: VmPower;
  /** Raw `state` string, or null when the read failed. */
  state: string | null;
};

type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string }
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

/**
 * Hostinger sometimes wraps one VM in `{ data }` and leaves `state` off the
 * top level. A paginated body also has `meta`, and that `data` is a list,
 * so it is left alone. Same rule as HostingerClient.request.
 */
function stateFromHostingerBody(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  const resource = "data" in record && !("meta" in record) ? record.data : record;
  if (!resource || typeof resource !== "object") return null;
  const state = (resource as { state?: unknown }).state;
  return typeof state === "string" ? state : null;
}

function hostingerVmUrl(baseUrl: string | undefined, vmId: string, suffix: string): string {
  const base = (baseUrl ?? HOSTINGER_API_ORIGIN).replace(/\/$/, "");
  return `${base}/api/vps/v1/virtual-machines/${encodeURIComponent(vmId)}${suffix}`;
}

/**
 * GET one VM. Retries a 5xx or a thrown transport error once, then returns
 * unknown. A 4xx is not retried: the id is wrong, and a second GET will
 * not fix it.
 */
export async function readHostingerVm(args: {
  token: string;
  vmId: string;
  fetchImpl: FetchLike;
  baseUrl?: string;
}): Promise<HostingerVmRead> {
  const unknown: HostingerVmRead = { power: "unknown", state: null };
  if (!args.token.trim() || !args.vmId.trim()) return unknown;
  const url = hostingerVmUrl(args.baseUrl, args.vmId, "");
  let read = unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await args.fetchImpl(url, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${args.token}`,
          Accept: "application/json"
        }
      });
      if (res.ok) {
        const body = await res.json().catch(() => null);
        const text = stateFromHostingerBody(body);
        return { power: vmPowerFromHostingerState(text), state: text };
      }
      read = unknown;
      if (res.status < 500) return read;
    } catch {
      read = unknown;
    }
  }
  return read;
}

/**
 * POST /start or /restart. One shot: a 5xx may have applied, and a second
 * POST could stack a reboot on top of a start. Never used to stop a VM.
 */
export async function postHostingerVmAction(args: {
  token: string;
  vmId: string;
  action: "start" | "restart";
  fetchImpl: FetchLike;
  baseUrl?: string;
}): Promise<{ ok: boolean; status: number }> {
  if (!args.token.trim() || !args.vmId.trim()) return { ok: false, status: 0 };
  const url = hostingerVmUrl(args.baseUrl, args.vmId, `/${args.action}`);
  try {
    const res = await args.fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${args.token}`,
        Accept: "application/json"
      }
    });
    return { ok: res.ok, status: res.status };
  } catch {
    return { ok: false, status: 0 };
  }
}
