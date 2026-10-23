/**
 * POST /api/webhooks/ageless. The business id is in the query. The token
 * may be in the query, a bearer, or x-ageless-webhook-token.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/rate-limit", () => ({
  rateLimit: vi.fn(() => ({ success: true, limit: 120, remaining: 119, reset: 0 }))
}));
vi.mock("@/lib/ageless/webhook", () => ({ deliverAgelessWebhook: vi.fn() }));

import { POST } from "@/app/api/webhooks/ageless/route";
import { rateLimit } from "@/lib/rate-limit";
import { deliverAgelessWebhook } from "@/lib/ageless/webhook";
import { logger } from "@/lib/logger";

const BIZ = "22222222-2222-4222-8222-222222222222";

function post(url: string, body?: string, headers?: Record<string, string>) {
  return POST(new Request(url, { method: "POST", body, headers }));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(logger, "warn").mockImplementation(() => {});
  vi.mocked(rateLimit).mockReturnValue({ success: true, limit: 120, remaining: 119, reset: 0 });
  vi.mocked(deliverAgelessWebhook).mockResolvedValue({
    ok: true,
    filed: true,
    reason: null,
    contactId: "c1",
    flowEnqueued: 1,
    tierBlocked: false,
    flowError: null
  });
});

describe("POST /api/webhooks/ageless", () => {
  it("requires the business id before spending a rate-limit slot", async () => {
    const missing = await post("https://x/api/webhooks/ageless", "{}");
    expect(missing.status).toBe(401);
    expect((await missing.json()).error.message).toMatch(/Missing business/);
    const bad = await post("https://x/api/webhooks/ageless?business=nope", "{}");
    expect(bad.status).toBe(401);
    expect(rateLimit).not.toHaveBeenCalled();
  });

  it("returns 429 when the business is over the limit", async () => {
    vi.mocked(rateLimit).mockReturnValue({ success: false, limit: 120, remaining: 0, reset: 1 });
    const res = await post(`https://x/api/webhooks/ageless?business=${BIZ}`, "{}");
    expect(res.status).toBe(429);
    expect(rateLimit).toHaveBeenCalledWith(`ageless-webhook:${BIZ}`, { interval: 60_000, maxRequests: 120 });
    expect(deliverAgelessWebhook).not.toHaveBeenCalled();
  });

  it("rejects a huge body and a body that is not JSON", async () => {
    const huge = await post(`https://x/api/webhooks/ageless?business=${BIZ}`, "x".repeat(64 * 1024 + 1));
    expect(huge.status).toBe(413);
    const junk = await post(`https://x/api/webhooks/ageless?business=${BIZ}`, "{");
    expect(junk.status).toBe(400);
    expect((await junk.json()).error.message).toMatch(/JSON/);
    expect(deliverAgelessWebhook).not.toHaveBeenCalled();
  });

  it("passes the presented token and a parsed body", async () => {
    const res = await post(
      `https://x/api/webhooks/ageless?business=${BIZ}&token=secret`,
      JSON.stringify({ name: "Ada" })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, data: { filed: true, contactId: "c1" } });
    expect(deliverAgelessWebhook).toHaveBeenCalledWith({
      businessId: BIZ,
      presented: "secret",
      body: { name: "Ada" }
    });

    await post(`https://x/api/webhooks/ageless?business=${BIZ}`, "", {
      authorization: "Bearer from-header"
    });
    expect(deliverAgelessWebhook).toHaveBeenLastCalledWith({
      businessId: BIZ,
      presented: "from-header",
      body: null
    });

    await post(`https://x/api/webhooks/ageless?business=${BIZ}&token=aaa`, "{}", {
      "x-ageless-webhook-token": "bbb"
    });
    expect(deliverAgelessWebhook).toHaveBeenLastCalledWith(
      expect.objectContaining({ presented: "conflict", body: {} })
    );
  });

  it("maps a refused token to 401 and a bad lead to 400", async () => {
    vi.mocked(deliverAgelessWebhook).mockResolvedValueOnce({
      ok: false,
      http: 401,
      message: "Invalid webhook token"
    });
    const denied = await post(`https://x/api/webhooks/ageless?business=${BIZ}`, "{}");
    expect(denied.status).toBe(401);

    vi.mocked(deliverAgelessWebhook).mockResolvedValueOnce({
      ok: false,
      http: 400,
      message: "not_an_object"
    });
    const bad = await post(`https://x/api/webhooks/ageless?business=${BIZ}`, "{}");
    expect(bad.status).toBe(400);
    expect((await bad.json()).error.message).toBe("not_an_object");
  });

  it("logs a thrown delivery and still returns 500", async () => {
    vi.mocked(deliverAgelessWebhook).mockRejectedValueOnce(new Error("deliver"));
    const erred = await post(`https://x/api/webhooks/ageless?business=${BIZ}`, "{}");
    expect(erred.status).toBe(500);
    expect(logger.warn).toHaveBeenCalledWith("ageless webhook failed", { error: "deliver" });

    vi.mocked(deliverAgelessWebhook).mockRejectedValueOnce("boom");
    const stringErr = await post(`https://x/api/webhooks/ageless?business=${BIZ}`, "{}");
    expect(stringErr.status).toBe(500);
    expect(logger.warn).toHaveBeenCalledWith("ageless webhook failed", { error: "boom" });
  });
});
