import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/rowboat/gateway-token", () => ({
  verifyGatewayTokenForBusiness: vi.fn(async () => true)
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => ({ from: () => ({}) }))
}));

vi.mock("@/lib/ai-flows/inbound-call-completed", () => ({
  handleInboundCallCompleted: vi.fn(async () => ({
    action: "skipped",
    reason: "no_flow",
    enqueued: 0
  }))
}));

import { POST } from "@/app/api/internal/inbound-call-completed/route";
import { verifyGatewayTokenForBusiness } from "@/lib/rowboat/gateway-token";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { handleInboundCallCompleted } from "@/lib/ai-flows/inbound-call-completed";

const BIZ = "11111111-1111-4111-8111-111111111111";
const TRANSCRIPT = "22222222-2222-4222-8222-222222222222";

function post(body: unknown) {
  return POST(
    new Request("http://localhost/api/internal/inbound-call-completed", {
      method: "POST",
      headers: { authorization: "Bearer tok", "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body)
    })
  );
}

describe("POST /api/internal/inbound-call-completed", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(verifyGatewayTokenForBusiness).mockResolvedValue(true);
  });

  it("rejects a bad body and a bad token, then runs the handler", async () => {
    expect((await post("not-json")).status).toBe(400);
    expect((await post({ businessId: "nope", transcriptId: TRANSCRIPT })).status).toBe(400);

    vi.mocked(verifyGatewayTokenForBusiness).mockResolvedValueOnce(false);
    expect((await post({ businessId: BIZ, transcriptId: TRANSCRIPT })).status).toBe(401);

    const ok = await post({ businessId: BIZ, transcriptId: TRANSCRIPT });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, reason: "no_flow" });
    expect(handleInboundCallCompleted).toHaveBeenCalled();

    vi.mocked(createSupabaseServiceClient).mockRejectedValueOnce(new Error("db"));
    expect((await post({ businessId: BIZ, transcriptId: TRANSCRIPT })).status).toBe(500);

    vi.mocked(createSupabaseServiceClient).mockRejectedValueOnce("db");
    expect((await post({ businessId: BIZ, transcriptId: TRANSCRIPT })).status).toBe(500);
  });
});
