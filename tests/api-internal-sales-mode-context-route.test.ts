import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cron-auth", () => ({ assertCronAuth: vi.fn() }));
vi.mock("@/lib/rowboat/gateway-token", () => ({
  verifyGatewayTokenForBusiness: vi.fn()
}));
vi.mock("@/lib/sales-mode/load", () => ({ loadSalesModePrompt: vi.fn() }));

import { POST } from "@/app/api/internal/sales-mode-context/route";
import { assertCronAuth } from "@/lib/cron-auth";
import { verifyGatewayTokenForBusiness } from "@/lib/rowboat/gateway-token";
import { loadSalesModePrompt } from "@/lib/sales-mode/load";

const BIZ = "11111111-1111-4111-8111-111111111111";

function req(body: unknown) {
  return new Request("http://localhost/api/internal/sales-mode-context", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
}

describe("POST /api/internal/sales-mode-context", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(assertCronAuth).mockReturnValue(true);
    vi.mocked(verifyGatewayTokenForBusiness).mockResolvedValue(false);
    vi.mocked(loadSalesModePrompt).mockResolvedValue(null);
  });

  it("refuses a caller with neither bearer", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(false);
    const res = await POST(req({ businessId: BIZ, surface: "sms" }));
    expect(res.status).toBe(403);
    expect(loadSalesModePrompt).not.toHaveBeenCalled();
  });

  it("accepts the box gateway token", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(false);
    vi.mocked(verifyGatewayTokenForBusiness).mockResolvedValue(true);
    vi.mocked(loadSalesModePrompt).mockResolvedValue("SALES MODE IS ON");
    const res = await POST(req({ businessId: BIZ, surface: "voice_outbound" }));
    expect(res.status).toBe(200);
    expect(loadSalesModePrompt).toHaveBeenCalledWith(BIZ, "voice_outbound");
    await expect(res.json()).resolves.toMatchObject({ data: { prompt: "SALES MODE IS ON" } });
  });

  it("returns a null prompt when sales mode is off", async () => {
    const res = await POST(req({ businessId: BIZ, surface: "sms" }));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ data: { prompt: null } });
  });

  it("rejects a bad surface", async () => {
    const res = await POST(req({ businessId: BIZ, surface: "email" }));
    expect(res.status).toBe(400);
  });
});
