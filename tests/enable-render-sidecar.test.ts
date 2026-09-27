import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getGatewayMock, fromEnvMock, provisionerFn, getKeyMock, getVmMock, sshMock } =
  vi.hoisted(() => ({
    getGatewayMock: vi.fn(),
    fromEnvMock: vi.fn(),
    provisionerFn: vi.fn(),
    getKeyMock: vi.fn(),
    getVmMock: vi.fn(),
    sshMock: vi.fn()
  }));

vi.mock("@/lib/db/vps-gateway-tokens", () => ({
  getActiveGatewayTokenForBusiness: getGatewayMock
}));

vi.mock("@/lib/cloudflare/tunnel", () => ({
  cloudflareTunnelProvisionerFromEnv: fromEnvMock
}));

vi.mock("@/lib/db/vps-ssh-keys", () => ({
  getActiveVpsSshKeyForBusiness: getKeyMock
}));

vi.mock("@/lib/hostinger/client", () => ({
  DEFAULT_HOSTINGER_BASE_URL: "https://hostinger.test",
  HostingerClient: class {
    getVirtualMachine(id: number) {
      return getVmMock(id);
    }
  }
}));

vi.mock("@/lib/hostinger/ssh-pinned", () => ({
  sshExecPinned: sshMock
}));

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

import { logger } from "@/lib/logger";
import { enableRenderSidecarForUpgrade } from "@/lib/vps/enable-render-sidecar";

const TOKEN = "render-token-value";
const GATEWAY = "gateway-token-value";

function keyRow(username = "") {
  return {
    id: "key-1",
    private_key_pem: "PEM",
    ssh_username: username
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.AIFLOW_RENDER_TOKEN = TOKEN;
  process.env.NEXT_PUBLIC_APP_URL = "https://app.example.com";
  delete process.env.APP_BASE_URL;
  delete process.env.HOSTINGER_API_BASE_URL;
  getGatewayMock.mockResolvedValue(GATEWAY);
  fromEnvMock.mockReturnValue(provisionerFn);
  provisionerFn.mockResolvedValue({ tunnelId: "tun-1" });
  getKeyMock.mockResolvedValue(keyRow());
  getVmMock.mockResolvedValue({ ipv4: [{ address: "10.1.1.1" }] });
  sshMock.mockResolvedValue({ exitCode: 0, signal: null, stdout: "", stderr: "" });
});

afterEach(() => {
  delete process.env.AIFLOW_RENDER_TOKEN;
  delete process.env.NEXT_PUBLIC_APP_URL;
  delete process.env.APP_BASE_URL;
});

describe("enableRenderSidecarForUpgrade", () => {
  it("refuses a kvm1 before any network call", async () => {
    const result = await enableRenderSidecarForUpgrade({
      businessId: "biz-1",
      vmId: 1001,
      servingSize: "kvm1"
    });
    expect(result).toEqual({ ok: false, reason: "kvm1" });
    expect(getGatewayMock).not.toHaveBeenCalled();
    expect(sshMock).not.toHaveBeenCalled();
  });

  it("stops when the render token is missing", async () => {
    delete process.env.AIFLOW_RENDER_TOKEN;
    const result = await enableRenderSidecarForUpgrade({
      businessId: "biz-1",
      vmId: 1001,
      servingSize: "kvm2"
    });
    expect(result).toEqual({ ok: false, reason: "no_render_token" });
    expect(fromEnvMock).not.toHaveBeenCalled();
  });

  it("stops when there is no gateway token", async () => {
    getGatewayMock.mockResolvedValueOnce(null);
    const missing = await enableRenderSidecarForUpgrade({
      businessId: "biz-1",
      vmId: 1001,
      servingSize: "kvm2"
    });
    expect(missing).toEqual({ ok: false, reason: "no_gateway_token" });

    getGatewayMock.mockRejectedValueOnce("db down");
    const thrown = await enableRenderSidecarForUpgrade({
      businessId: "biz-1",
      vmId: 1001,
      servingSize: "kvm2"
    });
    expect(thrown).toEqual({ ok: false, reason: "no_gateway_token" });
    expect(sshMock).not.toHaveBeenCalled();
  });

  it("does not SSH when the tunnel provisioner is missing or throws", async () => {
    fromEnvMock.mockReturnValueOnce(null);
    const missing = await enableRenderSidecarForUpgrade({
      businessId: "biz-1",
      vmId: 1001,
      servingSize: "kvm2"
    });
    expect(missing).toEqual({ ok: false, reason: "no_tunnel_provisioner" });

    provisionerFn.mockRejectedValueOnce("cf down");
    const thrown = await enableRenderSidecarForUpgrade({
      businessId: "biz-1",
      vmId: 1001,
      servingSize: "kvm2"
    });
    expect(thrown).toEqual({ ok: false, reason: "tunnel_failed" });
    expect(sshMock).not.toHaveBeenCalled();
  });

  it("stops when the ssh key is missing", async () => {
    getKeyMock.mockResolvedValueOnce(null);
    const missing = await enableRenderSidecarForUpgrade({
      businessId: "biz-1",
      vmId: 1001,
      servingSize: "kvm2"
    });
    expect(missing).toEqual({ ok: false, reason: "no_ssh_key" });

    getKeyMock.mockRejectedValueOnce("key down");
    const thrown = await enableRenderSidecarForUpgrade({
      businessId: "biz-1",
      vmId: 1001,
      servingSize: "kvm2"
    });
    expect(thrown).toEqual({ ok: false, reason: "no_ssh_key" });
    expect(sshMock).not.toHaveBeenCalled();
  });

  it("stops when the VM has no address", async () => {
    getVmMock.mockResolvedValueOnce({});
    const empty = await enableRenderSidecarForUpgrade({
      businessId: "biz-1",
      vmId: 1001,
      servingSize: "kvm2"
    });
    expect(empty).toEqual({ ok: false, reason: "no_ip" });

    process.env.HOSTINGER_API_BASE_URL = "https://hostinger.example";
    getVmMock.mockRejectedValueOnce("hostinger down");
    const thrown = await enableRenderSidecarForUpgrade({
      businessId: "biz-1",
      vmId: 1001,
      servingSize: "kvm2"
    });
    expect(thrown).toEqual({ ok: false, reason: "no_ip" });
    expect(sshMock).not.toHaveBeenCalled();
  });

  it("stringifies Error failures the same way as non-Error failures", async () => {
    getGatewayMock.mockRejectedValueOnce(new Error("db down"));
    expect(
      await enableRenderSidecarForUpgrade({ businessId: "biz-1", vmId: 1001, servingSize: "kvm2" })
    ).toEqual({ ok: false, reason: "no_gateway_token" });

    provisionerFn.mockRejectedValueOnce(new Error("cf down"));
    expect(
      await enableRenderSidecarForUpgrade({ businessId: "biz-1", vmId: 1001, servingSize: "kvm2" })
    ).toEqual({ ok: false, reason: "tunnel_failed" });

    getKeyMock.mockRejectedValueOnce(new Error("key down"));
    expect(
      await enableRenderSidecarForUpgrade({ businessId: "biz-1", vmId: 1001, servingSize: "kvm2" })
    ).toEqual({ ok: false, reason: "no_ssh_key" });

    getVmMock.mockRejectedValueOnce(new Error("hostinger down"));
    expect(
      await enableRenderSidecarForUpgrade({ businessId: "biz-1", vmId: 1001, servingSize: "kvm2" })
    ).toEqual({ ok: false, reason: "no_ip" });

    sshMock.mockRejectedValueOnce(new Error("handshake"));
    expect(
      await enableRenderSidecarForUpgrade({ businessId: "biz-1", vmId: 1001, servingSize: "kvm2" })
    ).toEqual({ ok: false, reason: "ssh_failed" });
  });

  it("reports an ssh failure without logging the script", async () => {
    sshMock.mockRejectedValueOnce("handshake");
    const result = await enableRenderSidecarForUpgrade({
      businessId: "biz-1",
      vmId: 1001,
      servingSize: "kvm2"
    });
    expect(result).toEqual({ ok: false, reason: "ssh_failed" });
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(TOKEN);
  });

  it("reports a non-zero remote exit", async () => {
    delete process.env.NEXT_PUBLIC_APP_URL;
    process.env.APP_BASE_URL = "https://fallback.example.com";
    sshMock.mockResolvedValueOnce({ exitCode: 2, signal: null, stdout: "", stderr: "boom" });
    const result = await enableRenderSidecarForUpgrade({
      businessId: "biz-1",
      vmId: 1001,
      servingSize: "kvm2"
    });
    expect(result).toEqual({ ok: false, reason: "remote_failed" });
    expect(sshMock.mock.calls[0][1].stdin).toContain("https://fallback.example.com");
  });

  it("single-quotes a token that contains a quote and does not git fetch", async () => {
    process.env.AIFLOW_RENDER_TOKEN = "tok'en";
    const result = await enableRenderSidecarForUpgrade({
      businessId: "biz-1",
      vmId: 1001,
      servingSize: "kvm2"
    });
    expect(result).toEqual({ ok: true });
    const stdin = sshMock.mock.calls[0][1].stdin as string;
    expect(stdin).not.toMatch(/git fetch/);
    expect(stdin).toContain("/opt/*-repo");
    expect(stdin).toContain("docker compose up -d --build --force-recreate");
    expect(stdin).toContain("'tok'\\''en'");
    expect(stdin).not.toContain("git -C");
  });

  it("installs from the on-box repo when the tunnel and ssh succeed", async () => {
    delete process.env.NEXT_PUBLIC_APP_URL;
    delete process.env.APP_BASE_URL;
    const result = await enableRenderSidecarForUpgrade({
      businessId: "biz-1",
      vmId: 1001,
      servingSize: "kvm2"
    });
    expect(result).toEqual({ ok: true });
    expect(provisionerFn).toHaveBeenCalledWith({
      businessId: "biz-1",
      renderEnabled: true
    });
    expect(sshMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: "key-1" }),
      expect.objectContaining({
        host: "10.1.1.1",
        username: "root",
        command: "bash -s"
      })
    );
    const stdin = sshMock.mock.calls[0][1].stdin as string;
    expect(stdin).toContain("/opt/*-repo");
    expect(stdin).not.toMatch(/git fetch/);
    expect(stdin).toContain(`'${TOKEN}'`);
    expect(stdin).toContain(`'${GATEWAY}'`);
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(TOKEN);
  });

  it("keeps a provided ssh username", async () => {
    getKeyMock.mockResolvedValueOnce(keyRow("ubuntu"));
    const result = await enableRenderSidecarForUpgrade({
      businessId: "biz-1",
      vmId: 1001,
      servingSize: "kvm4"
    });
    expect(result).toEqual({ ok: true });
    expect(sshMock.mock.calls[0][1].username).toBe("ubuntu");
    expect(sshMock.mock.calls[0][1].stdin).toContain("https://app.example.com");
  });
});
