import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cron-auth", () => ({ assertCronAuth: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/inbound-intent/classify", () => ({ classifyInboundIntent: vi.fn() }));

import { POST } from "@/app/api/internal/inbound-intent/route";
import { assertCronAuth } from "@/lib/cron-auth";
import { classifyInboundIntent } from "@/lib/inbound-intent/classify";

const BIZ = "11111111-1111-4111-8111-111111111111";

const DANIEL_TEXT =
  "Good morning Amy yeah you can call anytime. I really don't care but I'm not gonna talk to AI " +
  "and I'm not going to coordinate things through a machine either. " +
  "Call me as a real person or don't call me at all.";

function req(body: unknown) {
  return new Request("http://localhost/api/internal/inbound-intent", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
}

describe("api/internal/inbound-intent route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(assertCronAuth).mockReturnValue(true);
  });

  it("403 when the cron bearer does not authorize", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(false);
    const res = await POST(req({ businessId: BIZ, text: "Stop." }));
    expect(res.status).toBe(403);
    expect(classifyInboundIntent).not.toHaveBeenCalled();
  });

  it("400 on a malformed body", async () => {
    expect((await POST(req({ businessId: "kyp", text: "hi" }))).status).toBe(400);
    expect((await POST(req({ businessId: BIZ }))).status).toBe(400);
    expect(classifyInboundIntent).not.toHaveBeenCalled();
  });

  it("answers a bare STOP from the fast path without a model call (Hannah)", async () => {
    const res = await POST(req({ businessId: BIZ, text: "Stop. " }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.data).toEqual({
      intent: "opt_out",
      action: "opt_out",
      confidence: 1,
      quote: "Stop.",
      source: "carrier_keyword"
    });
    expect(classifyInboundIntent).not.toHaveBeenCalled();
  });

  it("returns the classifier verdict for a regex explicit stop (Daniel)", async () => {
    vi.mocked(classifyInboundIntent).mockResolvedValue({
      ok: true,
      decision: {
        intent: "wants_human",
        confidence: 0.9,
        quote: "Call me as a real person or don't call me at all."
      }
    });
    const res = await POST(req({ businessId: BIZ, text: DANIEL_TEXT }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.data).toEqual({
      intent: "wants_human",
      action: "wants_human",
      confidence: 0.9,
      quote: "Call me as a real person or don't call me at all.",
      source: "classifier"
    });
    expect(classifyInboundIntent).toHaveBeenCalledWith({ text: DANIEL_TEXT, businessId: BIZ });
  });

  it("maps needs_review to intent other while keeping the action, so callers never opt out on it", async () => {
    vi.mocked(classifyInboundIntent).mockResolvedValue({
      ok: false,
      reason: "model_failed"
    });
    const res = await POST(req({ businessId: BIZ, text: DANIEL_TEXT }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.data.intent).toBe("other");
    expect(body.data.action).toBe("needs_review");
    expect(body.data.confidence).toBe(0);
  });

  it("settles a plain text as other when the model fails with no human preference", async () => {
    vi.mocked(classifyInboundIntent).mockResolvedValue({
      ok: false,
      reason: "model_failed"
    });
    const res = await POST(req({ businessId: BIZ, text: "Running ads now zero anything from them" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.data.intent).toBe("other");
    expect(body.data.action).toBe("other");
  });
});
