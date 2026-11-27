import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/provisioning/progress", () => ({
  recordProvisioningProgress: vi.fn().mockResolvedValue({
    id: "x",
    business_id: "00000000-0000-4000-8000-000000000001",
    task_type: "provisioning",
    status: "thinking",
    log_payload: {},
    created_at: "2026-01-01T00:00:00Z"
  }),
  getLatestPurchaseStatus: vi.fn().mockResolvedValue(null)
}));

// Keep extractBearerToken real (used by the explicit-token check); stub the
// per-tenant DB-backed check so the happy path relies on the explicit token.
vi.mock("@/lib/rowboat/gateway-token", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/rowboat/gateway-token")>();
  return {
    ...actual,
    verifyGatewayTokenForBusiness: vi.fn().mockResolvedValue(false)
  };
});

import { POST } from "@/app/api/provisioning/progress/route";
import { recordProvisioningProgress } from "@/lib/provisioning/progress";
import { verifyGatewayTokenForBusiness } from "@/lib/rowboat/gateway-token";

const VALID_BIZ = "00000000-0000-4000-8000-000000000001";

describe("POST /api/provisioning/progress", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(verifyGatewayTokenForBusiness).mockResolvedValue(false);
    process.env.PROVISIONING_PROGRESS_TOKEN = "secret-token";
    process.env.ROWBOAT_GATEWAY_TOKEN = "secret-token";
  });

  it("returns 401 without valid bearer token", async () => {
    const res = await POST(
      new Request("http://localhost/api/provisioning/progress", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessId: VALID_BIZ, percent: 1, phase: "x", message: "" })
      })
    );
    expect(res.status).toBe(401);
  });

  it("accepts a per-tenant gateway token bound to the business", async () => {
    delete process.env.PROVISIONING_PROGRESS_TOKEN;
    vi.mocked(verifyGatewayTokenForBusiness).mockResolvedValue(true);
    const res = await POST(
      new Request("http://localhost/api/provisioning/progress", {
        method: "POST",
        headers: { Authorization: "Bearer per-tenant", "Content-Type": "application/json" },
        body: JSON.stringify({ businessId: VALID_BIZ, percent: 10, phase: "x", message: "" })
      })
    );
    expect(res.status).toBe(200);
    expect(verifyGatewayTokenForBusiness).toHaveBeenCalled();
  });

  it("returns 401 (not 500) when bearer and secret share JS length but differ in UTF-8 bytes", async () => {
    process.env.PROVISIONING_PROGRESS_TOKEN = "é";
    process.env.ROWBOAT_GATEWAY_TOKEN = "é";
    const res = await POST(
      new Request("http://localhost/api/provisioning/progress", {
        method: "POST",
        headers: {
          Authorization: "Bearer a",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          businessId: "00000000-0000-4000-8000-000000000001",
          percent: 1,
          phase: "x",
          message: ""
        })
      })
    );
    expect(res.status).toBe(401);
  });

  it("records progress from VPS payload", async () => {
    const res = await POST(
      new Request("http://localhost/api/provisioning/progress", {
        method: "POST",
        headers: {
          Authorization: "Bearer secret-token",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          businessId: "00000000-0000-4000-8000-000000000001",
          percent: 55,
          phase: "vault_seeded",
          message: "Vault written"
        })
      })
    );
    expect(res.status).toBe(200);
    expect(recordProvisioningProgress).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: "00000000-0000-4000-8000-000000000001",
        percent: 55,
        phase: "vault_seeded",
        source: "vps",
        status: "thinking"
      })
    );
  });

  it("clamps percent in POST body", async () => {
    await POST(
      new Request("http://localhost/api/provisioning/progress", {
        method: "POST",
        headers: {
          Authorization: "Bearer secret-token",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          businessId: "00000000-0000-4000-8000-000000000001",
          percent: 200,
          phase: "x",
          message: ""
        })
      })
    );
    expect(recordProvisioningProgress).toHaveBeenCalledWith(
      expect.objectContaining({ percent: 100, status: "success" })
    );
  });
});
