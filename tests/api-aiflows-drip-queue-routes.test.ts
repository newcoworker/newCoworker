import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({
  getAuthUser: vi.fn(),
  requireBusinessRole: vi.fn()
}));

vi.mock("@/lib/ai-flows/db", () => ({
  repaceFlowDrip: vi.fn(),
  cancelQueuedFlowRuns: vi.fn(),
  updateAiFlow: vi.fn()
}));

import { POST as REPAGE } from "@/app/api/aiflows/[id]/repace/route";
import { POST as CANCEL } from "@/app/api/aiflows/[id]/cancel-queued/route";
import { PATCH } from "@/app/api/aiflows/[id]/route";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { cancelQueuedFlowRuns, repaceFlowDrip, updateAiFlow } from "@/lib/ai-flows/db";

const OWNER = { userId: "u-1", email: "owner@example.com", isAdmin: false };
const BIZ = "11111111-1111-4111-8111-111111111111";
const FLOW = "22222222-2222-4222-8222-222222222222";

function post(path: string, body?: unknown) {
  return new Request(`http://localhost/api/aiflows/${FLOW}/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {})
  });
}

function ctx(id = FLOW) {
  return { params: Promise.resolve({ id }) };
}

describe("drip queue routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAuthUser).mockResolvedValue(OWNER as never);
    vi.mocked(requireBusinessRole).mockResolvedValue(OWNER as never);
    vi.mocked(repaceFlowDrip).mockResolvedValue({ flowId: FLOW, updated: 3, skipped: 1 });
    vi.mocked(cancelQueuedFlowRuns).mockResolvedValue(2);
    vi.mocked(updateAiFlow).mockResolvedValue({ id: FLOW, enabled: false } as never);
  });

  it("re-pace requires a signed-in owner or admin and returns the counts", async () => {
    vi.mocked(getAuthUser).mockResolvedValue(null);
    expect((await REPAGE(post("repace", { businessId: BIZ }), ctx())).status).toBe(401);

    vi.mocked(getAuthUser).mockResolvedValue(OWNER as never);
    expect((await REPAGE(post("repace", { businessId: BIZ }), ctx("nope"))).status).toBe(400);
    expect((await REPAGE(post("repace", {}), ctx())).status).toBe(400);

    const res = await REPAGE(post("repace", { businessId: BIZ }), ctx());
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.data).toEqual({ flowId: FLOW, updated: 3, skipped: 1 });
    expect(requireBusinessRole).toHaveBeenCalledWith(BIZ, "manage_aiflows", {
      adminRequiresMfa: true
    });
    expect(repaceFlowDrip).toHaveBeenCalledWith({ businessId: BIZ, flowId: FLOW });
  });

  it("re-pace maps a missing flow and a non-drip flow", async () => {
    vi.mocked(repaceFlowDrip).mockRejectedValue(new Error("repaceFlowDrip: flow not found"));
    expect((await REPAGE(post("repace", { businessId: BIZ }), ctx())).status).toBe(404);
    vi.mocked(repaceFlowDrip).mockRejectedValue(new Error("repaceFlowDrip: flow has no drip interval"));
    expect((await REPAGE(post("repace", { businessId: BIZ }), ctx())).status).toBe(400);
    vi.mocked(repaceFlowDrip).mockRejectedValue(new Error("repaceFlowDrip: update down"));
    expect((await REPAGE(post("repace", { businessId: BIZ }), ctx())).status).toBe(500);
  });

  it("cancel-queued cancels that flow's queued runs for the signed-in user", async () => {
    vi.mocked(getAuthUser).mockResolvedValue(null);
    expect((await CANCEL(post("cancel-queued", { businessId: BIZ }), ctx())).status).toBe(401);
    vi.mocked(getAuthUser).mockResolvedValue({ ...OWNER, isAdmin: true } as never);
    expect((await CANCEL(post("cancel-queued", { businessId: BIZ }), ctx("nope"))).status).toBe(400);

    const res = await CANCEL(post("cancel-queued", { businessId: BIZ }), ctx());
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data).toEqual({ flowId: FLOW, canceled: 2 });
    expect(requireBusinessRole).toHaveBeenCalledWith(BIZ, "manage_aiflows", {
      adminRequiresMfa: true
    });
    expect(cancelQueuedFlowRuns).toHaveBeenCalledWith({
      businessId: BIZ,
      flowId: FLOW,
      canceledBy: "u-1",
      reason: "cancel_queued"
    });

    const flagged = await CANCEL(
      post("cancel-queued", { businessId: BIZ, includeInFlight: true }),
      ctx()
    );
    expect(flagged.status).toBe(200);
    expect(cancelQueuedFlowRuns).toHaveBeenLastCalledWith({
      businessId: BIZ,
      flowId: FLOW,
      canceledBy: "u-1",
      reason: "cancel_queued",
      includeInFlight: true
    });
  });

  it("the dashboard disable path stamps who released the queued step-0 runs", async () => {
    const req = new Request(`http://localhost/api/aiflows/${FLOW}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ businessId: BIZ, enabled: false })
    });
    const res = await PATCH(req, ctx());
    expect(res.status).toBe(200);
    expect(updateAiFlow).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: false, runCanceledBy: "u-1", editSource: "dashboard" })
    );
  });
});
