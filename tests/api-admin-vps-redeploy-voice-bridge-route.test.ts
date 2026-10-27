/**
 * POST /api/admin/vps/:businessId/redeploy-voice-bridge
 *
 * The route is a thin wrapper: it passes the voice-bridge spec plus its own
 * live-call guard into the real `handleServiceRedeploy`. These tests do not
 * stub that handler. Stubbing it hid the guard (409, fail-closed, force)
 * and let an earlier draft assert a call shape the route never made.
 */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ requireAdmin: vi.fn() }));
vi.mock("@/lib/db/businesses", () => ({ getBusiness: vi.fn() }));
vi.mock("@/lib/db/vps-ssh-keys", () => ({
  getActiveVpsSshKeyForBusiness: vi.fn()
}));
vi.mock("@/lib/hostinger/client", () => ({ HostingerClient: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));
vi.mock("@/lib/vps/vps-service-redeploy", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/vps/vps-service-redeploy")>();
  return {
    ...actual,
    redeployVpsService: vi.fn(),
    deploymentCommitSha: vi.fn(() => "abc1234")
  };
});

import { POST } from "@/app/api/admin/vps/[businessId]/redeploy-voice-bridge/route";
import { requireAdmin } from "@/lib/auth";
import { getBusiness } from "@/lib/db/businesses";
import { getActiveVpsSshKeyForBusiness } from "@/lib/db/vps-ssh-keys";
import { HostingerClient } from "@/lib/hostinger/client";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logger";
import { VOICE_SESSION_MAX_AGE_MS } from "@/lib/telnyx/active-session";
import { redeployVpsService, VPS_SERVICES } from "@/lib/vps/vps-service-redeploy";
import nextConfig from "../next.config";

const BIZ_ID = "11111111-1111-4111-8111-111111111111";

type SessionRow = {
  call_control_id: string;
  ended_at: string | null;
  last_seen_at: string | null;
  media_started_at: string | null;
};

function session(ageMs: number, id: string): SessionRow {
  const stamp = new Date(Date.now() - ageMs).toISOString();
  return {
    call_control_id: id,
    ended_at: null,
    last_seen_at: stamp,
    media_started_at: stamp
  };
}

function sessionsQuery(
  rows: SessionRow[] | null,
  error: { message: string } | null = null
) {
  const chain = {
    from: vi.fn(),
    select: vi.fn(),
    eq: vi.fn(),
    is: vi.fn().mockResolvedValue({ data: rows, error })
  };
  chain.from.mockReturnValue(chain);
  chain.select.mockReturnValue(chain);
  chain.eq.mockReturnValue(chain);
  return chain;
}

function makeRequest(body: unknown = {}) {
  return new Request("http://localhost/api/admin/vps/x/redeploy-voice-bridge", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
}

function ctx() {
  return { params: Promise.resolve({ businessId: BIZ_ID }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireAdmin).mockResolvedValue({
    userId: "admin-1",
    email: "a@b.c",
    isAdmin: true
  } as never);
  vi.mocked(getBusiness).mockResolvedValue({
    id: BIZ_ID,
    name: "Corp"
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
  vi.mocked(createSupabaseServiceClient).mockResolvedValue(
    sessionsQuery([]) as never
  );
});

describe("POST /api/admin/vps/:businessId/redeploy-voice-bridge", () => {
  it("redeploys voice-bridge when no call is live", async () => {
    const chain = sessionsQuery([]);
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(chain as never);
    const res = await POST(makeRequest({}), ctx());
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data).toMatchObject({
      businessId: BIZ_ID,
      vpsId: "42",
      service: "voice-bridge",
      commit: "abc1234",
      forced: false
    });
    expect(redeployVpsService).toHaveBeenCalledWith(
      expect.objectContaining({
        spec: expect.objectContaining({
          key: "voice-bridge",
          sourceDir: "vps/voice-bridge",
          container: "voice-bridge",
          healthPort: 8090
        }),
        target: expect.objectContaining({
          host: "203.0.113.10",
          username: "root"
        })
      })
    );
    expect(chain.from).toHaveBeenCalledWith("voice_active_sessions");
    expect(chain.select).toHaveBeenCalledWith(
      "call_control_id, ended_at, last_seen_at, media_started_at"
    );
    expect(chain.eq).toHaveBeenCalledWith("business_id", BIZ_ID);
    expect(chain.is).toHaveBeenCalledWith("ended_at", null);
  });

  it("returns 409 while a call is live and does not redeploy", async () => {
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(
      sessionsQuery([
        session(0, "call-live"),
        session(15_000, "call-live-2")
      ]) as never
    );
    const res = await POST(makeRequest({}), ctx());
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.error.code).toBe("CONFLICT");
    expect(json.error.message).toBe(
      "2 call(s) in progress; pass force:true to hang them up and redeploy anyway"
    );
    expect(redeployVpsService).not.toHaveBeenCalled();
    expect(HostingerClient).not.toHaveBeenCalled();
  });

  it("fails closed with 409 when the live-call query errors", async () => {
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(
      sessionsQuery(null, { message: "db down" }) as never
    );
    const res = await POST(makeRequest({}), ctx());
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.error.message).toBe(
      "Could not verify no blocking work is in progress; pass force:true to override"
    );
    expect(redeployVpsService).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      "redeploy-voice-bridge: could not check live calls",
      expect.objectContaining({ businessId: BIZ_ID, error: "db down" })
    );
  });

  it("fails closed with 409 when the live-call check throws", async () => {
    vi.mocked(createSupabaseServiceClient).mockRejectedValue("timeout");
    const res = await POST(makeRequest({}), ctx());
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.error.message).toBe(
      "Could not verify no blocking work is in progress; pass force:true to override"
    );
    expect(redeployVpsService).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      "redeploy-voice-bridge: could not check live calls",
      expect.objectContaining({ businessId: BIZ_ID, error: "timeout" })
    );
  });

  it("bypasses the live-call guard when force is true", async () => {
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(
      sessionsQuery([session(0, "call-live")]) as never
    );
    const res = await POST(makeRequest({ force: true }), ctx());
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.forced).toBe(true);
    expect(json.data.service).toBe("voice-bridge");
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
    expect(redeployVpsService).toHaveBeenCalledTimes(1);
  });

  it("ignores leaked session rows and still redeploys", async () => {
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(
      sessionsQuery([
        session(VOICE_SESSION_MAX_AGE_MS + 60_000, "leaked")
      ]) as never
    );
    const res = await POST(makeRequest({}), ctx());
    expect(res.status).toBe(200);
    expect(redeployVpsService).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "redeploy-voice-bridge: ignoring leaked session rows",
      expect.objectContaining({
        businessId: BIZ_ID,
        staleCount: 1,
        maxAgeMs: VOICE_SESSION_MAX_AGE_MS
      })
    );
  });
});

describe("admin VPS redeploy file tracing", () => {
  it("includes each service tree on its redeploy route", () => {
    const includes = nextConfig.outputFileTracingIncludes;
    expect(
      includes?.["/api/admin/vps/[businessId]/redeploy-voice-bridge"]
    ).toEqual(["./vps/voice-bridge/**/*"]);
    expect(
      includes?.["/api/admin/vps/[businessId]/redeploy-chat-worker"]
    ).toEqual(["./vps/chat-worker/**/*", "./vps/scripts/heartbeat.sh"]);
    for (const extra of VPS_SERVICES["chat-worker"].extraFiles ?? []) {
      expect(includes?.["/api/admin/vps/[businessId]/redeploy-chat-worker"]).toContain(`./${extra}`);
    }
    expect(
      includes?.["/api/admin/vps/[businessId]/redeploy-aiflow-render"]
    ).toEqual(["./vps/aiflow-render/**/*"]);
    expect(includes?.["/api/brand-logo"]).toContain("./public/logo.png");
    expect(includes?.["/api/internal/admin-ops-worker"]).toEqual([
      "./vps/**/*",
      "./cloudflare/email-worker/**/*",
      "./node_modules/postal-mime/**/*",
      "./node_modules/esbuild/**/*",
      "./node_modules/@esbuild/**/*"
    ]);
    expect(includes?.["/api/admin/ops/email-worker"]).toEqual([
      "./cloudflare/email-worker/wrangler.toml"
    ]);
    expect(nextConfig.serverExternalPackages).toEqual(["ssh2", "esbuild"]);
    // The fleet list only names tenants. It does not tar a service tree.
    expect(includes?.["/api/admin/vps/fleet"]).toBeUndefined();
  });

  it("does not put outputFileTracingIncludes in vercel.json", () => {
    const vercel = JSON.parse(
      readFileSync(new URL("../vercel.json", import.meta.url), "utf8")
    ) as { outputFileTracingIncludes?: unknown; git?: unknown };
    expect(vercel.outputFileTracingIncludes).toBeUndefined();
    expect(vercel.git).toEqual({ deploymentEnabled: false });
  });
});
