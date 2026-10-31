import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({
  getAuthUser: vi.fn(),
  requireBusinessRole: vi.fn()
}));

vi.mock("@/lib/ai-flows/db", () => ({
  repaceFlowDrip: vi.fn(),
  cancelQueuedFlowRuns: vi.fn(),
  updateAiFlow: vi.fn(),
  getAiFlow: vi.fn()
}));
vi.mock("@/lib/ai-flows/drip-estimate", () => ({
  dripQueueForFlow: vi.fn(async () => null)
}));
vi.mock("@/lib/ai-flows/drip-estimate-copy", () => ({
  dripQueueSummaryForOwner: vi.fn(async () => "100 queued. First send today 11:00 AM ET, last about 12:39 PM ET.")
}));

import { POST as REPAGE } from "@/app/api/aiflows/[id]/repace/route";
import { POST as CANCEL } from "@/app/api/aiflows/[id]/cancel-queued/route";
import { GET, PATCH } from "@/app/api/aiflows/[id]/route";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { cancelQueuedFlowRuns, getAiFlow, repaceFlowDrip, updateAiFlow } from "@/lib/ai-flows/db";
import { dripQueueForFlow } from "@/lib/ai-flows/drip-estimate";
import { dripQueueSummaryForOwner } from "@/lib/ai-flows/drip-estimate-copy";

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

describe("GET /api/aiflows/[id]", () => {
  function getReq() {
    return new Request(`http://localhost/api/aiflows/${FLOW}?businessId=${BIZ}`);
  }

  it("returns the flow with a null drip queue when nothing is waiting", async () => {
    vi.mocked(getAiFlow).mockResolvedValue({ id: FLOW, name: "Follow-up" } as never);
    const res = await GET(getReq(), ctx());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.dripQueue).toBeNull();
    expect(dripQueueSummaryForOwner).not.toHaveBeenCalled();
  });

  it("includes the finish summary when a drip queue is waiting", async () => {
    vi.mocked(getAiFlow).mockResolvedValue({ id: FLOW, name: "Follow-up" } as never);
    vi.mocked(dripQueueForFlow).mockResolvedValue({
      flowId: FLOW,
      flowName: "Follow-up",
      queuedCount: 100,
      firstSendAt: "2026-10-31T15:00:00.000Z",
      lastSendAt: "2026-10-31T16:39:00.000Z",
      timeZone: "America/Toronto",
      estimatedAt: "2026-10-31T14:00:00.000Z"
    });
    const res = await GET(getReq(), ctx());
    const body = await res.json();
    expect(body.data.dripQueue).toMatchObject({
      queuedCount: 100,
      timeZone: "America/Toronto",
      summary: "100 queued. First send today 11:00 AM ET, last about 12:39 PM ET."
    });
  });

  it("404s an unknown flow", async () => {
    vi.mocked(getAiFlow).mockResolvedValue(null);
    const res = await GET(getReq(), ctx());
    expect(res.status).toBe(404);
  });
});
