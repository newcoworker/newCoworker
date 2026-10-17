/**
 * Swap two tenants onto each other's existing VMs.
 *
 * Move hardware buys a new box, backs up the old one, then stops it and
 * turns renewal off. This path does none of that. It backs up a box that
 * answers, and when a box does not answer it keeps that tenant's latest
 * stored backup. Each tenant is then reinstalled on the other's VM. A VM
 * that still does not answer stays assigned and is deployed later, when a
 * probe can open port 22. Both tenants hold the hardware-migration lease
 * for the whole job, including while one VM is unreachable, so Move
 * hardware cannot stop either box. Running the same op again swaps them back.
 */

import type { OpsJobRow } from "@/lib/admin/ops-jobs";
import { isVpsSize } from "@/lib/vps/size";
import { providerUsesHostingerLifecycle, resolveVpsProvider } from "@/lib/vps/provider";
import { sharedHardwareFor, sharedHardwareForVm } from "@/lib/vps/shared-hardware";

type SwapTick = "next" | "again" | "wait";

type SwapBackupRecord = {
  source: "fresh" | "stored";
  storagePath: string;
  sha256: string;
  sizeBytes: number;
  createdAt: string | null;
};

type SwapSide = {
  businessId: string;
  businessName: string;
  tier: string;
  fromVm: number;
  toVm: number;
  toPlan: string;
  toBillingSubscriptionId: string | null;
  backup: SwapBackupRecord;
  deploy: "not_started" | "done";
};

type SwapCheckpoint = {
  backedUp: true;
  assigned: boolean;
  sides: [SwapSide, SwapSide];
};

type SwapBusiness = {
  id: string;
  name: string;
  status: string;
  tier: string;
  vpsProvider: string | null;
  residencyMode: string | null;
  hostingerVpsId: string | null;
};

type SwapInventory = {
  vmId: number;
  plan: string;
  state: string;
  assignedBusinessId: string | null;
  billingSubscriptionId: string | null;
};

type SwapKey = {
  id: string;
  businessId: string;
};

export type SwapEngineDeps = {
  now: () => Date;
  log: (line: string) => void;
  loadBusiness: (id: string) => Promise<SwapBusiness | null>;
  loadInventory: (vmId: number) => Promise<SwapInventory | null>;
  loadKey: (vpsId: string) => Promise<SwapKey | null>;
  probe: (vmId: number) => Promise<{ reachable: boolean; ipv4: string | null }>;
  latestBackup: (
    businessId: string
  ) => Promise<Omit<SwapBackupRecord, "source"> | null>;
  backupFresh: (input: {
    businessId: string;
    vpsHost: string;
  }) => Promise<Omit<SwapBackupRecord, "source" | "createdAt">>;
  setVpsPointer: (businessId: string, vmId: string, plan: string) => Promise<void>;
  reassignInventory: (input: {
    vmId: number;
    fromBusinessId: string;
    toBusinessId: string;
    notes: string;
  }) => Promise<void>;
  reassignKey: (keyId: string, businessId: string) => Promise<void>;
  setBillingLink: (businessId: string, billingSubscriptionId: string) => Promise<void>;
  restore: (input: { businessId: string; vpsHost: string }) => Promise<void>;
  openTunnel: (
    businessId: string,
    tier: string
  ) => Promise<{ token: string; voiceHostname: string }>;
  redeploy: (input: {
    businessId: string;
    vpsId: string;
    tunnelToken: string;
  }) => Promise<{ ok: boolean; detail: string }>;
  reconnectTelnyx: (input: { businessId: string; voiceHostname: string }) => Promise<void>;
  renewLock: (businessId: string) => Promise<boolean>;
  claimLock: (businessId: string) => Promise<boolean>;
  releaseLock: (businessId: string) => Promise<void>;
};

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function isBackup(value: unknown): value is SwapBackupRecord {
  const row = asRecord(value);
  return (
    (row.source === "fresh" || row.source === "stored") &&
    typeof row.storagePath === "string" &&
    typeof row.sha256 === "string" &&
    typeof row.sizeBytes === "number" &&
    (row.createdAt === null || typeof row.createdAt === "string")
  );
}

function isSide(value: unknown): value is SwapSide {
  const row = asRecord(value);
  return (
    typeof row.businessId === "string" &&
    typeof row.businessName === "string" &&
    typeof row.tier === "string" &&
    typeof row.fromVm === "number" &&
    typeof row.toVm === "number" &&
    typeof row.toPlan === "string" &&
    (row.toBillingSubscriptionId === null || typeof row.toBillingSubscriptionId === "string") &&
    (row.deploy === "not_started" || row.deploy === "done") &&
    isBackup(row.backup)
  );
}

function readSwapCheckpoint(params: Record<string, unknown>): SwapCheckpoint | null {
  const swap = asRecord(params.swap);
  if (swap.backedUp !== true || typeof swap.assigned !== "boolean") return null;
  if (!Array.isArray(swap.sides) || swap.sides.length !== 2) return null;
  const left = swap.sides[0];
  const right = swap.sides[1];
  if (!isSide(left) || !isSide(right)) return null;
  return { backedUp: true, assigned: swap.assigned, sides: [left, right] };
}

/** VMs that still need a deploy. Empty when the checkpoint is missing or finished. */
function pendingSwapVmIds(params: Record<string, unknown>): number[] {
  const checkpoint = readSwapCheckpoint(params);
  if (!checkpoint) return [];
  return checkpoint.sides.filter((side) => side.deploy !== "done").map((side) => side.toVm);
}

export function swapJobTouches(
  job: { business_id: string | null; params: Record<string, unknown> },
  businessIds: readonly string[]
): boolean {
  const want = new Set(businessIds.map((id) => id.toLowerCase()));
  const self = (job.business_id ?? "").toLowerCase();
  const otherRaw = job.params.otherBusinessId;
  const other = typeof otherRaw === "string" ? otherRaw.toLowerCase() : "";
  return want.has(self) || (other.length > 0 && want.has(other));
}

/** Why this pair cannot be swapped, or null when the box is ours alone. */
function sharedSwapReason(businessId: string, vmId: number): string | null {
  const byBusiness = sharedHardwareFor(businessId);
  if (byBusiness) return `${byBusiness.businessName} shares VM ${byBusiness.vmId}`;
  const byVm = sharedHardwareForVm(vmId);
  if (byVm) return `${byVm.businessName} shares VM ${byVm.vmId}`;
  return null;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function fail(job: OpsJobRow, deps: SwapEngineDeps, detail: string): SwapTick {
  deps.log(detail);
  job.results = [{ businessId: job.business_id ?? "", ok: false, detail }];
  return "next";
}

function writeCheckpoint(job: OpsJobRow, checkpoint: SwapCheckpoint): void {
  job.params = { ...job.params, swap: checkpoint };
}

function parseVm(raw: string | null): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return null;
  return parsed;
}

type LoadedSide = {
  business: SwapBusiness;
  vm: number;
  inventory: SwapInventory;
  reachable: boolean;
  ipv4: string | null;
};

async function probeSafe(
  deps: SwapEngineDeps,
  vmId: number
): Promise<{ reachable: boolean; ipv4: string | null }> {
  try {
    const probed = await deps.probe(vmId);
    if (!probed.ipv4) return { reachable: false, ipv4: null };
    return probed;
  } catch {
    return { reachable: false, ipv4: null };
  }
}

function guardBusiness(business: SwapBusiness, vm: number): string | null {
  if (business.status === "wiped") return `${business.name} is wiped`;
  if (!providerUsesHostingerLifecycle(resolveVpsProvider(business.vpsProvider))) {
    return `${business.name} is not on Hostinger`;
  }
  const residency = business.residencyMode ?? "supabase";
  if (residency !== "supabase") {
    return `${business.name} keeps data on the box (${residency}). This swap only moves vault and memory.`;
  }
  const shared = sharedSwapReason(business.id, vm);
  if (shared) return shared;
  return null;
}

async function loadPair(
  job: OpsJobRow,
  deps: SwapEngineDeps
): Promise<{ left: LoadedSide; right: LoadedSide } | { error: string }> {
  const selfId = job.business_id;
  const otherRaw = job.params.otherBusinessId;
  if (!selfId || typeof otherRaw !== "string" || otherRaw.length === 0) {
    return { error: "Swap needs this tenant and the other tenant" };
  }
  if (selfId.toLowerCase() === otherRaw.toLowerCase()) {
    return { error: "Pick a different tenant" };
  }
  const [self, other] = await Promise.all([deps.loadBusiness(selfId), deps.loadBusiness(otherRaw)]);
  if (!self) return { error: "This tenant was not found" };
  if (!other) return { error: "The other tenant was not found" };
  const selfVm = parseVm(self.hostingerVpsId);
  const otherVm = parseVm(other.hostingerVpsId);
  if (selfVm === null) return { error: `${self.name} has no Hostinger VM` };
  if (otherVm === null) return { error: `${other.name} has no Hostinger VM` };
  if (selfVm === otherVm) return { error: "Both tenants already point at the same VM" };
  const selfGuard = guardBusiness(self, selfVm);
  if (selfGuard) return { error: selfGuard };
  const otherGuard = guardBusiness(other, otherVm);
  if (otherGuard) return { error: otherGuard };
  const [selfInv, otherInv, selfProbe, otherProbe] = await Promise.all([
    deps.loadInventory(selfVm),
    deps.loadInventory(otherVm),
    probeSafe(deps, selfVm),
    probeSafe(deps, otherVm)
  ]);
  const invError = inventoryError(self, selfVm, selfInv) ?? inventoryError(other, otherVm, otherInv);
  if (invError) return { error: invError };
  return {
    left: { business: self, vm: selfVm, inventory: selfInv as SwapInventory, ...selfProbe },
    right: { business: other, vm: otherVm, inventory: otherInv as SwapInventory, ...otherProbe }
  };
}

function inventoryError(
  business: SwapBusiness,
  vm: number,
  inventory: SwapInventory | null
): string | null {
  if (!inventory) return `VM ${vm} has no inventory row`;
  if (inventory.state !== "assigned" || inventory.assignedBusinessId !== business.id) {
    return `VM ${vm} is not assigned to ${business.name}`;
  }
  if (!isVpsSize(inventory.plan)) return `VM ${vm} has no usable plan (${inventory.plan})`;
  return null;
}

function sideFrom(mover: LoadedSide, destination: LoadedSide, backup: SwapBackupRecord): SwapSide {
  return {
    businessId: mover.business.id,
    businessName: mover.business.name,
    tier: mover.business.tier,
    fromVm: mover.vm,
    toVm: destination.vm,
    toPlan: destination.inventory.plan,
    toBillingSubscriptionId: destination.inventory.billingSubscriptionId,
    backup,
    deploy: "not_started"
  };
}

async function backupFor(loaded: LoadedSide, deps: SwapEngineDeps): Promise<SwapBackupRecord | { error: string }> {
  if (loaded.reachable && loaded.ipv4) {
    const fresh = await deps.backupFresh({ businessId: loaded.business.id, vpsHost: loaded.ipv4 });
    deps.log(
      `${loaded.business.name} backed up from vm ${loaded.vm} (${loaded.ipv4}) to ${fresh.storagePath}`
    );
    return {
      source: "fresh",
      storagePath: fresh.storagePath,
      sha256: fresh.sha256,
      sizeBytes: fresh.sizeBytes,
      createdAt: deps.now().toISOString()
    };
  }
  const stored = await deps.latestBackup(loaded.business.id);
  if (!stored) {
    return {
      error: `${loaded.business.name} vm ${loaded.vm} is unreachable and has no stored backup`
    };
  }
  deps.log(
    `${loaded.business.name} vm ${loaded.vm} is unreachable. Will restore stored backup ${stored.storagePath} from ${stored.createdAt ?? "an unknown time"}`
  );
  return { source: "stored", ...stored };
}

async function dryRun(job: OpsJobRow, deps: SwapEngineDeps): Promise<SwapTick> {
  const pair = await loadPair(job, deps);
  if ("error" in pair) return fail(job, deps, pair.error);
  for (const loaded of [pair.left, pair.right]) {
    if (loaded.reachable && loaded.ipv4) {
      deps.log(`dry-run: would back up ${loaded.business.name} from vm ${loaded.vm} (${loaded.ipv4})`);
    } else {
      const stored = await deps.latestBackup(loaded.business.id);
      if (!stored) {
        return fail(
          job,
          deps,
          `${loaded.business.name} vm ${loaded.vm} is unreachable and has no stored backup`
        );
      }
      deps.log(
        `dry-run: ${loaded.business.name} vm ${loaded.vm} is unreachable. Would restore ${stored.storagePath} from ${stored.createdAt ?? "an unknown time"}`
      );
    }
  }
  deps.log(
    `dry-run: ${pair.left.business.name} would move onto vm ${pair.right.vm}, ${pair.right.business.name} onto vm ${pair.left.vm}. No VM would be stopped. Renewal would stay on.`
  );
  job.results = [{ businessId: pair.left.business.id, ok: true, detail: "dry-run" }];
  return "next";
}

async function backupPhase(job: OpsJobRow, deps: SwapEngineDeps): Promise<SwapTick> {
  if (readSwapCheckpoint(job.params)?.backedUp) {
    deps.log("backup already recorded");
    return "next";
  }
  const pair = await loadPair(job, deps);
  if ("error" in pair) return fail(job, deps, pair.error);
  const leftBackup = await backupFor(pair.left, deps);
  if ("error" in leftBackup) return fail(job, deps, leftBackup.error);
  const rightBackup = await backupFor(pair.right, deps);
  if ("error" in rightBackup) return fail(job, deps, rightBackup.error);
  writeCheckpoint(job, {
    backedUp: true,
    assigned: false,
    sides: [
      sideFrom(pair.left, pair.right, leftBackup),
      sideFrom(pair.right, pair.left, rightBackup)
    ]
  });
  deps.log("backups recorded. Next step swaps the assignment. No VM is stopped.");
  return "next";
}

function swapNote(side: SwapSide, other: SwapSide, actor: string, at: string): string {
  return (
    `Swapped with ${other.businessName} (${other.businessId}) from vm ${side.fromVm} ` +
    `onto vm ${side.toVm} at ${at} by ${actor}. VM was not stopped. Renewal was not turned off.`
  );
}

async function assignPhase(job: OpsJobRow, deps: SwapEngineDeps): Promise<SwapTick> {
  const checkpoint = readSwapCheckpoint(job.params);
  if (!checkpoint) return fail(job, deps, "backup checkpoint missing");
  if (checkpoint.assigned) {
    deps.log("assignment already recorded");
    return "next";
  }
  const [left, right] = checkpoint.sides;
  const pairs = [
    [left, right],
    [right, left]
  ] as const;
  const keys: Array<SwapKey | "same"> = [];
  for (const [side, other] of pairs) {
    const key = await deps.loadKey(String(side.toVm));
    if (!key) return fail(job, deps, `vm ${side.toVm} has no active ssh key`);
    if (key.businessId === side.businessId) {
      keys.push("same");
    } else if (key.businessId !== other.businessId) {
      return fail(job, deps, `ssh key on vm ${side.toVm} belongs to ${key.businessId}`);
    } else {
      keys.push(key);
    }
  }
  const at = deps.now().toISOString();
  try {
    for (let i = 0; i < pairs.length; i += 1) {
      const [side, other] = pairs[i];
      await deps.reassignInventory({
        vmId: side.toVm,
        fromBusinessId: other.businessId,
        toBusinessId: side.businessId,
        notes: swapNote(side, other, job.actor_email, at)
      });
      await deps.setVpsPointer(side.businessId, String(side.toVm), side.toPlan);
      const key = keys[i];
      if (key !== "same") await deps.reassignKey(key.id, side.businessId);
      if (side.toBillingSubscriptionId) {
        await deps.setBillingLink(side.businessId, side.toBillingSubscriptionId);
      } else {
        deps.log(`vm ${side.toVm} has no Hostinger billing id. Left the tenant link unchanged.`);
      }
    }
  } catch (err) {
    deps.log(`assignment failed: ${errMsg(err)}. Will retry. No VM was stopped.`);
    return "wait";
  }
  checkpoint.assigned = true;
  writeCheckpoint(job, checkpoint);
  deps.log("assignment swapped. Renewal left on. Next step reinstalls each reachable VM.");
  return "next";
}

async function deployOne(
  job: OpsJobRow,
  deps: SwapEngineDeps,
  side: SwapSide,
  ipv4: string
): Promise<string | null> {
  const business = await deps.loadBusiness(side.businessId);
  if (!business || business.hostingerVpsId !== String(side.toVm)) {
    return `${side.businessName} is not on vm ${side.toVm} anymore`;
  }
  await deps.restore({ businessId: side.businessId, vpsHost: ipv4 });
  const tunnel = await deps.openTunnel(side.businessId, side.tier);
  const deployed = await deps.redeploy({
    businessId: side.businessId,
    vpsId: String(side.toVm),
    tunnelToken: tunnel.token
  });
  if (!deployed.ok) return deployed.detail || "redeploy failed";
  await deps.reconnectTelnyx({ businessId: side.businessId, voiceHostname: tunnel.voiceHostname });
  deps.log(
    `${side.businessName} reinstalled on vm ${side.toVm} from ${side.backup.source} backup ${side.backup.storagePath}. Tunnel and Telnyx routing reconnected.`
  );
  return null;
}

async function deployPhase(job: OpsJobRow, deps: SwapEngineDeps): Promise<SwapTick> {
  const checkpoint = readSwapCheckpoint(job.params);
  if (!checkpoint?.assigned) return fail(job, deps, "assignment checkpoint missing");
  const pending = checkpoint.sides.filter((side) => side.deploy !== "done");
  if (pending.length === 0) {
    job.results = [{ businessId: job.business_id ?? "", ok: true, detail: "swapped" }];
    deps.log("swap complete");
    return "next";
  }
  let ready: { side: SwapSide; ipv4: string } | null = null;
  for (const side of pending) {
    const probed = await probeSafe(deps, side.toVm);
    if (probed.reachable && probed.ipv4) {
      ready = { side, ipv4: probed.ipv4 };
      break;
    }
  }
  if (!ready) {
    const waiting = pending.map((side) => `${side.businessName} vm ${side.toVm}`).join(", ");
    deps.log(`waiting: ${waiting} not reachable. Will retry. No VM was stopped.`);
    return "wait";
  }
  try {
    const error = await deployOne(job, deps, ready.side, ready.ipv4);
    if (error) {
      deps.log(`${ready.side.businessName} deploy onto vm ${ready.side.toVm} failed: ${error}. Will retry. No VM was stopped.`);
      return "wait";
    }
  } catch (err) {
    deps.log(
      `${ready.side.businessName} deploy onto vm ${ready.side.toVm} failed: ${errMsg(err)}. Will retry. No VM was stopped.`
    );
    return "wait";
  }
  ready.side.deploy = "done";
  writeCheckpoint(job, checkpoint);
  if (checkpoint.sides.some((side) => side.deploy !== "done")) return "again";
  job.results = [{ businessId: job.business_id ?? "", ok: true, detail: "swapped" }];
  deps.log("swap complete");
  return "next";
}

function swapLockIds(job: {
  business_id: string | null;
  params: Record<string, unknown>;
}): [string, string] | null {
  const self = job.business_id?.trim() ?? "";
  const otherRaw = job.params.otherBusinessId;
  const other = typeof otherRaw === "string" ? otherRaw.trim() : "";
  if (!self || !other || self.toLowerCase() === other.toLowerCase()) return null;
  return [self, other];
}

async function safeRelease(deps: SwapEngineDeps, businessId: string): Promise<void> {
  try {
    await deps.releaseLock(businessId);
  } catch (err) {
    deps.log(`could not release the migration lock for ${businessId}: ${errMsg(err)}`);
  }
}

/**
 * Take a lease before this swap has written anything. Renew is the wrong
 * call here: it extends whatever row shares our owner key, and Move
 * hardware used to share the admin email. A failed claim releases only
 * the leases this attempt took.
 */
async function claimSwapLock(
  id: string,
  deps: SwapEngineDeps,
  owned: string[]
): Promise<"owned" | "refused"> {
  let claimed = false;
  try {
    claimed = await deps.claimLock(id);
  } catch (err) {
    for (const held of owned) await safeRelease(deps, held);
    throw err;
  }
  if (claimed) {
    owned.push(id);
    return "owned";
  }
  for (const held of owned) await safeRelease(deps, held);
  deps.log(`A hardware migration is already in flight for ${id}`);
  return "refused";
}

/** Extend this swap's own lease, or take it back if it has expired. */
async function renewSwapLock(
  id: string,
  deps: SwapEngineDeps,
  owned: string[]
): Promise<"owned" | "wait"> {
  let renewed = false;
  try {
    renewed = await deps.renewLock(id);
  } catch (err) {
    deps.log(
      `migration lock for ${id} could not be renewed: ${errMsg(err)}. Will retry. No VM was stopped.`
    );
    return "wait";
  }
  if (renewed) {
    owned.push(id);
    return "owned";
  }
  let claimed = false;
  try {
    claimed = await deps.claimLock(id);
  } catch (err) {
    deps.log(
      `migration lock for ${id} could not be claimed: ${errMsg(err)}. Will retry. No VM was stopped.`
    );
    return "wait";
  }
  if (claimed) {
    owned.push(id);
    return "owned";
  }
  deps.log(
    `migration lock for ${id} is held by a hardware migration. Will retry. No VM was stopped.`
  );
  return "wait";
}

/**
 * Hold the hardware-migration lease for both tenants. A miss before any
 * write releases only the leases this attempt took. A miss after the
 * backup is recorded keeps the leases we still hold and asks the caller
 * to wait, so a hardware move cannot slip in while the swap is open.
 */
export async function ensureSwapLocks(
  job: { business_id: string | null; params: Record<string, unknown> },
  deps: SwapEngineDeps
): Promise<"held" | "wait" | "refused"> {
  const ids = swapLockIds(job);
  if (!ids) return "held";
  const inProgress = readSwapCheckpoint(job.params)?.backedUp === true;
  const owned: string[] = [];
  let waiting = false;
  for (const id of ids) {
    const taken = inProgress
      ? await renewSwapLock(id, deps, owned)
      : await claimSwapLock(id, deps, owned);
    if (taken === "wait") {
      waiting = true;
      continue;
    }
    if (taken !== "owned") return taken;
  }
  return waiting ? "wait" : "held";
}

async function releaseSwapLocks(job: OpsJobRow, deps: SwapEngineDeps): Promise<void> {
  const ids = swapLockIds(job);
  if (!ids) return;
  for (const id of ids) await safeRelease(deps, id);
}

async function dispatchSwap(job: OpsJobRow, deps: SwapEngineDeps): Promise<SwapTick> {
  if (job.step_index <= 0) return backupPhase(job, deps);
  if (job.step_index === 1) return assignPhase(job, deps);
  return deployPhase(job, deps);
}

export async function runSwapPhase(job: OpsJobRow, deps: SwapEngineDeps): Promise<SwapTick> {
  if (job.dry_run) return dryRun(job, deps);
  const gate = await ensureSwapLocks(job, deps);
  if (gate === "wait") return "wait";
  if (gate === "refused") {
    return fail(job, deps, "A hardware migration is already in flight for one of these tenants");
  }
  try {
    const tick = await dispatchSwap(job, deps);
    if (tick === "next" && job.results.length > 0) await releaseSwapLocks(job, deps);
    return tick;
  } catch (err) {
    await releaseSwapLocks(job, deps);
    throw err;
  }
}

type SwapResumeJob = {
  id: string;
  params: Record<string, unknown>;
};

/**
 * Kick a pending swap when one of its deferred VMs answers. A pending job
 * with nothing left to deploy is kicked too, so the worker can finish it.
 * A probe or kick error on one job does not stop the others.
 */
export async function resumePendingVpsSwaps(input: {
  jobs: readonly SwapResumeJob[];
  probe: (vmId: number) => Promise<boolean>;
  kick: (id: string) => Promise<void>;
}): Promise<{ kicked: string[]; waiting: string[]; errors: string[] }> {
  const kicked: string[] = [];
  const waiting: string[] = [];
  const errors: string[] = [];
  for (const job of input.jobs) {
    const vmIds = pendingSwapVmIds(job.params);
    let reachable = vmIds.length === 0;
    if (!reachable) {
      for (const vmId of vmIds) {
        try {
          if (await input.probe(vmId)) {
            reachable = true;
            break;
          }
        } catch (err) {
          errors.push(`${job.id} probe vm ${vmId}: ${errMsg(err)}`);
        }
      }
    }
    if (!reachable) {
      waiting.push(job.id);
      continue;
    }
    try {
      await input.kick(job.id);
      kicked.push(job.id);
    } catch (err) {
      errors.push(`${job.id} kick: ${errMsg(err)}`);
    }
  }
  return { kicked, waiting, errors };
}
