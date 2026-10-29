/**
 * POST /api/internal/email-campaign-sweep route: per-tenant scoping.
 * A cleanly absent businessId means the central all-businesses sweep;
 * a present-but-malformed businessId (non-string, blank, unparseable
 * body, non-object body) is a 400, never a silent fleet-wide pass.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cron-auth", () => ({
  assertCronAuth: vi.fn()
}));
vi.mock("@/lib/campaigns/send", () => ({
  processCampaignSweep: vi.fn()
}));
vi.mock("@/lib/cron/sweep-run", () => ({
  withSweepRun: (_sweep: string, handler: (req: Request) => Promise<Response>) => handler
}));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

import { POST } from "@/app/api/internal/email-campaign-sweep/route";
import { assertCronAuth } from "@/lib/cron-auth";
import { processCampaignSweep } from "@/lib/campaigns/send";

const BIZ = "11111111-1111-4111-8111-111111111111";

function makeRequest(body?: string): Request {
  return new Request("http://localhost/api/internal/email-campaign-sweep", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body
  });
}

describe("POST /api/internal/email-campaign-sweep, businessId scoping", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(assertCronAuth).mockReturnValue(true);
    vi.mocked(processCampaignSweep).mockResolvedValue({
      promoted: 0,
      sent: 0,
      failed: 0,
      completed: 0,
      errors: []
    });
  });

  it("403s without a valid cron bearer and never runs the sweep", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(false);
    const res = await POST(makeRequest(JSON.stringify({ businessId: BIZ })));
    expect(res.status).toBe(403);
    expect(processCampaignSweep).not.toHaveBeenCalled();
  });

  it("runs the central all-businesses sweep for {} (no businessId key)", async () => {
    const res = await POST(makeRequest("{}"));
    expect(res.status).toBe(200);
    expect(processCampaignSweep).toHaveBeenCalledWith({ businessId: null });
  });

  it("runs the central all-businesses sweep for an empty body", async () => {
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(processCampaignSweep).toHaveBeenCalledWith({ businessId: null });
  });

  it("runs the central all-businesses sweep for a JSON null body", async () => {
    const res = await POST(makeRequest("null"));
    expect(res.status).toBe(200);
    expect(processCampaignSweep).toHaveBeenCalledWith({ businessId: null });
  });

  it("scopes the sweep to one business and trims surrounding whitespace", async () => {
    const res = await POST(makeRequest(JSON.stringify({ businessId: `  ${BIZ}  ` })));
    expect(res.status).toBe(200);
    expect(processCampaignSweep).toHaveBeenCalledWith({ businessId: BIZ });
  });

  it.each([
    ["a numeric businessId", JSON.stringify({ businessId: 123 })],
    ["a null businessId", JSON.stringify({ businessId: null })],
    ["an empty-string businessId", JSON.stringify({ businessId: "" })],
    ["a blank businessId", JSON.stringify({ businessId: "   " })],
    ["an array businessId", JSON.stringify({ businessId: ["x"] })],
    ["an object businessId", JSON.stringify({ businessId: { id: BIZ } })]
  ])("400s and never sweeps for %s", async (_label, body) => {
    const res = await POST(makeRequest(body));
    expect(res.status).toBe(400);
    expect(processCampaignSweep).not.toHaveBeenCalled();
  });

  it.each([
    ["a truncated body carrying a businessId", '{"businessId": "abc'],
    ["an entirely unparseable body", "not json at all"],
    ["a non-object JSON body", "[1, 2]"],
    ["a JSON string body", '"hello"']
  ])("400s and never sweeps for %s", async (_label, body) => {
    const res = await POST(makeRequest(body));
    expect(res.status).toBe(400);
    expect(processCampaignSweep).not.toHaveBeenCalled();
  });
});
