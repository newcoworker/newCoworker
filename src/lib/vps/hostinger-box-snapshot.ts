/**
 * Hostinger VM state and action history, stored next to the on-box
 * telemetry. The box never sees the Hostinger token. A platform cron
 * writes these rows, and the box telemetry route writes them too when
 * the last snapshot for that tenant is older than five minutes.
 */

import { redactBoxEventBody, type BoxEventInput } from "@/lib/vps/box-events";

const HOSTINGER_SNAPSHOT_INTERVAL_MS = 5 * 60 * 1000;
const HOSTINGER_SNAPSHOT_BATCH = 8;

type SnapshotCandidate = {
  businessId: string;
  vmId: string;
  lastObservedAt: string | null;
};

type HostingerActionRow = {
  id: number;
  name: string;
  state: string;
  created_at?: string;
  error?: string | null;
};

type HostingerVmFacts = {
  state: string;
  cpus?: number;
  memory?: number;
  disk?: number;
  plan?: string;
  bandwidth?: number;
};

function parseSnapshotCandidate(row: {
  id: string;
  hostinger_vps_id: string | null;
  status: string | null;
}): { businessId: string; vmId: string } | null {
  if ((row.status ?? "").trim() === "wiped") return null;
  const vmId = (row.hostinger_vps_id ?? "").trim();
  if (!/^\d+$/.test(vmId)) return null;
  if (!row.id) return null;
  return { businessId: row.id, vmId };
}

function latestObservedAt(
  rows: readonly { business_id: string; observed_at: string }[]
): Map<string, string> {
  const out = new Map<string, string>();
  for (const row of rows) {
    if (!out.has(row.business_id)) out.set(row.business_id, row.observed_at);
  }
  return out;
}

function stalenessMs(row: SnapshotCandidate, nowMs: number): number {
  if (!row.lastObservedAt) return Number.POSITIVE_INFINITY;
  const at = Date.parse(row.lastObservedAt);
  if (!Number.isFinite(at)) return Number.POSITIVE_INFINITY;
  return nowMs - at;
}

/** Never-seen and unparseable stamps sort ahead of any real age. Infinity minus infinity is NaN, so the rank is a finite ceiling. */
function stalenessRank(row: SnapshotCandidate, nowMs: number): number {
  const age = stalenessMs(row, nowMs);
  return Number.isFinite(age) ? age : Number.MAX_VALUE;
}

function chooseSnapshotTargets(
  rows: readonly SnapshotCandidate[],
  nowMs: number,
  limit = HOSTINGER_SNAPSHOT_BATCH
): SnapshotCandidate[] {
  const due = rows.filter((row) => {
    if (!row.lastObservedAt) return true;
    const at = Date.parse(row.lastObservedAt);
    if (!Number.isFinite(at)) return true;
    return nowMs - at >= HOSTINGER_SNAPSHOT_INTERVAL_MS;
  });
  due.sort((a, b) => stalenessRank(b, nowMs) - stalenessRank(a, nowMs));
  return due.slice(0, limit);
}

function formatHostingerActions(actions: readonly HostingerActionRow[]): string {
  if (actions.length === 0) return "actions=0";
  return actions
    .slice(0, 15)
    .map((action) => {
      const when = action.created_at ?? "";
      const error = action.error ? ` error=${action.error}` : "";
      return `id=${action.id} name=${action.name} state=${action.state} at=${when}${error}`;
    })
    .join("\n");
}

function formatHostingerState(vm: HostingerVmFacts): string {
  return [
    `state=${vm.state}`,
    `cpus=${vm.cpus ?? ""}`,
    `memory_mb=${vm.memory ?? ""}`,
    `disk_mb=${vm.disk ?? ""}`,
    `bandwidth_mb=${vm.bandwidth ?? ""}`,
    `plan=${vm.plan ?? ""}`
  ].join(" ");
}

async function recordHostingerSnapshots(
  targets: readonly { businessId: string; vmId: string }[],
  deps: {
    nowMs: number;
    listActions: (vmId: number) => Promise<HostingerActionRow[]>;
    getVirtualMachine: (vmId: number) => Promise<HostingerVmFacts>;
    insert: (businessId: string, events: BoxEventInput[]) => Promise<void>;
  }
): Promise<{ snapshotted: number; errors: string[] }> {
  const errors: string[] = [];
  let snapshotted = 0;
  const observedAt = new Date(deps.nowMs).toISOString();
  for (const target of targets) {
    const vmNum = Number(target.vmId);
    const events: BoxEventInput[] = [];
    try {
      const actions = await deps.listActions(vmNum);
      events.push({
        kind: "hostinger_actions",
        observedAt,
        body: redactBoxEventBody(formatHostingerActions(actions))
      });
    } catch (err) {
      errors.push(
        `${target.businessId}: actions ${err instanceof Error ? err.message : "failed"}`
      );
    }
    try {
      const vm = await deps.getVirtualMachine(vmNum);
      const facts = formatHostingerState(vm);
      events.push({
        kind: "hostinger_state",
        observedAt,
        body: redactBoxEventBody(facts)
      });
      events.push({
        kind: "hostinger_metrics",
        observedAt,
        body: redactBoxEventBody(facts)
      });
    } catch (err) {
      errors.push(`${target.businessId}: state ${err instanceof Error ? err.message : "failed"}`);
    }
    if (events.length === 0) continue;
    try {
      await deps.insert(target.businessId, events);
      snapshotted += 1;
    } catch (err) {
      errors.push(`${target.businessId}: insert ${err instanceof Error ? err.message : "failed"}`);
    }
  }
  return { snapshotted, errors };
}

export async function runHostingerHistorySweep(deps: {
  nowMs: number;
  listCandidates: () => Promise<
    { id: string; hostinger_vps_id: string | null; status: string | null }[]
  >;
  listRecentActions: () => Promise<{ business_id: string; observed_at: string }[]>;
  listActions: (vmId: number) => Promise<HostingerActionRow[]>;
  getVirtualMachine: (vmId: number) => Promise<HostingerVmFacts>;
  insert: (businessId: string, events: BoxEventInput[]) => Promise<void>;
}): Promise<{ considered: number; snapshotted: number; errors: string[] }> {
  const candidates = (await deps.listCandidates())
    .map(parseSnapshotCandidate)
    .filter((row): row is { businessId: string; vmId: string } => row !== null);
  const last = latestObservedAt(await deps.listRecentActions());
  const targets = chooseSnapshotTargets(
    candidates.map((row) => ({
      businessId: row.businessId,
      vmId: row.vmId,
      lastObservedAt: last.get(row.businessId) ?? null
    })),
    deps.nowMs
  );
  const recorded = await recordHostingerSnapshots(targets, deps);
  return { considered: candidates.length, ...recorded };
}
