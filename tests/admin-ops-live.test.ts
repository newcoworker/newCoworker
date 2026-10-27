import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  listCatalog: vi.fn(),
  getVirtualMachine: vi.fn(async () => ({ id: 1 })),
  listVirtualMachines: vi.fn(async () => []),
  listBillingSubscriptions: vi.fn(async () => []),
  constructed: [] as Array<{ baseUrl: string; token: string }>
}));

vi.mock("@/lib/db/businesses", () => ({
  getBusiness: vi.fn(),
  listBusinesses: vi.fn(),
  updateBusinessVpsSize: vi.fn(),
  updateBusinessVpsSizeOverride: vi.fn()
}));
vi.mock("@/lib/db/subscriptions", () => ({
  getSubscription: vi.fn(),
  listBusinessIdsWithLiveSubscription: vi.fn(),
  updateSubscription: vi.fn()
}));
vi.mock("@/lib/db/vps-inventory", () => ({ listVpsInventory: vi.fn() }));
vi.mock("@/lib/db/hostinger-billing-terms", () => ({ listHostingerBillingTerms: vi.fn(async () => []) }));
vi.mock("@/lib/db/vps-ssh-keys", () => ({
  getActiveVpsSshKey: vi.fn(),
  getActiveVpsSshKeyForBusiness: vi.fn(async () => ({ id: "k" }))
}));
vi.mock("@/lib/admin/ops-jobs", () => ({
  claimAdminOpsJob: vi.fn(async () => null),
  getAdminOpsJob: vi.fn(),
  markAdminOpsInflight: vi.fn(async () => undefined),
  saveAdminOpsJob: vi.fn(async () => undefined)
}));
vi.mock("@/lib/admin/ops-kick", () => ({
  kickAdminOpsWorker: vi.fn(async () => ({ ok: true }))
}));
vi.mock("@/lib/admin/ops-migrate", () => ({
  applyVpsSizeForOps: vi.fn(async () => ({ ok: true, detail: "new vm 1" }))
}));
vi.mock("@/lib/hostinger/client", () => ({
  DEFAULT_HOSTINGER_BASE_URL: "https://default.example",
  HostingerClient: class {
    constructor(opts: { baseUrl: string; token: string }) {
      h.constructed.push(opts);
    }
    listCatalog = h.listCatalog;
    getVirtualMachine = h.getVirtualMachine;
    listVirtualMachines = h.listVirtualMachines;
    listBillingSubscriptions = h.listBillingSubscriptions;
  }
}));
vi.mock("@/lib/hostinger/ssh", () => ({ sshExec: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })) }));
vi.mock("@/lib/hostinger/ssh-pinned", () => ({
  sshExecPinned: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }))
}));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/email/ops-notify", () => ({ sendOpsHardwareMigrationEmail: vi.fn() }));
vi.mock("@/lib/hostinger/data-migration", () => ({
  backupBusinessData: vi.fn(),
  restoreBusinessData: vi.fn()
}));
vi.mock("@/lib/provisioning/orchestrate", () => ({ orchestrateProvisioning: vi.fn() }));
vi.mock("@/lib/db/vps-migration-locks", () => ({
  tryClaimVpsMigration: vi.fn(),
  releaseVpsMigrationLock: vi.fn()
}));
vi.mock("@/lib/vps/migrate-size", () => ({ migrateBusinessVpsSize: vi.fn() }));
vi.mock("@/lib/vps/deploy-client-bundle", () => ({
  deployClientBundleDir: () => "/bundle/vps",
  packDeployClientTree: vi.fn(async () => ({
    commit: "abcdef1234567890abcdef1234567890abcdef12",
    commitLabel: "git" as const,
    archiveBase64: "YQ==",
    archiveSha256: "b".repeat(64)
  }))
}));
vi.mock("@/lib/vps/posture-report", () => ({
  runReadOnlyPostureReport: vi.fn(async (deps: {
    getVirtualMachine: (id: number) => Promise<unknown>;
    listVirtualMachines: () => Promise<unknown>;
    listBillingSubscriptions: () => Promise<unknown>;
    listBillingTerms: () => Promise<unknown>;
  }, businessId: string | null) => {
    await deps.getVirtualMachine(4);
    await deps.listVirtualMachines();
    await deps.listBillingSubscriptions();
    await deps.listBillingTerms();
    return `report ${businessId ?? "fleet"}`;
  })
}));
vi.mock("../scripts/lib/deploy-client-run", () => ({
  redeployDeployClientTarget: vi.fn()
}));
vi.mock("../scripts/lib/redeploy-tenant-vps", () => ({
  resolveTenantVpsPublicIp: vi.fn(async () => "203.0.113.8")
}));
vi.mock("@/lib/vps/swap-live", () => ({
  liveSwapDeps: vi.fn((log: (line: string) => void) => ({ log }))
}));
vi.mock("@/lib/vps/swap-tenants", () => ({
  runSwapPhase: vi.fn(async () => "next")
}));

import { getBusiness } from "@/lib/db/businesses";
import { getActiveVpsSshKeyForBusiness } from "@/lib/db/vps-ssh-keys";
import { getAdminOpsJob, markAdminOpsInflight, claimAdminOpsJob, saveAdminOpsJob } from "@/lib/admin/ops-jobs";
import { kickAdminOpsWorker } from "@/lib/admin/ops-kick";
import { applyVpsSizeForOps } from "@/lib/admin/ops-migrate";
import { logger } from "@/lib/logger";
import { sshExec } from "@/lib/hostinger/ssh";
import { sshExecPinned } from "@/lib/hostinger/ssh-pinned";
import { listHostingerBillingTerms } from "@/lib/db/hostinger-billing-terms";
import { packDeployClientTree } from "@/lib/vps/deploy-client-bundle";
import { VPS_SIZE_PRICE_ITEM } from "@/lib/hostinger/provision";
import { HQ_BUSINESS_ID } from "@/lib/vps/shared-hardware";
import { redeployDeployClientTarget } from "../scripts/lib/deploy-client-run";
import { resolveTenantVpsPublicIp } from "../scripts/lib/redeploy-tenant-vps";
import * as vpsServiceRedeploy from "@/lib/vps/vps-service-redeploy";
import { OPS_LEASE_MS } from "@/lib/admin/ops-runner";
import { liveSwapDeps } from "@/lib/vps/swap-live";
import { runSwapPhase } from "@/lib/vps/swap-tenants";
import { liveOpsIo } from "@/lib/admin/ops-live";
import type { OpsJobRow } from "@/lib/admin/ops-jobs";
import type { OpsTarget } from "@/lib/admin/ops-jobs";

const BIZ = "11111111-1111-4111-8111-111111111111";
const SECRET = "service-role-secret-value";

function target(id: string, name = "Acme"): OpsTarget {
  return { businessId: id, businessName: name, vpsId: "42" };
}

describe("live ops dependencies", () => {
  const env = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    h.constructed.length = 0;
    process.env = { ...env };
    delete process.env.HOSTINGER_API_TOKEN;
    delete process.env.HOSTINGER_API_BASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    vi.mocked(getBusiness).mockImplementation(async (id: string) => {
      if (id === "missing") return null;
      if (id === HQ_BUSINESS_ID) {
        return {
          id,
          name: "HQ",
          tier: "standard",
          vps_size: "kvm1",
          vps_provider: "hostinger",
          data_residency_mode: "supabase"
        } as never;
      }
      if (id === "bare") {
        return {
          id,
          name: "Bare",
          tier: "starter",
          vps_size: null,
          vps_provider: null,
          data_residency_mode: null
        } as never;
      }
      return {
        id,
        name: "Acme",
        tier: "enterprise",
        vps_size: "kvm4",
        vps_provider: "hostinger",
        data_residency_mode: "supabase"
      } as never;
    });
    h.listCatalog.mockResolvedValue([
      { prices: [{ id: VPS_SIZE_PRICE_ITEM.kvm4, price: 2000, period_unit: "month" }] }
    ]);
    vi.mocked(redeployDeployClientTarget).mockResolvedValue({
      ok: true,
      detail: "ignored",
      stdoutTail: "tail"
    } as never);
  });

  it("names a co-tenant and stays quiet for a normal box", () => {
    const note = liveOpsIo().deps.sharedNote;
    expect(note(BIZ)).toBeNull();
    expect(note(HQ_BUSINESS_ID)).toContain("JobArms");
  });

  it("wires ssh, cancellation, redaction, and the posture lookups", async () => {
    process.env.SUPABASE_SERVICE_ROLE_KEY = SECRET;
    process.env.HOSTINGER_API_TOKEN = "hostinger-token-value";
    process.env.HOSTINGER_API_BASE_URL = "https://custom.example";
    const deps = liveOpsIo().deps;
    expect(deps.now()).toBeInstanceOf(Date);
    expect(deps.redact(`token ${SECRET}`)).not.toContain(SECRET);
    expect(typeof deps.previewChatWorkerUpdate).toBe("function");
    expect(typeof deps.updateChatWorker).toBe("function");
    expect(deps.boxVerifyCommand).toContain("docker ps");

    vi.mocked(getAdminOpsJob).mockResolvedValueOnce(null);
    expect(await deps.isCancelled("j")).toBe(false);
    vi.mocked(getAdminOpsJob).mockResolvedValueOnce({ status: "cancelled" } as OpsJobRow);
    expect(await deps.isCancelled("j")).toBe(true);
    vi.mocked(getAdminOpsJob).mockResolvedValueOnce({ status: "running" } as OpsJobRow);
    expect(await deps.isCancelled("j")).toBe(false);

    await deps.markInflight({ id: "j", step_index: 2 } as OpsJobRow);
    expect(markAdminOpsInflight).toHaveBeenCalledWith("j", 2);
    await deps.loadKey(BIZ);

    const key = { id: "k", ssh_username: "root", private_key_pem: "pem" };
    await deps.sshExec({
      host: "203.0.113.1",
      username: "root",
      privateKeyPem: "pem",
      command: "id",
      timeoutMs: 1000
    });
    expect(sshExec).toHaveBeenCalledWith(expect.objectContaining({ command: "id", host: "203.0.113.1" }));
    await deps.sshExecPinned(key, {
      host: "203.0.113.1",
      port: 22,
      username: "root",
      privateKeyPem: "pem",
      command: "verify",
      stdin: "body",
      timeoutMs: 1000
    });
    expect(sshExecPinned).toHaveBeenCalledWith(key, expect.objectContaining({ stdin: "body", command: "verify" }));

    expect(await deps.resolveIp("42")).toBe("203.0.113.8");
    expect(resolveTenantVpsPublicIp).toHaveBeenCalledWith("42", "hostinger-token-value", "[admin-ops]");

    delete process.env.HOSTINGER_API_TOKEN;
    await expect(deps.resolveIp("42")).rejects.toThrow(/HOSTINGER_API_TOKEN/);

    expect(await deps.postureReport(BIZ)).toBe(`report ${BIZ}`);
    expect(h.getVirtualMachine).toHaveBeenCalledWith(4);
    expect(h.listVirtualMachines).toHaveBeenCalled();
    expect(h.listBillingSubscriptions).toHaveBeenCalled();
    expect(listHostingerBillingTerms).toHaveBeenCalled();
    expect(deps.sharedNote(HQ_BUSINESS_ID)).toContain("JobArms");
  });

  it("previews a move with a catalog price, a shared box, a refusal, and a catalog failure", async () => {
    process.env.HOSTINGER_API_TOKEN = "hostinger-token-value";
    process.env.HOSTINGER_API_BASE_URL = "https://custom.example";
    const deps = liveOpsIo().deps;

    expect(await deps.migratePreview(target("missing"), "kvm4")).toMatch(/not found/);

    h.listCatalog.mockResolvedValue([
      {
        prices: [
          { id: VPS_SIZE_PRICE_ITEM.kvm2, price: 1000, period_unit: "month" },
          { id: VPS_SIZE_PRICE_ITEM.kvm4, price: 2000, period_unit: "month" }
        ]
      }
    ]);
    const priced = await deps.migratePreview(target(BIZ), "kvm2");
    expect(priced).toContain("$10.00/month");
    expect(priced).toContain("kvm4 -> kvm2");
    expect(h.constructed[0]).toEqual({ baseUrl: "https://custom.example", token: "hostinger-token-value" });

    const shared = await deps.migratePreview(target(HQ_BUSINESS_ID), "kvm4");
    expect(shared).toMatch(/shared hardware/);

    const bare = await deps.migratePreview(target("bare"), "kvm8");
    expect(bare).toContain("kvm2 -> kvm8");

    h.listCatalog.mockRejectedValueOnce(new Error("catalog down"));
    const failed = await deps.migratePreview(target(BIZ), "kvm2");
    expect(failed).toContain("price from the live Hostinger catalog");

    delete process.env.HOSTINGER_API_TOKEN;
    const offline = await deps.migratePreview(target(BIZ), "nope");
    expect(offline).toMatch(/kvm1, kvm2, kvm4, or kvm8/);
  });

  it("applies a size only when it is a real size", async () => {
    const deps = liveOpsIo().deps;
    expect(await deps.migrateApply(target(BIZ), "huge", "ops@example.com")).toEqual({
      ok: false,
      detail: "size must be kvm1, kvm2, kvm4, or kvm8"
    });
    expect(applyVpsSizeForOps).not.toHaveBeenCalled();

    await deps.migrateApply(target("missing", "Fallback"), "kvm2", "ops@example.com");
    expect(applyVpsSizeForOps).toHaveBeenCalledWith(
      expect.objectContaining({ fromSize: "unknown", businessName: "Fallback", targetSize: "kvm2" }),
      expect.anything()
    );
    expect(h.constructed.at(-1)).toEqual({ baseUrl: "https://default.example", token: "" });
    const wired = vi.mocked(applyVpsSizeForOps).mock.calls[0]?.[1] as {
      logError: (message: string, context: Record<string, unknown>) => void;
      logWarn: (message: string, context: Record<string, unknown>) => void;
    };
    wired.logError("e", { businessId: BIZ });
    wired.logWarn("w", { businessId: BIZ });
    expect(logger.error).toHaveBeenCalledWith("e", { businessId: BIZ });
    expect(logger.warn).toHaveBeenCalledWith("w", { businessId: BIZ });

    process.env.HOSTINGER_API_TOKEN = "hostinger-token-value";
    await deps.migrateApply(target("bare"), "kvm4", "ops@example.com");
    expect(applyVpsSizeForOps).toHaveBeenLastCalledWith(
      expect.objectContaining({ fromSize: "kvm2", businessName: "Bare" }),
      expect.objectContaining({
        migrateDeps: expect.objectContaining({ hostinger: expect.anything() })
      })
    );
  });

  it("previews a full redeploy and runs one box from the bundle", async () => {
    const deps = liveOpsIo().deps;
    const preview = await deps.redeployPreview([target(BIZ), target("bare", "Bare")]);
    expect(preview).toContain("source git abcdef12");
    expect(preview).toContain("2 target(s)");
    expect(preview).toContain("DRY  ");
    expect(packDeployClientTree).toHaveBeenCalledWith("/bundle/vps", process.env);

    expect(await deps.redeployOne(target(BIZ))).toEqual({
      ok: false,
      detail: "HOSTINGER_API_TOKEN is not configured",
      output: ""
    });

    process.env.HOSTINGER_API_TOKEN = "hostinger-token-value";
    vi.mocked(redeployDeployClientTarget).mockResolvedValueOnce({
      ok: true,
      stdoutTail: "deployed"
    } as never);
    const ok = await deps.redeployOne(target("missing", "Fallback"));
    expect(ok).toEqual({ ok: true, detail: "ok abcdef12", output: "deployed" });
    expect(redeployDeployClientTarget).toHaveBeenCalledWith(
      expect.objectContaining({ tier: "standard", vpsSize: null, dataResidencyMode: null }),
      "bundle",
      "hostinger-token-value",
      expect.objectContaining({ ref: "bundle", worktreeDiffers: false })
    );

    vi.mocked(redeployDeployClientTarget).mockResolvedValueOnce({
      ok: false,
      detail: "disk full",
      stdoutTail: null
    } as never);
    const failed = await deps.redeployOne(target(BIZ));
    expect(failed).toEqual({ ok: false, detail: "disk full", output: "" });
    expect(redeployDeployClientTarget).toHaveBeenLastCalledWith(
      expect.objectContaining({ tier: "enterprise", vpsSize: "kvm4", dataResidencyMode: "supabase" }),
      "bundle",
      "hostinger-token-value",
      expect.anything()
    );

    vi.mocked(redeployDeployClientTarget).mockResolvedValueOnce({ ok: false } as never);
    const unnamed = await deps.redeployOne(target("bare"));
    expect(unnamed.detail).toBe("failed");
    expect(unnamed.output).toBe("");
  });

  it("loads, claims, saves, and kicks through the live io", async () => {
    const io = liveOpsIo();
    vi.mocked(getAdminOpsJob).mockResolvedValueOnce({ id: "j" } as OpsJobRow);
    expect(await io.load("j")).toEqual({ id: "j" });
    await io.claim("j");
    expect(claimAdminOpsJob).toHaveBeenCalledWith("j", OPS_LEASE_MS, expect.any(Date));
    const row = { id: "j" } as OpsJobRow;
    await io.save(row);
    expect(saveAdminOpsJob).toHaveBeenCalledWith(row);
    await io.kick("j");
    expect(kickAdminOpsWorker).toHaveBeenCalledWith("j");
    expect(io.deps.now()).toBeInstanceOf(Date);
  });

  it("runs a swap step through the engine", async () => {
    const lines: string[] = [];
    const tick = await liveOpsIo().deps.swapTick({ id: "j" } as OpsJobRow, (line) => lines.push(line));
    expect(tick).toBe("next");
    expect(runSwapPhase).toHaveBeenCalled();
    const passed = vi.mocked(liveSwapDeps).mock.calls[0]?.[0];
    passed?.("hello");
    expect(lines).toEqual(["hello"]);
  });

  it("previews and deploys the email worker from this checkout", async () => {
    process.env.CLOUDFLARE_API_TOKEN = "cf-token-value-long";
    process.env.CLOUDFLARE_ACCOUNT_ID = "accountidaccountidaccountid";
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const target = String(url);
      if (target.endsWith("/versions")) {
        const form = init?.body as FormData;
        const metadata = JSON.parse(await (form.get("metadata") as Blob).text()) as { keep_bindings: string[] };
        expect(metadata.keep_bindings).toEqual(["secret_text"]);
        return new Response(JSON.stringify({
          success: true,
          result: { id: "ver-live", metadata: { created_on: "2026-10-19T00:00:00.000Z" } }
        }));
      }
      return new Response(JSON.stringify({
        success: true,
        result: { created_on: "2026-10-19T00:01:00.000Z" }
      }));
    });
    try {
      const preview = await liveOpsIo().deps.emailWorkerPreview();
      expect(preview.ok).toBe(true);
      expect(preview.output).toContain("script nc-email-inbound");
      expect(preview.versionId).toBeNull();
      const deployed = await liveOpsIo().deps.deployEmailWorker();
      expect(deployed.ok).toBe(true);
      expect(deployed.versionId).toBe("ver-live");
      expect(deployed.deployedAt).toBe("2026-10-19T00:01:00.000Z");
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("previews a chat-worker update from the deployed bundle and does not SSH", async () => {
    process.env.VERCEL_GIT_COMMIT_SHA = "abc1234def56789";
    const preview = await liveOpsIo().deps.previewChatWorkerUpdate();
    expect(preview).toContain("source deployed abc1234def56789");
    expect(preview).toContain("Dry-run stops before SSH.");
    expect(preview).not.toContain("git fetch");
    expect(sshExec).not.toHaveBeenCalled();

    delete process.env.VERCEL_GIT_COMMIT_SHA;
    delete process.env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA;
    await expect(liveOpsIo().deps.previewChatWorkerUpdate()).rejects.toThrow(/not a git sha/);
    expect(sshExec).not.toHaveBeenCalled();
  });

  it("keeps an empty output when a chat-worker redeploy reports no tail", async () => {
    process.env.HOSTINGER_API_TOKEN = "hostinger-token-value";
    vi.mocked(getActiveVpsSshKeyForBusiness).mockResolvedValueOnce({
      id: "k",
      ssh_username: "root",
      private_key_pem: "pem"
    } as never);
    const spy = vi.spyOn(vpsServiceRedeploy, "redeployVpsService").mockResolvedValueOnce({
      ok: true,
      commit: "abcdef1234567890abcdef1234567890abcdef12",
      archiveSha256: "ab".repeat(32)
    });
    try {
      const ran = await liveOpsIo().deps.updateChatWorker(target(BIZ));
      expect(ran).toEqual({
        ok: true,
        detail: "ok abcdef12",
        output: ""
      });
      expect(sshExec).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("updates one chat worker from the deployed bundle over bash -s", async () => {
    process.env.VERCEL_GIT_COMMIT_SHA = "abcdef1234567890abcdef1234567890abcdef12";
    process.env.HOSTINGER_API_TOKEN = "hostinger-token-value";
    vi.mocked(getActiveVpsSshKeyForBusiness).mockResolvedValueOnce({
      id: "k",
      ssh_username: "root",
      private_key_pem: "pem"
    } as never);
    vi.mocked(sshExec).mockImplementationOnce(async (opts) => {
      opts.onStdout?.("installed\n");
      return { exitCode: 0, signal: null, stdout: "", stderr: "" };
    });
    const ran = await liveOpsIo().deps.updateChatWorker(target(BIZ));
    expect(ran.ok).toBe(true);
    expect(ran.detail).toBe("ok abcdef12");
    expect(ran.output).toContain("installed");
    const sshArgs = vi.mocked(sshExec).mock.calls[0]?.[0];
    expect(sshArgs?.command).toBe("bash -s");
    expect(sshArgs?.stdin).toContain("MEMORY_CAPTURE");
    expect(sshArgs?.stdin).toContain("vps/scripts/heartbeat.sh");
    expect(sshArgs?.stdin).toContain("reconcile capture env");
    expect(sshArgs?.stdin).not.toContain("git fetch");
    expect(sshArgs?.stdin).not.toContain("FETCH_HEAD");
    expect(sshArgs?.timeoutMs).toBe(12 * 60 * 1000);
    expect(sshArgs?.host).toBe("203.0.113.8");
  });

  it("does not SSH when the chat-worker update has no key, no token, no address, or a bad commit", async () => {
    vi.mocked(getActiveVpsSshKeyForBusiness).mockResolvedValueOnce(null);
    expect(await liveOpsIo().deps.updateChatWorker(target(BIZ))).toEqual({
      ok: false,
      detail: "no active ssh key",
      output: ""
    });

    vi.mocked(getActiveVpsSshKeyForBusiness).mockResolvedValueOnce({
      id: "k",
      ssh_username: "root",
      private_key_pem: "pem"
    } as never);
    delete process.env.HOSTINGER_API_TOKEN;
    expect(await liveOpsIo().deps.updateChatWorker(target(BIZ))).toEqual({
      ok: false,
      detail: "HOSTINGER_API_TOKEN is not configured",
      output: ""
    });

    process.env.HOSTINGER_API_TOKEN = "hostinger-token-value";
    vi.mocked(getActiveVpsSshKeyForBusiness).mockResolvedValueOnce({
      id: "k",
      ssh_username: "",
      private_key_pem: "pem"
    } as never);
    vi.mocked(resolveTenantVpsPublicIp).mockResolvedValueOnce(null);
    expect(await liveOpsIo().deps.updateChatWorker(target(BIZ))).toEqual({
      ok: false,
      detail: "no public ip",
      output: ""
    });

    delete process.env.VERCEL_GIT_COMMIT_SHA;
    delete process.env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA;
    vi.mocked(getActiveVpsSshKeyForBusiness).mockResolvedValueOnce({
      id: "k",
      ssh_username: "ubuntu",
      private_key_pem: "pem"
    } as never);
    vi.mocked(resolveTenantVpsPublicIp).mockResolvedValueOnce("203.0.113.9");
    await expect(liveOpsIo().deps.updateChatWorker(target(BIZ))).rejects.toThrow(/unsafe commit/);
    expect(sshExec).not.toHaveBeenCalled();
  });

  it("reports a chat-worker rebuild that exits non-zero and a thrown ssh error", async () => {
    process.env.VERCEL_GIT_COMMIT_SHA = "abc1234";
    process.env.HOSTINGER_API_TOKEN = "hostinger-token-value";
    vi.mocked(getActiveVpsSshKeyForBusiness).mockResolvedValueOnce({
      id: "k",
      ssh_username: "root",
      private_key_pem: "pem"
    } as never);
    vi.mocked(sshExec).mockImplementationOnce(async (opts) => {
      opts.onStderr?.("build failed");
      return { exitCode: 1, signal: null, stdout: "", stderr: "" };
    });
    const failed = await liveOpsIo().deps.updateChatWorker(target(BIZ));
    expect(failed.ok).toBe(false);
    expect(failed.detail).toBe("failed");
    expect(failed.output).toContain("build failed");

    vi.mocked(getActiveVpsSshKeyForBusiness).mockResolvedValueOnce({
      id: "k",
      ssh_username: "",
      private_key_pem: "pem"
    } as never);
    vi.mocked(sshExec).mockRejectedValueOnce(new Error("socket hang up"));
    await expect(liveOpsIo().deps.updateChatWorker(target(BIZ))).rejects.toThrow(/socket hang up/);
    expect(vi.mocked(sshExec).mock.calls.at(-1)?.[0].username).toBe("root");
  });
});
