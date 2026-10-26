import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cron-auth", () => ({
  assertCronAuth: vi.fn()
}));
vi.mock("@/lib/sms/owner-manual-correction", () => ({
  applyOwnerCorrectionEffects: vi.fn()
}));

import { POST } from "@/app/api/internal/owner-manual-correction/route";
import { assertCronAuth } from "@/lib/cron-auth";
import { applyOwnerCorrectionEffects } from "@/lib/sms/owner-manual-correction";

const BIZ = "11111111-1111-4111-8111-111111111111";

function request(body?: unknown): Request {
  return new Request("https://example.com/api/internal/owner-manual-correction", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? "not-json" : JSON.stringify(body)
  });
}

describe("POST /api/internal/owner-manual-correction", () => {
  beforeEach(() => {
    vi.mocked(assertCronAuth).mockReset();
    vi.mocked(applyOwnerCorrectionEffects).mockReset();
  });

  it("rejects a request without the cron bearer", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(false);
    const res = await POST(request({ businessId: BIZ, toE164: "+15550001111", text: "wrong" }));
    expect(res.status).toBe(403);
    expect(applyOwnerCorrectionEffects).not.toHaveBeenCalled();
  });

  it("rejects a body that is not the expected shape", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(true);
    const res = await POST(request({ businessId: "nope" }));
    expect(res.status).toBe(400);
  });

  it("records the correction and returns the result", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(true);
    vi.mocked(applyOwnerCorrectionEffects).mockResolvedValue({ noted: true, proposed: true });
    const res = await POST(
      request({ businessId: BIZ, toE164: "+15550001111", text: "Actually it is $100 a week" })
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; data: { noted: boolean; proposed: boolean } };
    expect(json.ok).toBe(true);
    expect(json.data).toEqual({ noted: true, proposed: true });
  });
});
