import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  getVirtualMachine: vi.fn(),
  constructed: [] as Array<{ baseUrl: string; token: string }>,
  mode: "connect" as "connect" | "timeout" | "error" | "double",
  last: { host: "", port: 0, timeout: 0 }
}));

vi.mock("node:net", () => ({
  default: {
    Socket: class {
      handlers = new Map<string, () => void>();
      setTimeout(ms: number) {
        h.last.timeout = ms;
      }
      once(event: string, cb: () => void) {
        this.handlers.set(event, cb);
        return this;
      }
      connect(port: number, host: string) {
        h.last.host = host;
        h.last.port = port;
        if (h.mode === "connect" || h.mode === "double") this.handlers.get("connect")?.();
        if (h.mode === "double") this.handlers.get("connect")?.();
        if (h.mode === "timeout") this.handlers.get("timeout")?.();
        if (h.mode === "error") this.handlers.get("error")?.();
      }
      destroy() {
        return undefined;
      }
    }
  }
}));

vi.mock("@/lib/admin/ops-jobs", () => ({ listOpenSwapJobs: vi.fn() }));
vi.mock("@/lib/db/vps-migration-locks", () => ({
  tryClaimVpsMigration: vi.fn(async () => true),
  renewVpsMigrationLock: vi.fn(async () => true),
  releaseVpsMigrationLock: vi.fn(async () => undefined)
}));
vi.mock("@/lib/admin/ops-kick", () => ({ kickAdminOpsWorker: vi.fn() }));
vi.mock("@/lib/cloudflare/tunnel", () => ({ cloudflareTunnelProvisionerFromEnv: vi.fn() }));
vi.mock("@/lib/db/businesses", () => ({ getBusiness: vi.fn() }));
vi.mock("@/lib/db/data-backups", () => ({ getDataBackup: vi.fn() }));
vi.mock("@/lib/db/subscriptions", () => ({
  getSubscription: vi.fn(),
  updateSubscription: vi.fn()
}));
vi.mock("@/lib/db/telnyx-routes", () => ({
  getBusinessTelnyxSettings: vi.fn(),
  getTelnyxVoiceRouteForBusiness: vi.fn(),
  upsertBusinessTelnyxSettings: vi.fn(),
  upsertTelnyxVoiceRoute: vi.fn()
}));
vi.mock("@/lib/db/vps-inventory", () => ({ getVpsInventoryByVmId: vi.fn() }));
vi.mock("@/lib/db/vps-ssh-keys", () => ({
  getActiveVpsSshKey: vi.fn(),
  reassignVpsSshKeyBusiness: vi.fn()
}));
vi.mock("@/lib/hostinger/client", () => ({
  DEFAULT_HOSTINGER_BASE_URL: "https://default.example",
  HostingerClient: class {
    constructor(opts: { baseUrl: string; token: string }) {
      h.constructed.push(opts);
    }
    getVirtualMachine = h.getVirtualMachine;
  }
}));
vi.mock("@/lib/hostinger/data-migration", () => ({
  backupBusinessData: vi.fn(),
  restoreBusinessData: vi.fn()
}));
vi.mock("@/lib/telnyx/numbers", () => ({
  TelnyxNumbersClient: class {
    constructor(public opts: { apiKey: string }) {}
    updatePhoneNumber(input: { phoneNumberIdOrE164: string; connectionId: string }) {
      return Promise.resolve(input);
    }
  }
}));
vi.mock("@/lib/vps/deploy-client-bundle", () => ({
  deployClientBundleDir: () => "/bundle/vps",
  packDeployClientTree: vi.fn(async () => ({
    commit: "abc",
    archiveBase64: "YQ=="
  }))
}));
vi.mock("@/lib/vps/swap-writes", () => ({
  reassignInventoryForSwap: vi.fn(),
  setBusinessVpsPointer: vi.fn()
}));
vi.mock("../scripts/lib/deploy-client-run", () => ({
  redeployDeployClientTarget: vi.fn()
}));

import { kickAdminOpsWorker } from "@/lib/admin/ops-kick";
import { listOpenSwapJobs } from "@/lib/admin/ops-jobs";
import {
  releaseVpsMigrationLock,
  renewVpsMigrationLock,
  tryClaimVpsMigration
} from "@/lib/db/vps-migration-locks";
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
import { backupBusinessData, restoreBusinessData } from "@/lib/hostinger/data-migration";
import { TelnyxNumbersClient } from "@/lib/telnyx/numbers";
import { packDeployClientTree } from "@/lib/vps/deploy-client-bundle";
import { reassignInventoryForSwap, setBusinessVpsPointer } from "@/lib/vps/swap-writes";
import { liveSwapDeps, resumePendingSwapsLive } from "@/lib/vps/swap-live";
import { redeployDeployClientTarget } from "../scripts/lib/deploy-client-run";

const BIZ = "056034a7-e84c-444d-8d15-747eeb1fa899";

describe("live probe", () => {
  const env = { ...process.env };

  beforeEach(() => {
    process.env = { ...env, HOSTINGER_API_TOKEN: "token" };
    h.mode = "connect";
    h.last = { host: "", port: 0, timeout: 0 };
    h.getVirtualMachine.mockReset();
  });

  it("treats a thrown lookup, a stopped vm, or a closed port as unreachable", async () => {
    const deps = liveSwapDeps(() => undefined);
    h.getVirtualMachine.mockRejectedValueOnce(new Error("down"));
    await expect(deps.probe(1)).resolves.toEqual({ reachable: false, ipv4: null });
    h.getVirtualMachine.mockResolvedValueOnce({});
    await expect(deps.probe(1)).resolves.toEqual({ reachable: false, ipv4: null });
    h.getVirtualMachine.mockResolvedValueOnce({ ipv4: [] });
    await expect(deps.probe(1)).resolves.toEqual({ reachable: false, ipv4: null });
    h.getVirtualMachine.mockResolvedValueOnce({ ipv4: [{}] });
    await expect(deps.probe(1)).resolves.toEqual({ reachable: false, ipv4: null });
    h.getVirtualMachine.mockResolvedValueOnce({ ipv4: [{ address: "  " }] });
    await expect(deps.probe(1)).resolves.toEqual({ reachable: false, ipv4: null });
    h.getVirtualMachine.mockResolvedValueOnce({
      state: "stopped",
      ipv4: [{ address: "203.0.113.9" }]
    });
    await expect(deps.probe(1)).resolves.toEqual({ reachable: false, ipv4: "203.0.113.9" });
    h.mode = "timeout";
    h.getVirtualMachine.mockResolvedValueOnce({
      state: "running",
      ipv4: [{ address: "203.0.113.9" }]
    });
    await expect(deps.probe(7)).resolves.toEqual({ reachable: false, ipv4: "203.0.113.9" });
    expect(h.last).toMatchObject({ host: "203.0.113.9", port: 22, timeout: 5000 });
    h.mode = "error";
    h.getVirtualMachine.mockResolvedValueOnce({
      state: "running",
      ipv4: [{ address: "203.0.113.9" }]
    });
    await expect(deps.probe(7)).resolves.toEqual({ reachable: false, ipv4: "203.0.113.9" });
    h.mode = "double";
    h.getVirtualMachine.mockResolvedValueOnce({
      state: "running",
      ipv4: [{ address: "203.0.113.9" }]
    });
    await expect(deps.probe(7)).resolves.toEqual({ reachable: true, ipv4: "203.0.113.9" });
    h.mode = "connect";
    h.getVirtualMachine.mockResolvedValueOnce({
      state: "running",
      ipv4: [{ address: "203.0.113.9" }]
    });
    await expect(deps.probe(7)).resolves.toEqual({ reachable: true, ipv4: "203.0.113.9" });
  });
});

describe("liveSwapDeps", () => {
  const env = { ...process.env };

  beforeEach(() => {
    process.env = { ...env };
    h.constructed.length = 0;
    h.getVirtualMachine.mockReset();
    vi.mocked(getBusiness).mockReset();
    vi.mocked(getVpsInventoryByVmId).mockReset();
    vi.mocked(getActiveVpsSshKey).mockReset();
    vi.mocked(getDataBackup).mockReset();
    vi.mocked(backupBusinessData).mockReset();
    vi.mocked(getSubscription).mockReset();
    vi.mocked(updateSubscription).mockReset();
    vi.mocked(cloudflareTunnelProvisionerFromEnv).mockReset();
    vi.mocked(redeployDeployClientTarget).mockReset();
    vi.mocked(getTelnyxVoiceRouteForBusiness).mockReset();
    vi.mocked(getBusinessTelnyxSettings).mockReset();
    vi.mocked(upsertTelnyxVoiceRoute).mockReset();
    vi.mocked(upsertBusinessTelnyxSettings).mockReset();
  });

  it("maps rows and reports a box down when Hostinger is not configured", async () => {
    delete process.env.HOSTINGER_API_TOKEN;
    const logs: string[] = [];
    const deps = liveSwapDeps((line) => logs.push(line));
    expect(deps.now()).toBeInstanceOf(Date);
    vi.mocked(getBusiness).mockResolvedValueOnce(null);
    expect(await deps.loadBusiness(BIZ)).toBeNull();
    vi.mocked(getBusiness).mockResolvedValueOnce({
      id: BIZ,
      name: "KYP Ads",
      status: "online",
      tier: "standard",
      vps_provider: "hostinger",
      data_residency_mode: "supabase",
      hostinger_vps_id: "2019601"
    } as never);
    expect(await deps.loadBusiness(BIZ)).toMatchObject({
      vpsProvider: "hostinger",
      residencyMode: "supabase"
    });
    vi.mocked(getBusiness).mockResolvedValueOnce({
      id: BIZ,
      name: "KYP Ads",
      status: "online",
      tier: "standard",
      hostinger_vps_id: "2019601"
    } as never);
    expect(await deps.loadBusiness(BIZ)).toMatchObject({
      id: BIZ,
      vpsProvider: null,
      residencyMode: null,
      hostingerVpsId: "2019601"
    });
    vi.mocked(getVpsInventoryByVmId).mockResolvedValueOnce(null);
    expect(await deps.loadInventory(1)).toBeNull();
    vi.mocked(getVpsInventoryByVmId).mockResolvedValueOnce({
      vm_id: 2017320,
      plan: "kvm2",
      state: "assigned",
      assigned_business_id: BIZ,
      hostinger_billing_subscription_id: "bill"
    } as never);
    expect(await deps.loadInventory(2017320)).toEqual({
      vmId: 2017320,
      plan: "kvm2",
      state: "assigned",
      assignedBusinessId: BIZ,
      billingSubscriptionId: "bill"
    });
    vi.mocked(getActiveVpsSshKey).mockResolvedValueOnce(null);
    expect(await deps.loadKey("1")).toBeNull();
    vi.mocked(getActiveVpsSshKey).mockResolvedValueOnce({ id: "k", business_id: BIZ } as never);
    expect(await deps.loadKey("2017320")).toEqual({ id: "k", businessId: BIZ });
    expect(await deps.probe(2017320)).toEqual({ reachable: false, ipv4: null });
    expect(h.getVirtualMachine).not.toHaveBeenCalled();
    vi.mocked(getDataBackup).mockResolvedValueOnce(null);
    expect(await deps.latestBackup(BIZ)).toBeNull();
    vi.mocked(getDataBackup).mockResolvedValueOnce({
      storage_path: "kyp/latest.tar.gz",
      sha256: "abc",
      size_bytes: 8,
      updated_at: "2026-07-28T00:00:00.000Z",
      created_at: "2026-01-01T00:00:00.000Z"
    } as never);
    expect(await deps.latestBackup(BIZ)).toEqual({
      storagePath: "kyp/latest.tar.gz",
      sha256: "abc",
      sizeBytes: 8,
      createdAt: "2026-07-28T00:00:00.000Z"
    });
    vi.mocked(backupBusinessData).mockResolvedValueOnce({
      storageBucket: "business-backups",
      storagePath: "fresh.tar.gz",
      sha256: "def",
      sizeBytes: 3
    });
    expect(await deps.backupFresh({ businessId: BIZ, vpsHost: "203.0.113.8" })).toEqual({
      storagePath: "fresh.tar.gz",
      sha256: "def",
      sizeBytes: 3
    });
    await deps.setVpsPointer(BIZ, "2017320", "kvm2");
    expect(setBusinessVpsPointer).toHaveBeenCalledWith({ businessId: BIZ, vmId: "2017320", plan: "kvm2" });
    await deps.reassignInventory({ vmId: 1, fromBusinessId: "a", toBusinessId: BIZ, notes: "n" });
    expect(reassignInventoryForSwap).toHaveBeenCalled();
    await deps.reassignKey("k", BIZ);
    expect(reassignVpsSshKeyBusiness).toHaveBeenCalledWith("k", BIZ);
    vi.mocked(getSubscription).mockResolvedValueOnce(null);
    await deps.setBillingLink(BIZ, "bill-2");
    expect(logs.at(-1)).toMatch(/no subscription row/);
    expect(updateSubscription).not.toHaveBeenCalled();
    vi.mocked(getSubscription).mockResolvedValueOnce({
      id: "sub",
      hostinger_billing_subscription_id: "bill-2"
    } as never);
    await deps.setBillingLink(BIZ, "bill-2");
    expect(updateSubscription).not.toHaveBeenCalled();
    vi.mocked(getSubscription).mockResolvedValueOnce({
      id: "sub",
      hostinger_billing_subscription_id: "old"
    } as never);
    await deps.setBillingLink(BIZ, "bill-2");
    expect(updateSubscription).toHaveBeenCalledWith("sub", { hostinger_billing_subscription_id: "bill-2" });
    await deps.restore({ businessId: BIZ, vpsHost: "203.0.113.8" });
    expect(restoreBusinessData).toHaveBeenCalledWith({ businessId: BIZ, vpsHost: "203.0.113.8" });
  });

  it("probes through Hostinger and opens the incoming tenant tunnel", async () => {
    process.env.HOSTINGER_API_TOKEN = "   ";
    const blank = liveSwapDeps(() => undefined);
    expect(await blank.probe(2017320)).toEqual({ reachable: false, ipv4: null });
    expect(h.getVirtualMachine).not.toHaveBeenCalled();

    process.env.HOSTINGER_API_TOKEN = "  hostinger-token  ";
    delete process.env.HOSTINGER_API_BASE_URL;
    h.getVirtualMachine.mockResolvedValueOnce({ state: "running", ipv4: [{ address: "203.0.113.20" }] });
    h.mode = "connect";
    const deps = liveSwapDeps(() => undefined);
    expect(await deps.probe(2017320)).toEqual({ reachable: true, ipv4: "203.0.113.20" });
    expect(h.constructed.at(-1)).toEqual({ baseUrl: "https://default.example", token: "hostinger-token" });
    expect(h.last.port).toBe(22);

    process.env.HOSTINGER_API_BASE_URL = "   ";
    h.getVirtualMachine.mockRejectedValueOnce(new Error("api"));
    expect(await deps.probe(1)).toEqual({ reachable: false, ipv4: null });
    expect(h.constructed.at(-1)?.baseUrl).toBe("https://default.example");

    process.env.HOSTINGER_API_BASE_URL = " https://hostinger.example ";
    h.getVirtualMachine.mockResolvedValueOnce({ state: "stopped" });
    expect(await deps.probe(1)).toEqual({ reachable: false, ipv4: null });
    expect(h.constructed.at(-1)?.baseUrl).toBe("https://hostinger.example");

    vi.mocked(cloudflareTunnelProvisionerFromEnv).mockReturnValueOnce(null);
    await expect(deps.openTunnel(BIZ, "standard")).rejects.toThrow(/not configured/);

    const provisioner = vi.fn(async () => ({ token: "", voiceHostname: "voice.example" }));
    vi.mocked(cloudflareTunnelProvisionerFromEnv).mockReturnValueOnce(provisioner as never);
    await expect(deps.openTunnel(BIZ, "starter")).rejects.toThrow(/token and voice hostname/);

    const missingHost = vi.fn(async () => ({ token: "tok", voiceHostname: "" }));
    vi.mocked(cloudflareTunnelProvisionerFromEnv).mockReturnValueOnce(missingHost as never);
    vi.mocked(getBusiness).mockResolvedValueOnce(null);
    await expect(deps.openTunnel(BIZ, "enterprise")).rejects.toThrow(/token and voice hostname/);

    const ok = vi.fn(async (input: { renderEnabled?: boolean; dataEnabled?: boolean }) => ({
      token: "tenant-token",
      voiceHostname: "voice.example",
      renderEnabled: input.renderEnabled,
      dataEnabled: input.dataEnabled
    }));
    vi.mocked(cloudflareTunnelProvisionerFromEnv).mockReturnValue(ok as never);
    vi.mocked(getBusiness).mockResolvedValueOnce({
      tier: "enterprise",
      data_residency_mode: "vps"
    } as never);
    expect(await deps.openTunnel(BIZ, "enterprise")).toEqual({
      token: "tenant-token",
      voiceHostname: "voice.example"
    });
    expect(ok).toHaveBeenLastCalledWith({
      businessId: BIZ,
      renderEnabled: true,
      dataEnabled: true
    });
    vi.mocked(getBusiness).mockResolvedValueOnce({
      tier: "enterprise",
      data_residency_mode: "supabase"
    } as never);
    await deps.openTunnel(BIZ, "standard");
    expect(ok).toHaveBeenLastCalledWith({
      businessId: BIZ,
      renderEnabled: true,
      dataEnabled: false
    });
    vi.mocked(getBusiness).mockResolvedValueOnce({ tier: "starter" } as never);
    await deps.openTunnel(BIZ, "starter");
    expect(ok).toHaveBeenLastCalledWith({
      businessId: BIZ,
      renderEnabled: false,
      dataEnabled: false
    });
  });

  it("redeploys with the incoming tunnel token and reconnects Telnyx", async () => {
    delete process.env.HOSTINGER_API_TOKEN;
    const deps = liveSwapDeps(() => undefined);
    await expect(
      deps.redeploy({ businessId: BIZ, vpsId: "2017320", tunnelToken: "tenant-token" })
    ).rejects.toThrow(/HOSTINGER_API_TOKEN/);

    process.env.HOSTINGER_API_TOKEN = "tok";
    vi.mocked(getBusiness).mockResolvedValueOnce(null);
    vi.mocked(redeployDeployClientTarget).mockResolvedValueOnce({ ok: true } as never);
    expect(await deps.redeploy({ businessId: BIZ, vpsId: "2017320", tunnelToken: "tenant-token" })).toEqual({
      ok: true,
      detail: "ok"
    });
    expect(packDeployClientTree).toHaveBeenCalled();
    expect(redeployDeployClientTarget).toHaveBeenLastCalledWith(
      expect.objectContaining({ tier: "standard", vpsSize: null, dataResidencyMode: null }),
      "bundle",
      "tok",
      expect.objectContaining({ commit: "abc" }),
      { tunnelToken: "tenant-token" }
    );

    vi.mocked(getBusiness).mockResolvedValueOnce({
      tier: "enterprise",
      vps_size: "kvm8",
      data_residency_mode: "supabase"
    } as never);
    vi.mocked(redeployDeployClientTarget).mockResolvedValueOnce({ ok: true, detail: "ok abc" } as never);
    expect(
      (await deps.redeploy({ businessId: BIZ, vpsId: "9", tunnelToken: "tenant-token" })).detail
    ).toBe("ok abc");
    vi.mocked(getBusiness).mockResolvedValueOnce({ tier: "standard", vps_size: undefined } as never);
    vi.mocked(redeployDeployClientTarget).mockResolvedValueOnce({ ok: false } as never);
    expect(await deps.redeploy({ businessId: BIZ, vpsId: "9", tunnelToken: "tenant-token" })).toEqual({
      ok: false,
      detail: "failed"
    });
    vi.mocked(redeployDeployClientTarget).mockResolvedValueOnce({ ok: false, detail: "disk full" } as never);
    vi.mocked(getBusiness).mockResolvedValueOnce({
      tier: "standard",
      vps_size: "kvm2",
      data_residency_mode: "supabase"
    } as never);
    expect(
      (await deps.redeploy({ businessId: BIZ, vpsId: "9", tunnelToken: "tenant-token" })).detail
    ).toBe("disk full");

    vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
    await deps.reconnectTelnyx({ businessId: BIZ, voiceHostname: "voice.example" });
    expect(upsertTelnyxVoiceRoute).not.toHaveBeenCalled();
    expect(upsertBusinessTelnyxSettings).toHaveBeenCalledWith({
      businessId: BIZ,
      bridgeMediaWssOrigin: "wss://voice.example"
    });

    vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce({
      to_e164: "+14805550100",
      media_path: ""
    } as never);
    vi.mocked(getBusinessTelnyxSettings).mockResolvedValueOnce(null);
    await deps.reconnectTelnyx({ businessId: BIZ, voiceHostname: "voice.example" });
    expect(upsertTelnyxVoiceRoute).toHaveBeenLastCalledWith(
      expect.objectContaining({ mediaPath: "/voice/stream", mediaWssOrigin: "wss://voice.example" })
    );

    vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce({
      to_e164: "+14805550100",
      media_path: "/voice/stream"
    } as never);
    vi.mocked(getBusinessTelnyxSettings).mockResolvedValueOnce({ telnyx_connection_id: "   " } as never);
    await deps.reconnectTelnyx({ businessId: BIZ, voiceHostname: "voice.example" });

    delete process.env.TELNYX_API_KEY;
    vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce({
      to_e164: "+14805550100",
      media_path: "/voice/stream"
    } as never);
    vi.mocked(getBusinessTelnyxSettings).mockResolvedValueOnce({ telnyx_connection_id: "conn-1" } as never);
    await expect(deps.reconnectTelnyx({ businessId: BIZ, voiceHostname: "voice.example" })).rejects.toThrow(
      /TELNYX_API_KEY/
    );

    process.env.TELNYX_API_KEY = "  telnyx-key  ";
    const update = vi.spyOn(TelnyxNumbersClient.prototype, "updatePhoneNumber");
    vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce({
      to_e164: "+14805550100",
      media_path: "/custom"
    } as never);
    vi.mocked(getBusinessTelnyxSettings).mockResolvedValueOnce({ telnyx_connection_id: " conn-1 " } as never);
    await deps.reconnectTelnyx({ businessId: BIZ, voiceHostname: "voice.example" });
    expect(update).toHaveBeenCalledWith({
      phoneNumberIdOrE164: "+14805550100",
      connectionId: "conn-1"
    });
    expect(upsertTelnyxVoiceRoute).toHaveBeenLastCalledWith(
      expect.objectContaining({ mediaPath: "/custom" })
    );
  });
});

  it("claims, renews, and releases the migration lease for the actor", async () => {
    const deps = liveSwapDeps(() => undefined);
    await deps.claimLock(BIZ);
    await deps.renewLock(BIZ);
    await deps.releaseLock(BIZ);
    expect(tryClaimVpsMigration).toHaveBeenCalledWith(BIZ, "swap:unknown", "swap");
    expect(renewVpsMigrationLock).toHaveBeenCalledWith(BIZ, "swap:unknown");
    expect(releaseVpsMigrationLock).toHaveBeenCalledWith(BIZ);
    vi.mocked(tryClaimVpsMigration).mockClear();
    const named = liveSwapDeps(() => undefined, " 33333333-3333-4333-8333-333333333333 ");
    await named.claimLock(BIZ);
    expect(tryClaimVpsMigration).toHaveBeenCalledWith(
      BIZ,
      "swap:33333333-3333-4333-8333-333333333333",
      "swap"
    );
    const blank = liveSwapDeps(() => undefined, "  ");
    await blank.renewLock(BIZ);
    expect(renewVpsMigrationLock).toHaveBeenLastCalledWith(BIZ, "swap:unknown");
    const missing = liveSwapDeps(() => undefined, null);
    await missing.renewLock(BIZ);
    expect(renewVpsMigrationLock).toHaveBeenLastCalledWith(BIZ, "swap:unknown");
  });

describe("resumePendingSwapsLive", () => {
  const env = { ...process.env };

  beforeEach(() => {
    process.env = { ...env };
    vi.mocked(listOpenSwapJobs).mockReset();
    vi.mocked(kickAdminOpsWorker).mockReset();
    h.getVirtualMachine.mockReset();
  });

  it("skips a queued job and waits when Hostinger is not configured", async () => {
    delete process.env.HOSTINGER_API_TOKEN;
    vi.mocked(listOpenSwapJobs).mockResolvedValueOnce([
      {
        id: "queued",
        status: "queued",
        params: {
          swap: {
            backedUp: true,
            assigned: true,
            sides: [
              {
                businessId: BIZ,
                businessName: "KYP",
                tier: "standard",
                fromVm: 1,
                toVm: 2019601,
                toPlan: "kvm2",
                toBillingSubscriptionId: null,
                backup: {
                  source: "stored",
                  storagePath: "p",
                  sha256: "s",
                  sizeBytes: 1,
                  createdAt: null
                },
                deploy: "not_started"
              },
              {
                businessId: BIZ,
                businessName: "KYP",
                tier: "standard",
                fromVm: 1,
                toVm: 2,
                toPlan: "kvm2",
                toBillingSubscriptionId: null,
                backup: {
                  source: "stored",
                  storagePath: "p",
                  sha256: "s",
                  sizeBytes: 1,
                  createdAt: null
                },
                deploy: "done"
              }
            ]
          }
        }
      } as never,
      {
        id: "pending",
        status: "pending",
        params: {
          swap: {
            backedUp: true,
            assigned: true,
            sides: [
              {
                businessId: BIZ,
                businessName: "KYP",
                tier: "standard",
                fromVm: 1,
                toVm: 2019601,
                toPlan: "kvm2",
                toBillingSubscriptionId: null,
                backup: {
                  source: "stored",
                  storagePath: "p",
                  sha256: "s",
                  sizeBytes: 1,
                  createdAt: null
                },
                deploy: "not_started"
              },
              {
                businessId: BIZ,
                businessName: "KYP",
                tier: "standard",
                fromVm: 1,
                toVm: 2,
                toPlan: "kvm2",
                toBillingSubscriptionId: null,
                backup: {
                  source: "stored",
                  storagePath: "p",
                  sha256: "s",
                  sizeBytes: 1,
                  createdAt: null
                },
                deploy: "done"
              }
            ]
          }
        }
      } as never
    ]);
    const waiting = await resumePendingSwapsLive();
    expect(waiting.waiting).toEqual(["pending"]);
    expect(kickAdminOpsWorker).not.toHaveBeenCalled();
  });

  it("kicks a pending swap when the deferred VM answers", async () => {
    process.env.HOSTINGER_API_TOKEN = "tok";
    h.mode = "connect";
    const waitingSide = {
      businessId: BIZ,
      businessName: "KYP",
      tier: "standard",
      fromVm: 1,
      toVm: 2019601,
      toPlan: "kvm2",
      toBillingSubscriptionId: null,
      backup: { source: "stored", storagePath: "p", sha256: "s", sizeBytes: 1, createdAt: null },
      deploy: "not_started" as const
    };
    const doneSide = { ...waitingSide, toVm: 2, deploy: "done" as const };
    h.getVirtualMachine.mockResolvedValueOnce({ state: "stopped" });
    vi.mocked(listOpenSwapJobs).mockResolvedValueOnce([
      {
        id: "pending",
        status: "pending",
        params: { swap: { backedUp: true, assigned: true, sides: [waitingSide, doneSide] } }
      } as never
    ]);
    const held = await resumePendingSwapsLive();
    expect(held.waiting).toEqual(["pending"]);

    h.getVirtualMachine.mockResolvedValue({ state: "running", ipv4: [{ address: "203.0.113.20" }] });
    vi.mocked(listOpenSwapJobs).mockResolvedValueOnce([
      {
        id: "pending",
        status: "pending",
        params: { swap: { backedUp: true, assigned: true, sides: [waitingSide, doneSide] } }
      } as never
    ]);
    vi.mocked(kickAdminOpsWorker).mockResolvedValueOnce({ ok: true });
    const kicked = await resumePendingSwapsLive();
    expect(kicked.kicked).toEqual(["pending"]);

    vi.mocked(listOpenSwapJobs).mockResolvedValueOnce([
      { id: "pending", status: "pending", params: {} } as never
    ]);
    vi.mocked(kickAdminOpsWorker).mockResolvedValueOnce({ ok: false, skipped: "worker returned 500" });
    const failed = await resumePendingSwapsLive();
    expect(failed.errors.join("\n")).toMatch(/worker returned 500/);
    expect(failed.kicked).toEqual([]);

    vi.mocked(listOpenSwapJobs).mockRejectedValueOnce(new Error("list down"));
    await expect(resumePendingSwapsLive()).rejects.toThrow(/list down/);
  });

  it("renews a pending swap lease and claims it again when the lease is gone", async () => {
    vi.mocked(renewVpsMigrationLock).mockReset();
    vi.mocked(tryClaimVpsMigration).mockReset();
    vi.mocked(releaseVpsMigrationLock).mockReset();
    vi.mocked(kickAdminOpsWorker).mockResolvedValue({ ok: true });
    const OTHER = "6cc2d7ba-a007-49d4-93a4-586967e147f1";
    const pending = {
      id: "pending",
      status: "pending",
      business_id: BIZ,
      actor_email: "ops@example.com",
      params: {
        otherBusinessId: OTHER,
        swap: {
          backedUp: true,
          assigned: true,
          sides: [
            {
              businessId: BIZ,
              businessName: "KYP",
              tier: "standard",
              fromVm: 1,
              toVm: 2,
              toPlan: "kvm2",
              toBillingSubscriptionId: null,
              backup: { source: "stored", storagePath: "p", sha256: "s", sizeBytes: 1, createdAt: null },
              deploy: "not_started"
            },
            {
              businessId: OTHER,
              businessName: "Scar",
              tier: "standard",
              fromVm: 2,
              toVm: 1,
              toPlan: "kvm4",
              toBillingSubscriptionId: null,
              backup: { source: "stored", storagePath: "p", sha256: "s", sizeBytes: 1, createdAt: null },
              deploy: "done"
            }
          ]
        }
      }
    } as never;
    vi.mocked(renewVpsMigrationLock).mockResolvedValue(true);
    vi.mocked(listOpenSwapJobs).mockResolvedValueOnce([pending]);
    const renewed = await resumePendingSwapsLive();
    expect(renewed.errors).toEqual([]);
    expect(renewVpsMigrationLock).toHaveBeenCalledWith(BIZ, "swap:pending");
    expect(renewVpsMigrationLock).toHaveBeenCalledWith(OTHER, "swap:pending");
    expect(tryClaimVpsMigration).not.toHaveBeenCalled();

    vi.mocked(renewVpsMigrationLock).mockResolvedValue(false);
    vi.mocked(tryClaimVpsMigration).mockResolvedValue(true);
    vi.mocked(listOpenSwapJobs).mockResolvedValueOnce([pending]);
    await resumePendingSwapsLive();
    expect(tryClaimVpsMigration).toHaveBeenCalledWith(BIZ, "swap:pending", "swap");
    expect(tryClaimVpsMigration).toHaveBeenCalledWith(OTHER, "swap:pending", "swap");

    vi.mocked(tryClaimVpsMigration).mockResolvedValue(false);
    vi.mocked(listOpenSwapJobs).mockResolvedValueOnce([
      {
        id: "pending",
        status: "pending",
        business_id: BIZ,
        actor_email: "ops@example.com",
        params: {
          otherBusinessId: OTHER,
          swap: {
            backedUp: true,
            assigned: true,
            sides: [
              {
                businessId: BIZ,
                businessName: "KYP",
                tier: "standard",
                fromVm: 1,
                toVm: 2,
                toPlan: "kvm2",
                toBillingSubscriptionId: null,
                backup: { source: "stored", storagePath: "p", sha256: "s", sizeBytes: 1, createdAt: null },
                deploy: "not_started"
              },
              {
                businessId: OTHER,
                businessName: "Scar",
                tier: "standard",
                fromVm: 2,
                toVm: 1,
                toPlan: "kvm4",
                toBillingSubscriptionId: null,
                backup: { source: "stored", storagePath: "p", sha256: "s", sizeBytes: 1, createdAt: null },
                deploy: "done"
              }
            ]
          }
        }
      } as never
    ]);
    const waiting = await resumePendingSwapsLive();
    expect(waiting.errors).toEqual(["pending migration lock: wait"]);

    vi.mocked(tryClaimVpsMigration).mockImplementation(async (id: string) => {
      if (id === OTHER) throw new Error("lock db");
      return true;
    });
    vi.mocked(listOpenSwapJobs).mockResolvedValueOnce([
      {
        id: "pending",
        status: "pending",
        business_id: BIZ,
        actor_email: "ops@example.com",
        params: { otherBusinessId: OTHER }
      } as never
    ]);
    await expect(resumePendingSwapsLive()).rejects.toThrow(/lock db/);
    expect(releaseVpsMigrationLock).toHaveBeenCalledWith(BIZ);
  });
});
