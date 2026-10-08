import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse } from "next/server";

vi.mock("@/lib/vps/redeploy-shared", () => ({
  handleServiceRedeploy: vi.fn(),
  serviceSpec: vi.fn((key: string) => ({ key }))
}));

import { POST } from "@/app/api/admin/vps/[businessId]/redeploy-voice-bridge/route";
import { handleServiceRedeploy, serviceSpec } from "@/lib/vps/redeploy-shared";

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
});

describe("POST /api/admin/vps/:businessId/redeploy-voice-bridge", () => {
  it("delegates to handleServiceRedeploy with the voice-bridge spec", async () => {
    vi.mocked(handleServiceRedeploy).mockResolvedValue(
      NextResponse.json({ ok: true }, { status: 200 })
    );
    const req = makeRequest({ force: true });
    const c = ctx();
    const res = await POST(req, c);
    expect(res.status).toBe(200);
    expect(vi.mocked(handleServiceRedeploy)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(serviceSpec)).toHaveBeenCalledWith("voice-bridge");
    const [gotReq, gotCtx, gotSpec, gotOpts] = vi.mocked(handleServiceRedeploy)
      .mock.calls[0] as unknown as [
      Request,
      { params: Promise<{ businessId: string }> },
      { key: string },
      { checkLive: unknown; liveBlockMessage: unknown }
    ];
    expect(gotReq).toBe(req);
    expect(gotCtx).toBe(c);
    expect(gotSpec.key).toBe("voice-bridge");
    expect(typeof gotOpts.checkLive).toBe("function");
    expect(typeof gotOpts.liveBlockMessage).toBe("function");
  });

  it("passes the request through for body parsing", async () => {
    vi.mocked(handleServiceRedeploy).mockResolvedValue(
      NextResponse.json({ ok: true }, { status: 200 })
    );
    const req = makeRequest({});
    await POST(req, ctx());
    const [gotReq] = vi.mocked(handleServiceRedeploy).mock.calls[0] as unknown as [
      Request
    ];
    // The handler reads force from the request body.
    expect(await gotReq.json()).toEqual({});
  });
});
