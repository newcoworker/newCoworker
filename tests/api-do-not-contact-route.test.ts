/**
 * POST /api/internal/do-not-contact: the spokenQuote the sweep attaches to
 * a deterministic spoken opt-out must reach reviewDoNotContact untouched,
 * so the review applies the flag and alerts the owner with no model call.
 * A body without one behaves exactly as before.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cron-auth", () => ({ assertCronAuth: vi.fn(() => true) }));
vi.mock("@/lib/do-not-contact/review", () => ({
  reviewDoNotContact: vi.fn(async () => ({ flagged: true, terminal: true, reason: "flagged" }))
}));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

import { POST } from "@/app/api/internal/do-not-contact/route";
import { reviewDoNotContact } from "@/lib/do-not-contact/review";

const BIZ = "11111111-1111-4111-8111-111111111111";

function request(body: Record<string, unknown>): Request {
  return new Request("http://localhost/api/internal/do-not-contact", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer secret" },
    body: JSON.stringify(body)
  });
}

describe("POST /api/internal/do-not-contact", () => {
  it("passes a spoken quote through to the review", async () => {
    const res = await POST(
      request({
        source: "voice_call",
        businessId: BIZ,
        callerE164: "+13025659889",
        transcriptId: "22222222-2222-4222-8222-222222222222",
        text: "I didn't already sold it. Cancel, please.",
        spokenQuote: "I didn't already sold it. Cancel, please."
      })
    );
    expect(res.status).toBe(200);
    expect(vi.mocked(reviewDoNotContact)).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "voice_call",
        spokenQuote: "I didn't already sold it. Cancel, please."
      })
    );
    const json = (await res.json()) as { ok?: unknown; data?: unknown };
    expect(json.ok).toBe(true);
    expect(json.data).toEqual({ flagged: true, terminal: true, reason: "flagged" });
  });

  it("passes no spoken quote when the sweep sends none", async () => {
    const res = await POST(
      request({
        source: "voice_call",
        businessId: BIZ,
        callerE164: "+13025659889",
        transcriptId: "22222222-2222-4222-8222-222222222222",
        text: "I have a question about the listing"
      })
    );
    expect(res.status).toBe(200);
    expect(vi.mocked(reviewDoNotContact)).toHaveBeenCalledWith(
      expect.objectContaining({ source: "voice_call", spokenQuote: undefined })
    );
  });
});
