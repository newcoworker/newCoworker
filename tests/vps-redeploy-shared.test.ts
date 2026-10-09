import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse } from "next/server";

vi.mock("@/lib/auth", () => ({ requireAdmin: vi.fn() }));
vi.mock("@/lib/db/businesses", () => ({ getBusiness: vi.fn() }));
vi.mock("@/lib/db/vps-ssh-keys", () => ({
  getActiveVpsSshKeyForBusiness: vi.fn()
}));
vi.mock("@/lib/hostinger/client", () => ({ HostingerClient: vi.fn() }));
vi.mock("@/lib/vps/vps-service-redeploy", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/vps/vps-service-redeploy")>();
  return {
    ...actual,
    redeployVpsService: vi.fn(),
    deploymentCommitSha: vi.fn(() => "abc1234"),
    VPS_SERVICES: {} as typeof actual.VPS_SERVICES
  };
});
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

import { handleServiceRedeploy, serviceSpec } from "@/lib/vps/redeploy-shared";
import { requireAdmin } from "@/lib/auth";
import { getBusiness } from "@/lib/db/businesses";
import { getActiveVpsSshKeyForBusiness } from "@/lib/db/vps-ssh-keys";
import { HostingerClient } from "@/lib/hostinger/client";
import { logger } from "@/lib/logger";
import {
  redeployVpsService,
  deploymentCommitSha,
  ServiceSourcePackError,
  VPS_SERVICES,
  type VpsServiceSpec
} from "@/lib/vps/vps-service-redeploy";

const SPEC = {
  key: "voice-bridge",
  sourceDir: "vps/voice-bridge",
  destDir: "/opt/voice-bridge",
  container: "voice-bridge",
  healthPort: 8090,
  codeMarker: { file: "package.json", text: "voice-bridge" }
} as never;

const BIZ_ID = "11111111-1111-4111-8111-111111111111";

function makeRequest(body: unknown = {}) {
  return new Request("http://localhost/api", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
}
function ctx(businessId = BIZ_ID) {
  return { params: Promise.resolve({ businessId }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.HOSTINGER_API_BASE_URL;
  delete process.env.HOSTINGER_API_TOKEN;
  vi.mocked(requireAdmin).mockResolvedValue({
    userId: "admin-1",
    email: "a@b.c",
    isAdmin: true
  } as never);
  vi.mocked(getBusiness).mockResolvedValue({
    id: BIZ_ID,
    name: "Corp",
    hostinger_vps_id: "42"
  } as never);
  vi.mocked(getActiveVpsSshKeyForBusiness).mockResolvedValue({
    business_id: BIZ_ID,
    hostinger_vps_id: "42",
    private_key_pem: "key",
    ssh_username: "root"
  } as never);
  vi.mocked(HostingerClient).mockImplementation(function (this: unknown) {
    return {
      getVirtualMachine: () =>
        Promise.resolve({ ipv4: [{ address: "203.0.113.10" }] })
    };
  } as never);
  vi.mocked(redeployVpsService).mockResolvedValue({
    ok: true,
    commit: "abc1234",
    archiveSha256: "deadbeef"
  });
});

describe("handleServiceRedeploy", () => {
  it("succeeds on the happy path", async () => {
    const res = (await handleServiceRedeploy(
      makeRequest({}),
      ctx(),
      SPEC,
      {}
    )) as NextResponse;
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.service).toBe("voice-bridge");
    expect(json.data.commit).toBe("abc1234");
    expect(vi.mocked(deploymentCommitSha)).toHaveBeenCalled();
  });

  it("404s when business not found", async () => {
    vi.mocked(getBusiness).mockResolvedValue(null);
    const res = (await handleServiceRedeploy(
      makeRequest({}),
      ctx(),
      SPEC,
      {}
    )) as NextResponse;
    expect(res.status).toBe(404);
  });

  it("404s when no SSH key", async () => {
    vi.mocked(getActiveVpsSshKeyForBusiness).mockResolvedValue(null);
    const res = (await handleServiceRedeploy(
      makeRequest({}),
      ctx(),
      SPEC,
      {}
    )) as NextResponse;
    expect(res.status).toBe(404);
  });

  it("blocks when live check returns null (fail closed)", async () => {
    const res = (await handleServiceRedeploy(makeRequest({}), ctx(), SPEC, {
      checkLive: async () => null
    })) as NextResponse;
    expect(res.status).toBe(409);
    expect(vi.mocked(redeployVpsService)).not.toHaveBeenCalled();
  });

  it("blocks when live count > 0", async () => {
    const res = (await handleServiceRedeploy(makeRequest({}), ctx(), SPEC, {
      checkLive: async () => 2,
      liveBlockMessage: (n) => `${n} calls live`
    })) as NextResponse;
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.error.message).toContain("2 calls live");
  });

  it("blocks with default message when no liveBlockMessage", async () => {
    const res = (await handleServiceRedeploy(makeRequest({}), ctx(), SPEC, {
      checkLive: async () => 1
    })) as NextResponse;
    expect(res.status).toBe(409);
  });

  it("bypasses live check with force:true", async () => {
    const checkLive = vi.fn(async () => 5);
    const res = (await handleServiceRedeploy(
      makeRequest({ force: true }),
      ctx(),
      SPEC,
      { checkLive }
    )) as NextResponse;
    expect(res.status).toBe(200);
    expect(checkLive).not.toHaveBeenCalled();
  });

  it("404s when Hostinger has no IP", async () => {
    vi.mocked(HostingerClient).mockImplementation(function (this: unknown) {
      return {
        getVirtualMachine: () => Promise.resolve({ ipv4: [] })
      };
    } as never);
    const res = (await handleServiceRedeploy(
      makeRequest({}),
      ctx(),
      SPEC,
      {}
    )) as NextResponse;
    expect(res.status).toBe(404);
  });

  it("returns a clear error when packing the service source fails", async () => {
    vi.mocked(redeployVpsService).mockRejectedValue(
      new ServiceSourcePackError("voice-bridge", "spawn tar ENOENT")
    );
    const res = (await handleServiceRedeploy(
      makeRequest({}),
      ctx(),
      SPEC,
      {}
    )) as NextResponse;
    expect(res.status).toBe(500);
    const json = await res.json();
    expect(json.error.code).toBe("INTERNAL_SERVER_ERROR");
    expect(json.error.message).toBe(
      "failed to pack voice-bridge source: spawn tar ENOENT"
    );
  });

  it("keeps an unexpected redeploy error generic", async () => {
    vi.mocked(redeployVpsService).mockRejectedValue(new Error("ssh socket hang up"));
    const res = (await handleServiceRedeploy(
      makeRequest({}),
      ctx(),
      SPEC,
      {}
    )) as NextResponse;
    expect(res.status).toBe(500);
    const json = await res.json();
    expect(json.error.message).toBe("An unexpected error occurred");
    expect(json.error.message).not.toContain("failed to pack");
  });

  it("500s when redeploy fails", async () => {
    vi.mocked(redeployVpsService).mockResolvedValue({
      ok: false,
      commit: "abc1234",
      archiveSha256: "deadbeef",
      outputTail: "boom"
    });
    const res = (await handleServiceRedeploy(
      makeRequest({}),
      ctx(),
      SPEC,
      {}
    )) as NextResponse;
    expect(res.status).toBe(500);
  });

  it("handles invalid UUID", async () => {
    const res = (await handleServiceRedeploy(
      makeRequest({}),
      ctx("not-a-uuid"),
      SPEC,
      {}
    )) as NextResponse;
    expect(res.status).toBe(400);
  });

  it("handles thrown errors via handleRouteError", async () => {
    vi.mocked(requireAdmin).mockRejectedValue(new Error("denied"));
    const res = (await handleServiceRedeploy(
      makeRequest({}),
      ctx(),
      SPEC,
      {}
    )) as NextResponse;
    // requireAdmin throws -> handleRouteError maps to 403 or 500
    expect([401, 403, 500]).toContain(res.status);
  });

  it("treats an unreadable body as empty", async () => {
    const req = new Request("http://localhost/api", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{"
    });
    const res = (await handleServiceRedeploy(req, ctx(), SPEC, {})) as NextResponse;
    expect(res.status).toBe(200);
  });

  it("continues when the live check reports zero", async () => {
    const res = (await handleServiceRedeploy(makeRequest({}), ctx(), SPEC, {
      checkLive: async () => 0
    })) as NextResponse;
    expect(res.status).toBe(200);
    expect(vi.mocked(redeployVpsService)).toHaveBeenCalled();
  });

  it("defaults the ssh username to root when the key has none", async () => {
    vi.mocked(getActiveVpsSshKeyForBusiness).mockResolvedValue({
      business_id: BIZ_ID,
      hostinger_vps_id: "42",
      private_key_pem: "key",
      ssh_username: ""
    } as never);
    const res = (await handleServiceRedeploy(
      makeRequest({}),
      ctx(),
      SPEC,
      {}
    )) as NextResponse;
    expect(res.status).toBe(200);
    expect(vi.mocked(redeployVpsService)).toHaveBeenCalledWith(
      expect.objectContaining({
        target: expect.objectContaining({ username: "root" })
      })
    );
  });

  it("logs remote output chunks", async () => {
    vi.mocked(redeployVpsService).mockImplementation(async (opts) => {
      opts.onLog?.("hello-from-box");
      return { ok: true, commit: "abc1234", archiveSha256: "deadbeef" };
    });
    const res = (await handleServiceRedeploy(
      makeRequest({}),
      ctx(),
      SPEC,
      {}
    )) as NextResponse;
    expect(res.status).toBe(200);
    expect(logger.info).toHaveBeenCalledWith(
      "redeploy-voice-bridge: remote output",
      expect.objectContaining({
        businessId: BIZ_ID,
        chunk: "hello-from-box"
      })
    );
  });

  it("passes Hostinger credentials from the environment", async () => {
    process.env.HOSTINGER_API_BASE_URL = "https://hostinger.example";
    process.env.HOSTINGER_API_TOKEN = "tok";
    const res = (await handleServiceRedeploy(
      makeRequest({}),
      ctx(),
      SPEC,
      {}
    )) as NextResponse;
    expect(res.status).toBe(200);
    expect(HostingerClient).toHaveBeenCalledWith({
      baseUrl: "https://hostinger.example",
      token: "tok"
    });
  });

  it("uses a fallback message when redeploy fails without output", async () => {
    vi.mocked(redeployVpsService).mockResolvedValue({
      ok: false,
      commit: "abc1234",
      archiveSha256: "deadbeef"
    });
    const res = (await handleServiceRedeploy(
      makeRequest({}),
      ctx(),
      SPEC,
      {}
    )) as NextResponse;
    expect(res.status).toBe(500);
    const json = await res.json();
    expect(json.error.message).toContain("unknown error");
  });
});

describe("serviceSpec", () => {
  const known: VpsServiceSpec = {
    key: "voice-bridge",
    sourceDir: "vps/voice-bridge",
    destDir: "/opt/voice-bridge",
    container: "voice-bridge",
    healthPort: 8090,
    codeMarker: { file: "src/index.ts", marker: 'from("contacts")' }
  };

  it("returns the spec for a known service", () => {
    VPS_SERVICES["voice-bridge"] = known;
    expect(serviceSpec("voice-bridge")).toBe(known);
  });

  it("throws for an unknown service", () => {
    expect(() => serviceSpec("no-such-service")).toThrow(
      'unknown VPS service "no-such-service"'
    );
  });
});
