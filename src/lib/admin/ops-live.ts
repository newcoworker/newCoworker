/**
 * Real dependencies for the admin ops worker.
 *
 * Secrets stay in this process (the same env the app already deploys with).
 * The browser only receives redacted logs.
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";
import {
  getBusiness,
  listBusinesses,
  updateBusinessVpsSize,
  updateBusinessVpsSizeOverride
} from "@/lib/db/businesses";
import { getSubscription, listBusinessIdsWithLiveSubscription, updateSubscription } from "@/lib/db/subscriptions";
import { listVpsInventory } from "@/lib/db/vps-inventory";
import { listHostingerBillingTerms } from "@/lib/db/hostinger-billing-terms";
import { getActiveVpsSshKey, getActiveVpsSshKeyForBusiness } from "@/lib/db/vps-ssh-keys";
import {
  claimAdminOpsJob,
  getAdminOpsJob,
  markAdminOpsInflight,
  saveAdminOpsJob,
  type OpsTarget
} from "@/lib/admin/ops-jobs";
import { kickAdminOpsWorker } from "@/lib/admin/ops-kick";
import { applyVpsSizeForOps } from "@/lib/admin/ops-migrate";
import { OPS_LEASE_MS, type OpsIo, type OpsRunnerDeps } from "@/lib/admin/ops-runner";
import { runSwapPhase } from "@/lib/vps/swap-tenants";
import { liveSwapDeps } from "@/lib/vps/swap-live";
import { secretValuesFromEnv, redactSecrets } from "@/lib/admin/ops-redact";
import { HostingerClient, DEFAULT_HOSTINGER_BASE_URL } from "@/lib/hostinger/client";
import { sshExec } from "@/lib/hostinger/ssh";
import { sshExecPinned } from "@/lib/hostinger/ssh-pinned";
import { logger } from "@/lib/logger";
import { sendOpsHardwareMigrationEmail } from "@/lib/email/ops-notify";
import { backupBusinessData, restoreBusinessData } from "@/lib/hostinger/data-migration";
import { orchestrateProvisioning } from "@/lib/provisioning/orchestrate";
import { tryClaimVpsMigration, releaseVpsMigrationLock } from "@/lib/db/vps-migration-locks";
import { migrateBusinessVpsSize } from "@/lib/vps/migrate-size";
import { isVpsSize, resolveDeployedVpsSize } from "@/lib/vps/size";
import { VPS_SIZE_PRICE_ITEM } from "@/lib/hostinger/provision";
import { formatVpsCatalogPrice, previewVpsSizeMigration } from "@/lib/vps/migrate-preview";
import { sharedHardwareFor } from "@/lib/vps/shared-hardware";
import { BOX_VERIFY_COMMAND } from "@/lib/vps/box-verify-command";
import { deployClientBundleDir, packDeployClientTree } from "@/lib/vps/deploy-client-bundle";
import { runReadOnlyPostureReport } from "@/lib/vps/posture-report";
import { redeployDeployClientTarget } from "../../../scripts/lib/deploy-client-run";
import { resolveTenantVpsPublicIp } from "../../../scripts/lib/redeploy-tenant-vps";
import {
  deploymentCommitSha,
  packVpsServiceSource,
  redeployVpsService,
  VPS_SERVICES
} from "@/lib/vps/vps-service-redeploy";
import {
  bundleEmailWorker,
  emailWorkerDir,
  publishEmailWorker,
  type EmailWorkerOutcome
} from "@/lib/admin/email-worker-deploy";

function hostinger(): HostingerClient {
  return new HostingerClient({
    baseUrl: process.env.HOSTINGER_API_BASE_URL ?? DEFAULT_HOSTINGER_BASE_URL,
    token: process.env.HOSTINGER_API_TOKEN ?? ""
  });
}

const UPDATE_WORKER_TIMEOUT_MS = 12 * 60 * 1000;

/**
 * Prove the deployed bundle can be packed, and that this process knows
 * which commit it is, before a dry-run reports success. No SSH.
 */
async function previewChatWorkerUpdate(): Promise<string> {
  const packed = await packVpsServiceSource(VPS_SERVICES["chat-worker"]);
  const commit = deploymentCommitSha();
  if (!/^[0-9a-f]{7,40}$/i.test(commit)) {
    throw new Error(
      `deployed commit ${JSON.stringify(commit)} is not a git sha. Refusing to update a box.`
    );
  }
  return [
    `source deployed ${commit}`,
    `archive ${packed.archiveSha256.slice(0, 12)}`,
    "Dry-run stops before SSH."
  ].join("\n");
}

async function updateChatWorker(target: OpsTarget): Promise<{ ok: boolean; detail: string; output: string }> {
  const key = await getActiveVpsSshKeyForBusiness(target.businessId);
  if (!key) return { ok: false, detail: "no active ssh key", output: "" };
  const token = (process.env.HOSTINGER_API_TOKEN ?? "").trim();
  if (!token) return { ok: false, detail: "HOSTINGER_API_TOKEN is not configured", output: "" };
  const ip = await resolveTenantVpsPublicIp(target.vpsId, token, "[admin-ops]");
  if (!ip) return { ok: false, detail: "no public ip", output: "" };
  const result = await redeployVpsService({
    spec: VPS_SERVICES["chat-worker"],
    target: {
      host: ip,
      username: key.ssh_username || "root",
      privateKeyPem: key.private_key_pem
    },
    timeoutMs: UPDATE_WORKER_TIMEOUT_MS
  });
  return {
    ok: result.ok,
    detail: result.ok ? `ok ${result.commit.slice(0, 8)}` : "failed",
    output: result.outputTail ?? ""
  };
}

function chatWorkerSharedNote(businessId: string): string | null {
  const shared = sharedHardwareFor(businessId);
  if (!shared) return null;
  const others = shared.coTenants.map((co) => `${co.name} [${co.product}]`).join("; ");
  return `NOTE: co-tenanted box, also runs ${others}`;
}

async function migratePreview(target: OpsTarget, size: string): Promise<string> {
  const business = await getBusiness(target.businessId);
  if (!business) return `business ${target.businessId} not found`;
  const shared = sharedHardwareFor(target.businessId);
  let priceLabel: string | null = null;
  if ((process.env.HOSTINGER_API_TOKEN ?? "").trim() && isVpsSize(size)) {
    try {
      const catalog = await hostinger().listCatalog("VPS");
      priceLabel = formatVpsCatalogPrice(catalog, VPS_SIZE_PRICE_ITEM[size]);
    } catch {
      priceLabel = null;
    }
  }
  return previewVpsSizeMigration({
    name: business.name,
    id: business.id,
    tier: business.tier,
    vpsSize: business.vps_size ?? null,
    vpsProvider: business.vps_provider ?? null,
    residencyMode: business.data_residency_mode ?? null,
    targetSize: size,
    sharedSummary: shared
      ? `${shared.businessName} runs on shared hardware (VM ${shared.vmId}).`
      : null,
    priceLabel
  });
}

async function migrateApply(
  target: OpsTarget,
  size: string,
  actor: string
): Promise<{ ok: boolean; detail: string }> {
  if (!isVpsSize(size)) return { ok: false, detail: "size must be kvm1, kvm2, kvm4, or kvm8" };
  const business = await getBusiness(target.businessId);
  const fromSize = business
    ? resolveDeployedVpsSize(business.tier, business.vps_size)
    : "unknown";
  return applyVpsSizeForOps(
    {
      businessId: target.businessId,
      businessName: business?.name ?? target.businessName,
      fromSize,
      targetSize: size,
      requestedBy: actor
    },
    {
      tryClaim: tryClaimVpsMigration,
      release: releaseVpsMigrationLock,
      migrate: migrateBusinessVpsSize,
      migrateDeps: {
        getBusiness,
        getSubscription,
        updateSubscription,
        updateBusinessVpsSize,
        updateBusinessVpsSizeOverride,
        getActiveVpsSshKey,
        hostinger: hostinger(),
        backupBusinessData,
        restoreBusinessData,
        orchestrateProvisioning,
        sendOpsEmail: sendOpsHardwareMigrationEmail
      },
      sendOpsEmail: sendOpsHardwareMigrationEmail,
      logError: (message, context) => logger.error(message, context),
      logWarn: (message, context) => logger.warn(message, context)
    }
  );
}

async function redeployPreview(targets: OpsTarget[]): Promise<string> {
  const bundle = await packDeployClientTree(deployClientBundleDir(), process.env);
  const lines = [
    `source ${bundle.commitLabel} ${bundle.commit}`,
    `${targets.length} target(s). Dry-run stops before SSH and does not mint a gateway token.`
  ];
  for (const target of targets) {
    lines.push(`DRY  ${target.businessId} vps=${target.vpsId} ${target.businessName}`);
  }
  return lines.join("\n");
}

async function redeployOne(target: OpsTarget): Promise<{ ok: boolean; detail: string; output: string }> {
  const token = (process.env.HOSTINGER_API_TOKEN ?? "").trim();
  if (!token) return { ok: false, detail: "HOSTINGER_API_TOKEN is not configured", output: "" };
  const bundle = await packDeployClientTree(deployClientBundleDir(), process.env);
  const business = await getBusiness(target.businessId);
  const result = await redeployDeployClientTarget(
    {
      businessId: target.businessId,
      hostingerVpsId: target.vpsId,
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
    }
  );
  return {
    ok: result.ok,
    detail: result.ok ? `ok ${bundle.commit.slice(0, 8)}` : result.detail ?? "failed",
    output: result.stdoutTail ?? ""
  };
}

async function runEmailWorker(dryRun: boolean): Promise<EmailWorkerOutcome> {
  const dir = emailWorkerDir();
  const toml = await fs.readFile(path.join(dir, "wrangler.toml"), "utf8");
  const script = await bundleEmailWorker(path.join(dir, "src", "index.ts"));
  return publishEmailWorker({
    toml,
    script,
    env: process.env,
    fetchImpl: globalThis.fetch,
    dryRun
  });
}

function createLiveOpsDeps(): OpsRunnerDeps {
  return {
    now: () => new Date(),
    redact: (text) => redactSecrets(text, secretValuesFromEnv(process.env)),
    isCancelled: async (id) => {
      const row = await getAdminOpsJob(id);
      return row?.status === "cancelled";
    },
    markInflight: (job) => markAdminOpsInflight(job.id, job.step_index),
    loadKey: (businessId) => getActiveVpsSshKeyForBusiness(businessId),
    resolveIp: async (vpsId) => {
      const token = (process.env.HOSTINGER_API_TOKEN ?? "").trim();
      if (!token) throw new Error("HOSTINGER_API_TOKEN is not configured");
      return resolveTenantVpsPublicIp(vpsId, token, "[admin-ops]");
    },
    sshExec: (opts) =>
      sshExec({
        host: opts.host,
        username: opts.username,
        privateKeyPem: opts.privateKeyPem,
        command: opts.command,
        timeoutMs: opts.timeoutMs
      }),
    sshExecPinned: (key, opts) =>
      sshExecPinned(key, {
        host: opts.host,
        port: opts.port,
        username: opts.username,
        privateKeyPem: opts.privateKeyPem,
        command: opts.command,
        stdin: opts.stdin,
        timeoutMs: opts.timeoutMs
      }),
    sharedNote: chatWorkerSharedNote,
    previewChatWorkerUpdate,
    updateChatWorker,
    boxVerifyCommand: BOX_VERIFY_COMMAND,
    postureReport: (businessId) =>
      runReadOnlyPostureReport(
        {
          listBusinesses,
          listBusinessIdsWithLiveSubscription,
          listInventory: listVpsInventory,
          getVirtualMachine: (vmId) => hostinger().getVirtualMachine(vmId),
          listVirtualMachines: () => hostinger().listVirtualMachines(),
          listBillingSubscriptions: () => hostinger().listBillingSubscriptions(),
          listBillingTerms: () => listHostingerBillingTerms()
        },
        businessId
      ),
    migratePreview,
    migrateApply,
    redeployPreview,
    redeployOne,
    swapTick: (job, log) => runSwapPhase(job, liveSwapDeps(log, job.id)),
    emailWorkerPreview: () => runEmailWorker(true),
    deployEmailWorker: () => runEmailWorker(false)
  };
}

export function liveOpsIo(): OpsIo {
  return {
    load: (id) => getAdminOpsJob(id),
    claim: (id) => claimAdminOpsJob(id, OPS_LEASE_MS, new Date()),
    save: (job) => saveAdminOpsJob(job),
    kick: async (id) => {
      await kickAdminOpsWorker(id);
    },
    deps: createLiveOpsDeps()
  };
}
