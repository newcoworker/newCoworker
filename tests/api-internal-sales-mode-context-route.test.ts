import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cron-auth", () => ({ assertCronAuth: vi.fn() }));
vi.mock("@/lib/rowboat/gateway-token", () => ({
  verifyGatewayTokenForBusiness: vi.fn()
}));
vi.mock("@/lib/sales-mode/load", () => ({ loadSalesModePrompt: vi.fn() }));
vi.mock("@/lib/voice-tools/call-brand", () => ({ resolveCallBrandScope: vi.fn() }));

import { POST } from "@/app/api/internal/sales-mode-context/route";
import { assertCronAuth } from "@/lib/cron-auth";
import { verifyGatewayTokenForBusiness } from "@/lib/rowboat/gateway-token";
import { loadSalesModePrompt } from "@/lib/sales-mode/load";
import { resolveCallBrandScope } from "@/lib/voice-tools/call-brand";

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
    vi.mocked(resolveCallBrandScope).mockResolvedValue({
      active: false,
      config: null,
      brandKey: null,
      identity: null
    });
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
    expect(loadSalesModePrompt).toHaveBeenCalledWith(BIZ, "voice_outbound", undefined, {});
    // No call identifiers: the brand resolver is never consulted.
    expect(resolveCallBrandScope).not.toHaveBeenCalled();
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

describe("POST /api/internal/sales-mode-context brand scope", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(assertCronAuth).mockReturnValue(true);
    vi.mocked(verifyGatewayTokenForBusiness).mockResolvedValue(false);
    vi.mocked(loadSalesModePrompt).mockResolvedValue("PROMPT");
  });

  it("resolves the brand server-side from call identifiers and passes the identity", async () => {
    vi.mocked(resolveCallBrandScope).mockResolvedValue({
      active: true,
      config: null,
      brandKey: "brandy",
      identity: { key: "brandy", displayName: "Brand Y" }
    });
    const res = await POST(
      req({
        businessId: BIZ,
        surface: "voice_outbound",
        callControlId: "call-1",
        callerE164: "+15550002001",
        businessNumberE164: "+15550001002",
        // A model- or caller-supplied brand is never trusted: the schema
        // strips it and the resolver only sees identifiers.
        brand: "brandx"
      })
    );
    expect(res.status).toBe(200);
    expect(resolveCallBrandScope).toHaveBeenCalledWith({
      businessId: BIZ,
      callControlId: "call-1",
      callerE164: "+15550002001",
      businessNumberE164: "+15550001002",
      direction: "outbound"
    });
    expect(loadSalesModePrompt).toHaveBeenCalledWith(BIZ, "voice_outbound", undefined, {
      brandIdentity: { key: "brandy", displayName: "Brand Y" }
    });
  });

  it("unresolved or inactive brand keeps the primary-page prompt", async () => {
    vi.mocked(resolveCallBrandScope).mockResolvedValue({
      active: true,
      config: null,
      brandKey: null,
      identity: null
    });
    const res = await POST(
      req({ businessId: BIZ, surface: "voice_inbound", callControlId: "call-1" })
    );
    expect(res.status).toBe(200);
    expect(resolveCallBrandScope).toHaveBeenCalledWith({
      businessId: BIZ,
      callControlId: "call-1",
      callerE164: null,
      businessNumberE164: null,
      direction: "inbound"
    });
    expect(loadSalesModePrompt).toHaveBeenCalledWith(BIZ, "voice_inbound", undefined, {});
  });
});
