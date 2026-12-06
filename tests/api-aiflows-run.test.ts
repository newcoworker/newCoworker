import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({
  getAuthUser: vi.fn(),
  requireBusinessRole: vi.fn()
}));

vi.mock("@/lib/ai-flows/db", () => ({
  getAiFlow: vi.fn(),
  enqueueAiFlowRun: vi.fn()
}));

import { POST } from "@/app/api/aiflows/[id]/run/route";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { enqueueAiFlowRun, getAiFlow } from "@/lib/ai-flows/db";

const OWNER = { userId: "u-1", email: "redacted16@example.com", isAdmin: false };
const BIZ = "11111111-1111-4111-8111-111111111111";
const FLOW = "22222222-2222-4222-8222-222222222222";

function req(body?: unknown) {
  return new Request(`http://localhost/api/aiflows/${FLOW}/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {})
  });
}

function ctx(id = FLOW) {
  return { params: Promise.resolve({ id }) };
}

describe("api/aiflows/[id]/run route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAuthUser).mockResolvedValue(OWNER as never);
    vi.mocked(requireBusinessRole).mockResolvedValue(OWNER as never);
    vi.mocked(getAiFlow).mockResolvedValue({ id: FLOW, enabled: true } as never);
    vi.mocked(enqueueAiFlowRun).mockResolvedValue({ id: "run-1", status: "queued" } as never);
  });

  it("401 when not signed in", async () => {
    vi.mocked(getAuthUser).mockResolvedValue(null);
    const res = await POST(req({ businessId: BIZ }), ctx());
    expect(res.status).toBe(401);
  });

  it("400 on a non-uuid flow id", async () => {
    const res = await POST(req({ businessId: BIZ }), ctx("nope"));
    expect(res.status).toBe(400);
  });

  it("400 on a missing businessId", async () => {
    const res = await POST(req({}), ctx());
    expect(res.status).toBe(400);
  });

  it("404 when the flow does not exist for this business", async () => {
    vi.mocked(getAiFlow).mockResolvedValue(null);
    const res = await POST(req({ businessId: BIZ }), ctx());
    expect(res.status).toBe(404);
  });

  it("400 when the flow is disabled (the worker would just cancel the run)", async () => {
    vi.mocked(getAiFlow).mockResolvedValue({ id: FLOW, enabled: false } as never);
    const res = await POST(req({ businessId: BIZ }), ctx());
    expect(res.status).toBe(400);
    expect(enqueueAiFlowRun).not.toHaveBeenCalled();
  });

  it("enqueues with a manual trigger scope built from the input", async () => {
    const res = await POST(
      req({ businessId: BIZ, input: "look at https://x.com/lead please" }),
      ctx()
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(requireBusinessRole).toHaveBeenCalledWith(BIZ, "manage_aiflows");
    expect(enqueueAiFlowRun).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        flowId: FLOW,
        trigger: expect.objectContaining({
          channel: "manual",
          url: "https://x.com/lead",
          windowText: "look at https://x.com/lead please",
          from: OWNER.email
        }),
        dedupeKey: expect.stringMatching(/^manual:/)
      })
    );
  });

  it("refuses a blank run when the first step reads message text", async () => {
    vi.mocked(getAiFlow).mockResolvedValue({
      id: FLOW,
      enabled: true,
      definition: {
        version: 1,
        trigger: { channel: "contact_created", conditions: [] },
        steps: [{ id: "s1", type: "extract_text", fields: [{ name: "lead_name" }] }]
      }
    } as never);
    const res = await POST(req({ businessId: BIZ, input: "   " }), ctx());
    const body = await res.json();
    expect(res.status).toBe(400);
    expect(body.ok).toBe(false);
    expect(body.error.message).toContain("Paste a sample message");
    expect(enqueueAiFlowRun).not.toHaveBeenCalled();
  });

  it("400 for a voice flow (it runs on the real-time call path, not the worker)", async () => {
    vi.mocked(getAiFlow).mockResolvedValue({
      id: FLOW,
      enabled: true,
      definition: { version: 1, trigger: { channel: "voice", fromE164: "+14155550107" }, steps: [] }
    } as never);
    const res = await POST(req({ businessId: BIZ }), ctx());
    expect(res.status).toBe(400);
    expect(enqueueAiFlowRun).not.toHaveBeenCalled();
  });

  it("admin bypasses requireBusinessRole; empty input yields an empty scope", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({ ...OWNER, isAdmin: true } as never);
    const res = await POST(req({ businessId: BIZ }), ctx());
    expect(res.status).toBe(200);
    expect(requireBusinessRole).not.toHaveBeenCalled();
    expect(enqueueAiFlowRun).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: expect.objectContaining({ windowText: "", url: null })
      })
    );
  });
});
