/**
 * Real voice-bridge outages for the admin page.
 *
 * A bridge is a real outage when its heartbeat is more than 5 minutes old.
 * Per-minute box samples and repeated unit failures stay on the tenant
 * timeline. These rules match computeStaleBridges. This file does not
 * import that module, because it pulls residency-aware code into Next.
 */

export const BRIDGE_OUTAGE_STALE_SECONDS = 300;

type HeartbeatRow = {
  business_id: string;
  bridge_last_heartbeat_at: string | null;
  telnyx_connection_id: string | null;
  bridge_stale_alert_muted?: boolean | null;
};

type BusinessLabel = {
  id: string;
  name: string | null;
  hostinger_vps_id: string | null;
};

type BridgeOutage = {
  businessId: string;
  name: string;
  vmId: string | null;
  heartbeatAt: string | null;
  ageSeconds: number;
};

function labelFor(
  businesses: readonly BusinessLabel[],
  id: string
): { name: string; vmId: string | null } {
  const row = businesses.find((b) => b.id === id);
  const name = (row?.name ?? "").trim();
  const vm = (row?.hostinger_vps_id ?? "").trim();
  return { name: name.length > 0 ? name : id, vmId: vm.length > 0 ? vm : null };
}

export function bridgeOutages(
  rows: readonly HeartbeatRow[],
  businesses: readonly BusinessLabel[],
  nowMs: number,
  staleSeconds: number = BRIDGE_OUTAGE_STALE_SECONDS
): BridgeOutage[] {
  const cutoffMs = nowMs - staleSeconds * 1000;
  const out: BridgeOutage[] = [];
  for (const row of rows) {
    if (!row.telnyx_connection_id) continue;
    if (row.bridge_stale_alert_muted) continue;
    const labels = labelFor(businesses, row.business_id);
    if (row.bridge_last_heartbeat_at == null) {
      out.push({
        businessId: row.business_id,
        name: labels.name,
        vmId: labels.vmId,
        heartbeatAt: null,
        ageSeconds: -1
      });
      continue;
    }
    const hbMs = Date.parse(row.bridge_last_heartbeat_at);
    if (!Number.isFinite(hbMs)) continue;
    if (hbMs < cutoffMs) {
      out.push({
        businessId: row.business_id,
        name: labels.name,
        vmId: labels.vmId,
        heartbeatAt: row.bridge_last_heartbeat_at,
        ageSeconds: Math.floor((nowMs - hbMs) / 1000)
      });
    }
  }
  out.sort((a, b) => {
    const rank = (age: number) => (age < 0 ? Number.POSITIVE_INFINITY : age);
    return rank(b.ageSeconds) - rank(a.ageSeconds);
  });
  return out;
}
