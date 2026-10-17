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

/**
 * Hostinger's VPS list marks a box the platform cannot power on as
 * `status: "maintenance"`. The single-VM GET uses `state` for the same
 * word. Maintenance is not "stopped" and it is not a reason to restart.
 */
export function isHostingerMaintenanceState(state: string | null | undefined): boolean {
  return (state ?? "").trim().toLowerCase() === "maintenance";
}

/** Phrase the health email and the voice_bridge_stale log use. */
export function staleBridgeConditionPhrase(power: VmPower | undefined): string {
  return power === "stopped" ? "server powered off" : "bridge stale";
}

export type HostingerVmRead = {
  power: VmPower;
  /** Raw `state` string, or null when the body had none. */
  state: string | null;
  /**
   * Why `power` is unknown. Null when the read mapped to running or
   * stopped. Short and free of tokens: `missing_token`, `http_404`,
   * `transport:reset`, `unrecognized:starting`.
   */
  reason: string | null;
};

function maintenanceRead(read: HostingerVmRead | null): HostingerVmRead | null {
  if (!read || !isHostingerMaintenanceState(read.state)) return null;
  return { power: "unknown", state: read.state, reason: "maintenance" };
}

/**
 * Prefer a read that actually named running or stopped.
 * Maintenance wins over either: a second source still saying "running"
 * must not hide a list row whose status is maintenance.
 */
export function pickVmRead(
  platform: HostingerVmRead | null,
  direct: HostingerVmRead | null
): HostingerVmRead {
  const maintenance = maintenanceRead(platform) ?? maintenanceRead(direct);
  if (maintenance) return maintenance;
  if (platform && platform.power !== "unknown") return platform;
  if (direct && direct.power !== "unknown") return direct;
  if (platform && direct) {
    return {
      power: "unknown",
      state: direct.state ?? platform.state,
      reason: `platform:${platform.reason ?? "unknown"};edge:${direct.reason ?? "unknown"}`.slice(0, 180)
    };
  }
  return (
    platform ??
    direct ?? { power: "unknown", state: null, reason: "missing_token" }
  );
}

function clipReason(reason: string): string {
  return reason.replace(/\s+/g, " ").trim().slice(0, 180);
}

function unknownRead(reason: string, state: string | null = null): HostingerVmRead {
  return { power: "unknown", state, reason: clipReason(reason) };
}

function recognizedRead(state: string): HostingerVmRead {
  if (isHostingerMaintenanceState(state)) {
    return { power: "unknown", state, reason: "maintenance" };
  }
  const power = vmPowerFromHostingerState(state);
  if (power === "unknown") {
    return unknownRead(`unrecognized:${state.trim().slice(0, 40)}`, state);
  }
  return { power, state, reason: null };
}

/**
 * One VM object from either the list (`status`) or the detail (`state`).
 * `status: maintenance` wins, including when `state` still says running.
 */
export function interpretHostingerFields(input: {
  state?: unknown;
  status?: unknown;
}): HostingerVmRead {
  const state = typeof input.state === "string" ? input.state : null;
  const status = typeof input.status === "string" ? input.status : null;
  if (typeof status === "string" && isHostingerMaintenanceState(status)) {
    return recognizedRead(status);
  }
  if (typeof state === "string" && isHostingerMaintenanceState(state)) {
    return recognizedRead(state);
  }
  if (input.state !== undefined && input.state !== null && typeof input.state !== "string") {
    return unknownRead("state_not_string");
  }
  const text = state ?? status;
  if (!text) return unknownRead("state_missing");
  return recognizedRead(text);
}

/**
 * The VPS list puts maintenance on `status`. The single-VM GET puts power
 * on `state` and often still says running. Match the row by id.
 */
export function hostingerListStatus(body: unknown, vmId: string): string | null {
  const wanted = vmId.trim();
  if (!wanted) return null;
  for (const row of hostingerListRows(body)) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const rec = row as { id?: unknown; status?: unknown };
    const id = typeof rec.id === "number" || typeof rec.id === "string" ? String(rec.id) : "";
    if (id !== wanted) continue;
    return typeof rec.status === "string" ? rec.status : null;
  }
  return null;
}

function hostingerListRows(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  if (!body || typeof body !== "object") return [];
  const data = (body as { data?: unknown }).data;
  return Array.isArray(data) ? data : [];
}

function hostingerResource(body: unknown): Record<string, unknown> | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const resource = "data" in record && !("meta" in record) ? record.data : record;
  if (!resource || typeof resource !== "object" || Array.isArray(resource)) return null;
  return resource as Record<string, unknown>;
}

function thrownReason(err: unknown): string {
  const message = err instanceof Error && err.message ? err.message : "threw";
  return `transport:${message}`;
}

type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string }
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

/**
 * Hostinger sometimes wraps one VM in `{ data }` and leaves `state` off the
 * top level. A paginated body also has `meta`, and that `data` is a list,
 * so it is left alone. Same rule as HostingerClient.request.
 */
function readFromHostingerBody(body: unknown): HostingerVmRead {
  const resource = hostingerResource(body);
  if (!resource) return unknownRead("unreadable_body");
  return interpretHostingerFields({ state: resource.state, status: resource.status });
}

async function fetchListedStatus(args: {
  token: string;
  vmId: string;
  fetchImpl: FetchLike;
  baseUrl?: string;
}): Promise<string | null> {
  const base = (args.baseUrl ?? HOSTINGER_API_ORIGIN).replace(/\/$/, "");
  const url = `${base}/api/vps/v1/virtual-machines`;
  try {
    const res = await args.fetchImpl(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${args.token}`,
        Accept: "application/json"
      }
    });
    if (!res.ok) return null;
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      return null;
    }
    return hostingerListStatus(body, args.vmId);
  } catch {
    return null;
  }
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
  if (!args.token.trim()) return unknownRead("missing_token");
  if (!args.vmId.trim()) return unknownRead("missing_vm_id");
  const url = hostingerVmUrl(args.baseUrl, args.vmId, "");
  let read = unknownRead("unreachable");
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
        let body: unknown = null;
        try {
          body = await res.json();
        } catch {
          return unknownRead("unreadable_body");
        }
        const read = readFromHostingerBody(body);
        // Unknown already cannot prove the box is up. A running or stopped
        // detail still has to lose to a list row whose status is maintenance.
        if (read.power === "unknown") return read;
        const listed = await fetchListedStatus(args);
        if (isHostingerMaintenanceState(listed)) {
          return interpretHostingerFields({ state: read.state, status: listed });
        }
        return read;
      }
      read = unknownRead(`http_${res.status}`);
      if (res.status < 500) return read;
    } catch (err) {
      read = unknownRead(thrownReason(err));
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
