import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({
  requireAdmin: vi.fn()
}));

vi.mock("@/lib/db/businesses", () => ({
  getBusiness: vi.fn()
}));

vi.mock("@/lib/db/vps-ssh-keys", () => ({
  getActiveVpsSshKeyForBusiness: vi.fn()
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

vi.mock("@/lib/hostinger/client", () => ({
  HostingerClient: vi.fn()
}));

vi.mock("@/lib/vps/vps-service-redeploy", () => ({
  redeployVpsService: vi.fn(),
  deploymentCommitSha: vi.fn(() => "abc1234"),
  VPS_SERVICES: {
    "voice-bridge": {
      key: "voice-bridge",
      sourceDir: "vps/voice-bridge",
      destDir: "/opt/voice-bridge",
      container: "voice-bridge",
      healthPort: 8090
    }
  }
}));

import { POST } from "@/app/api/admin/vps/[businessId]/redeploy-voice-bridge/route";
import { requireAdmin } from "@/lib/auth";
import { getBusiness } from "@/lib/db/businesses";
import { getActiveVpsSshKeyForBusiness } from "@/lib/db/vps-ssh-keys";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { HostingerClient } from "@/lib/hostinger/client";
import { redeployVpsService } from "@/lib/vps/vps-service-redeploy";

const BIZ_ID = "11111111-1111-4111-8111-111111111111";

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
    email: "admin@example.com",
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
    private_key_pem: "-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n",
    ssh_username: "root"
  } as never);
  // No live calls by default.
  vi.mocked(createSupabaseServiceClient).mockResolvedValue({
    from: () => ({
      select: () => ({
        eq: () => ({
          is: () => Promise.resolve({ data: [], error: null })
        })
      })
    })
  } as never);
  vi.mocked(HostingerClient).mockImplementation(
    () =>
      ({
        getVirtualMachine: () =>
          Promise.resolve({ ipv4: [{ address: "203.0.113.10" }] })
      }) as never
  );
  vi.mocked(redeployVpsService).mockResolvedValue({
    ok: true,
    commit: "abc1234",
    archiveSha256: "deadbeef"
  });
});

describe("POST /api/admin/vps/:businessId/redeploy-voice-bridge", () => {
  it("403s for non-admins", async () => {
    vi.mocked(requireAdmin).mockRejectedValue(new Error("forbidden"));
    const res = await POST(makeRequest(), ctx());
    expect(res.status).toBe(403);
  });

  it("404s when the business does not exist", async () => {
    vi.mocked(getBusiness).mockResolvedValue(null);
    const res = await POST(makeRequest(), ctx());
    expect(res.status).toBe(404);
  });

  it("409s when a call is live and force is not set", async () => {
    vi.mocked(createSupabaseServiceClient).mockResolvedValue({
      from: () => ({
        select: () => ({
          eq: () => ({
            is: () =>
              Promise.resolve({
                data: [
                  {
                    call_control_id: "cc-1",
                    ended_at: null,
                    last_seen_at: new Date().toISOString(),
                    media_started_at: new Date().toISOString()
                  }
                ],
                error: null
              })
          })
        })
      })
    } as never);
    const res = await POST(makeRequest({}), ctx());
    expect(res.status).toBe(409);
    expect(vi.mocked(redeployVpsService)).not.toHaveBeenCalled();
  });

  it("redeploys when no call is live", async () => {
    const res = await POST(makeRequest({}), ctx());
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.commit).toBe("abc1234");
    expect(vi.mocked(redeployVpsService)).toHaveBeenCalledTimes(1);
    const target = vi.mocked(redeployVpsService).mock.calls[0][0].target;
    expect(target.host).toBe("203.0.113.10");
    expect(target.username).toBe("root");
  });

  it("force:true bypasses the live-call guard", async () => {
    vi.mocked(createSupabaseServiceClient).mockResolvedValue({
      from: () => ({
        select: () => ({
          eq: () => ({
            is: () =>
              Promise.resolve({
                data: [
                  {
                    call_control_id: "cc-1",
                    ended_at: null,
                    last_seen_at: new Date().toISOString(),
                    media_started_at: new Date().toISOString()
                  }
                ],
                error: null
              })
          })
        })
      })
    } as never);
    const res = await POST(makeRequest({ force: true }), ctx());
    expect(res.status).toBe(200);
    expect(vi.mocked(redeployVpsService)).toHaveBeenCalledTimes(1);
  });

  it("returns 500-shaped error when the redeploy fails", async () => {
    vi.mocked(redeployVpsService).mockResolvedValue({
      ok: false,
      commit: "abc1234",
      archiveSha256: "deadbeef",
      outputTail: "health check failed"
    });
    const res = await POST(makeRequest({}), ctx());
    expect(res.status).toBe(500);
  });
});
