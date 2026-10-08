import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse } from "next/server";

vi.mock("@/lib/vps/redeploy-shared", () => ({
  handleServiceRedeploy: vi.fn(),
  serviceSpec: vi.fn((key: string) => ({ key }))
}));

import { POST } from "@/app/api/admin/vps/[businessId]/redeploy-voice-bridge/route";
import { handleServiceRedeploy } from "@/lib/vps/redeploy-shared";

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
    const res = await POST(makeRequest({ force: true }), ctx());
    expect(res.status).toBe(200);
    expect(vi.mocked(handleServiceRedeploy)).toHaveBeenCalledTimes(1);
    const opts = vi.mocked(handleServiceRedeploy).mock.calls[0][0] as unknown as {
      spec: { key: string };
      businessId: string;
      force: boolean;
    };
    expect(opts.spec.key).toBe("voice-bridge");
    expect(opts.businessId).toBe(BIZ_ID);
    expect(opts.force).toBe(true);
  });

  it("passes force:false by default", async () => {
    vi.mocked(handleServiceRedeploy).mockResolvedValue(
      NextResponse.json({ ok: true }, { status: 200 })
    );
    await POST(makeRequest({}), ctx());
    const opts = vi.mocked(handleServiceRedeploy).mock.calls[0][0] as unknown as {
      force: boolean;
    };
    expect(opts.force).toBe(false);
  });

  it("rejects invalid businessId", async () => {
    const badCtx = { params: Promise.resolve({ businessId: "not-a-uuid" }) };
    const res = await POST(makeRequest({}), badCtx);
    expect(res.status).toBe(400);
    expect(vi.mocked(handleServiceRedeploy)).not.toHaveBeenCalled();
  });
});
