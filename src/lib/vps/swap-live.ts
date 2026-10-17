/**
 * Live dependencies for a two-tenant VPS swap.
 *
 * The engine decides the order. This file talks to Hostinger, Storage,
 * Cloudflare, and Telnyx. A VM that does not answer is reported as
 * unreachable. Nothing here stops a VM or changes renewal.
 */

import net from "node:net";

import { listOpenSwapJobs, type OpsJobRow } from "@/lib/admin/ops-jobs";
import {
  releaseVpsMigrationLock,
  renewVpsMigrationLock,
  tryClaimVpsMigration
} from "@/lib/db/vps-migration-locks";
import { kickAdminOpsWorker } from "@/lib/admin/ops-kick";
import { cloudflareTunnelProvisionerFromEnv } from "@/lib/cloudflare/tunnel";
import { getBusiness } from "@/lib/db/businesses";
import { getDataBackup } from "@/lib/db/data-backups";
import { getSubscription, updateSubscription } from "@/lib/db/subscriptions";
import {
  getBusinessTelnyxSettings,
  getTelnyxVoiceRouteForBusiness,
  upsertBusinessTelnyxSettings,
  upsertTelnyxVoiceRoute
} from "@/lib/db/telnyx-routes";
import { getVpsInventoryByVmId } from "@/lib/db/vps-inventory";
import { getActiveVpsSshKey, reassignVpsSshKeyBusiness } from "@/lib/db/vps-ssh-keys";
import { HostingerClient, DEFAULT_HOSTINGER_BASE_URL } from "@/lib/hostinger/client";
import { backupBusinessData, restoreBusinessData } from "@/lib/hostinger/data-migration";
import { TelnyxNumbersClient } from "@/lib/telnyx/numbers";
import { deployClientBundleDir, packDeployClientTree } from "@/lib/vps/deploy-client-bundle";
import { ensureSwapLocks, resumePendingVpsSwaps, type SwapEngineDeps } from "@/lib/vps/swap-tenants";
import { reassignInventoryForSwap, setBusinessVpsPointer } from "@/lib/vps/swap-writes";
import { redeployDeployClientTarget } from "../../../scripts/lib/deploy-client-run";

type VmProbe = { reachable: boolean; ipv4: string | null };

type ProbeClient = {
  getVirtualMachine: (vmId: number) => Promise<{
    state?: string;
    ipv4?: Array<{ address?: string }>;
  }>;
};

function tcpPortOpen(host: string, port: number): Promise<boolean> {
  const timeoutMs = 5_000;
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const done = (open: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
    socket.connect(port, host);
  });
}

async function probeHostingerVm(
  vmId: number,
  client: ProbeClient,
  tcp: (host: string, port: number) => Promise<boolean>
): Promise<VmProbe> {
  try {
    const vm = await client.getVirtualMachine(vmId);
    const listed = vm.ipv4 ?? [];
    const raw = (listed[0]?.address ?? "").trim();
    const ipv4 = raw.length > 0 ? raw : null;
    if (vm.state !== "running" || !ipv4) return { reachable: false, ipv4 };
    const open = await tcp(ipv4, 22);
    return { reachable: open, ipv4 };
  } catch {
    return { reachable: false, ipv4: null };
  }
}

function hostingerClient(): HostingerClient | null {
  const token = (process.env.HOSTINGER_API_TOKEN ?? "").trim();
  if (!token) return null;
  const configured = process.env.HOSTINGER_API_BASE_URL?.trim() ?? "";
  const baseUrl = configured.length > 0 ? configured : DEFAULT_HOSTINGER_BASE_URL;
  return new HostingerClient({ baseUrl, token });
}

async function openSwapTunnel(
  businessId: string,
  tier: string
): Promise<{ token: string; voiceHostname: string }> {
  const provisioner = cloudflareTunnelProvisionerFromEnv();
  if (!provisioner) throw new Error("Cloudflare tunnel is not configured");
  const business = await getBusiness(businessId);
  const residency = business?.data_residency_mode ?? "supabase";
  const tunnel = await provisioner({
    businessId,
    renderEnabled: tier !== "starter",
    dataEnabled: tier === "enterprise" && residency !== "supabase"
  });
  if (!tunnel.token || !tunnel.voiceHostname) {
    throw new Error("Cloudflare tunnel did not return a token and voice hostname");
  }
  return { token: tunnel.token, voiceHostname: tunnel.voiceHostname };
}

async function redeploySwap(input: {
  businessId: string;
  vpsId: string;
  tunnelToken: string;
}): Promise<{ ok: boolean; detail: string }> {
  const token = (process.env.HOSTINGER_API_TOKEN ?? "").trim();
  if (!token) throw new Error("HOSTINGER_API_TOKEN is not configured");
  const business = await getBusiness(input.businessId);
  const bundle = await packDeployClientTree(deployClientBundleDir(), process.env);
  const result = await redeployDeployClientTarget(
    {
      businessId: input.businessId,
      hostingerVpsId: input.vpsId,
      tier: business?.tier ?? "standard",
      vpsSize: business?.vps_size ?? null,
      dataResidencyMode: business?.data_residency_mode ?? null
    },
    "bundle",
    token,
    {
      ref: "bundle",
      commit: bundle.commit,
      archiveBase64: bundle.archiveBase64,
      worktreeDiffers: false
    },
    { tunnelToken: input.tunnelToken }
  );
  return {
    ok: result.ok,
    detail: result.detail ?? (result.ok ? "ok" : "failed")
  };
}

async function reconnectSwapTelnyx(input: {
  businessId: string;
  voiceHostname: string;
}): Promise<void> {
  const origin = `wss://${input.voiceHostname}`;
  const route = await getTelnyxVoiceRouteForBusiness(input.businessId);
  if (route) {
    await upsertTelnyxVoiceRoute({
      toE164: route.to_e164,
      businessId: input.businessId,
      mediaWssOrigin: origin,
      mediaPath: route.media_path || "/voice/stream"
    });
  }
  await upsertBusinessTelnyxSettings({
    businessId: input.businessId,
    bridgeMediaWssOrigin: origin
  });
  if (!route) return;
  const settings = await getBusinessTelnyxSettings(input.businessId);
  const connectionId = settings?.telnyx_connection_id?.trim() ?? "";
  if (!connectionId) return;
  const apiKey = (process.env.TELNYX_API_KEY ?? "").trim();
  if (!apiKey) throw new Error("TELNYX_API_KEY is not configured");
  const numbers = new TelnyxNumbersClient({ apiKey });
  await numbers.updatePhoneNumber({
    phoneNumberIdOrE164: route.to_e164,
    connectionId
  });
}

function swapLeaseOwner(jobId: string | null | undefined): string {
  const id = jobId?.trim() ?? "";
  return id.length > 0 ? `swap:${id}` : "swap:unknown";
}

export function liveSwapDeps(log: (line: string) => void, jobId?: string | null): SwapEngineDeps {
  // Move hardware claims with the admin email. A swap must not share that
  // owner, or renew would extend the move's lease and then run on top of it.
  const requestedBy = swapLeaseOwner(jobId);
  return {
    now: () => new Date(),
    log,
    loadBusiness: async (id) => {
      const row = await getBusiness(id);
      if (!row) return null;
      return {
        id: row.id,
        name: row.name,
        status: row.status,
        tier: row.tier,
        vpsProvider: row.vps_provider ?? null,
        residencyMode: row.data_residency_mode ?? null,
        hostingerVpsId: row.hostinger_vps_id
      };
    },
    loadInventory: async (vmId) => {
      const row = await getVpsInventoryByVmId(vmId);
      if (!row) return null;
      return {
        vmId: row.vm_id,
        plan: row.plan,
        state: row.state,
        assignedBusinessId: row.assigned_business_id,
        billingSubscriptionId: row.hostinger_billing_subscription_id
      };
    },
    loadKey: async (vpsId) => {
      const row = await getActiveVpsSshKey(vpsId);
      if (!row) return null;
      return { id: row.id, businessId: row.business_id };
    },
    probe: async (vmId) => {
      const client = hostingerClient();
      if (!client) return { reachable: false, ipv4: null };
      return probeHostingerVm(vmId, client, tcpPortOpen);
    },
    latestBackup: async (businessId) => {
      const row = await getDataBackup(businessId);
      if (!row) return null;
      return {
        storagePath: row.storage_path,
        sha256: row.sha256,
        sizeBytes: row.size_bytes,
        createdAt: row.updated_at
      };
    },
    backupFresh: async (input) => {
      const fresh = await backupBusinessData(input);
      return {
        storagePath: fresh.storagePath,
        sha256: fresh.sha256,
        sizeBytes: fresh.sizeBytes
      };
    },
    setVpsPointer: (businessId, vmId, plan) => setBusinessVpsPointer({ businessId, vmId, plan }),
    reassignInventory: (input) => reassignInventoryForSwap(input),
    reassignKey: async (keyId, businessId) => {
      await reassignVpsSshKeyBusiness(keyId, businessId);
    },
    setBillingLink: async (businessId, billingSubscriptionId) => {
      const sub = await getSubscription(businessId);
      if (!sub) {
        log(`no subscription row for ${businessId}. Left the tenant link unchanged.`);
        return;
      }
      if (sub.hostinger_billing_subscription_id === billingSubscriptionId) return;
      await updateSubscription(sub.id, {
        hostinger_billing_subscription_id: billingSubscriptionId
      });
    },
    restore: async (input) => {
      await restoreBusinessData(input);
    },
    openTunnel: (businessId, tier) => openSwapTunnel(businessId, tier),
    redeploy: (input) => redeploySwap(input),
    reconnectTelnyx: (input) => reconnectSwapTelnyx(input),
    renewLock: (businessId) => renewVpsMigrationLock(businessId, requestedBy),
    claimLock: (businessId) => tryClaimVpsMigration(businessId, requestedBy, "swap"),
    releaseLock: (businessId) => releaseVpsMigrationLock(businessId)
  };
}

/** Pending swaps whose deferred VM now answers get one worker kick. */
export async function resumePendingSwapsLive(): Promise<{
  kicked: string[];
  waiting: string[];
  errors: string[];
}> {
  const jobs: OpsJobRow[] = await listOpenSwapJobs();
  const pending = jobs.filter((job) => job.status === "pending");
  const lockNotes: string[] = [];
  for (const job of pending) {
    const gate = await ensureSwapLocks(job, liveSwapDeps(() => undefined, job.id));
    if (gate === "held") continue;
    lockNotes.push(`${job.id} migration lock: ${gate}`);
  }
  const client = hostingerClient();
  const resumed = await resumePendingVpsSwaps({
    jobs: pending,
    probe: async (vmId) => {
      if (!client) return false;
      const probed = await probeHostingerVm(vmId, client, tcpPortOpen);
      return probed.reachable;
    },
    kick: async (id) => {
      const kicked = await kickAdminOpsWorker(id);
      if (!kicked.ok) throw new Error(kicked.skipped);
    }
  });
  return { ...resumed, errors: [...lockNotes, ...resumed.errors] };
}
