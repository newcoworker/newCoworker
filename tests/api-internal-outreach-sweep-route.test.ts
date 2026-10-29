import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cron-auth", () => ({
  assertCronAuth: vi.fn()
}));
vi.mock("@/lib/outreach/sweep", () => ({
  processOutreachSweep: vi.fn()
}));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

import { POST } from "@/app/api/internal/outreach-sweep/route";
import { assertCronAuth } from "@/lib/cron-auth";
import { processOutreachSweep } from "@/lib/outreach/sweep";

const SWEEP_RESULT = {
  businesses: 0,
  discovered: 0,
  drafted: 0,
  sent: 0,
  nudged: 0,
  skipped: 0,
  notes: [],
  errors: []
};

function makeRequest(body?: string): Request {
  return new Request("http://localhost/api/internal/outreach-sweep", {
    method: "POST",
    headers: { Authorization: "Bearer <redacted>" },
    ...(body === undefined ? {} : { body })
  });
}

describe("api/internal/outreach-sweep route: businessId scope", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(assertCronAuth).mockReturnValue(true);
    vi.mocked(processOutreachSweep).mockResolvedValue(SWEEP_RESULT);
  });

  it("rejects bad cron bearers before reading the body", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(false);
    const res = await POST(makeRequest("{not json"));
    expect(res.status).toBe(403);
    expect(processOutreachSweep).not.toHaveBeenCalled();
  });

  it("runs the full-fleet pass when the body is absent", async () => {
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(processOutreachSweep).toHaveBeenCalledWith({ businessId: undefined });
  });

  it("runs the full-fleet pass for an empty body and for {}", async () => {
    const empty = await POST(makeRequest(""));
    expect(empty.status).toBe(200);
    const bare = await POST(makeRequest("{}"));
    expect(bare.status).toBe(200);
    expect(processOutreachSweep).toHaveBeenCalledWith({ businessId: undefined });
  });

  it("scopes the pass to one business when businessId is set", async () => {
    const res = await POST(makeRequest(JSON.stringify({ businessId: "biz-1" })));
    expect(res.status).toBe(200);
    expect(processOutreachSweep).toHaveBeenCalledWith({ businessId: "biz-1" });
  });

  it("trims a padded businessId instead of rejecting it", async () => {
    const res = await POST(makeRequest(JSON.stringify({ businessId: "  biz-1  " })));
    expect(res.status).toBe(200);
    expect(processOutreachSweep).toHaveBeenCalledWith({ businessId: "biz-1" });
  });

  it.each([
    ["malformed JSON", "{not json"],
    ["a JSON array body", "[1, 2]"],
    ["a JSON string body", '"biz-1"'],
    ["a JSON null body", "null"],
    ["a numeric businessId", JSON.stringify({ businessId: 42 })],
    ["a null businessId", JSON.stringify({ businessId: null })],
    ["an empty businessId", JSON.stringify({ businessId: "" })],
    ["a whitespace-only businessId", JSON.stringify({ businessId: "   " })],
    ["a misspelled snake_case business_id key", JSON.stringify({ business_id: "biz-1" })]
  ])("returns 400 and never sweeps for %s", async (_label, body) => {
    const res = await POST(makeRequest(body));
    expect(res.status).toBe(400);
    expect(processOutreachSweep).not.toHaveBeenCalled();
  });
});
