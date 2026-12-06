import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cron-auth", () => ({
  assertCronAuth: vi.fn()
}));
vi.mock("@/lib/billing/auto-reload-sweep", () => ({
  reloadUsagePackNow: vi.fn()
}));

import { POST } from "@/app/api/internal/usage-pack-auto-reload-now/route";
import { assertCronAuth } from "@/lib/cron-auth";
import { reloadUsagePackNow } from "@/lib/billing/auto-reload-sweep";

const BIZ = "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3";
const ORIGINAL_RELOAD = process.env.VOICE_BRIDGE_SMS_RELOAD_SECRET;

function request(body: unknown, bearer = "secret"): Request {
  return new Request("http://localhost/api/internal/usage-pack-auto-reload-now", {
    method: "POST",
    headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body)
  });
}

describe("api/internal/usage-pack-auto-reload-now", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.VOICE_BRIDGE_SMS_RELOAD_SECRET;
    vi.mocked(assertCronAuth).mockReturnValue(true);
    vi.mocked(reloadUsagePackNow).mockResolvedValue({ outcome: "granted" });
  });

  afterEach(() => {
    if (ORIGINAL_RELOAD === undefined) delete process.env.VOICE_BRIDGE_SMS_RELOAD_SECRET;
    else process.env.VOICE_BRIDGE_SMS_RELOAD_SECRET = ORIGINAL_RELOAD;
  });

  it("rejects a bad cron bearer", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(false);
    const res = await POST(request({ businessId: BIZ }));
    expect(res.status).toBe(403);
    expect(reloadUsagePackNow).not.toHaveBeenCalled();
  });

  it("accepts the voice-bridge reload token when the cron bearer does not match", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(false);
    process.env.VOICE_BRIDGE_SMS_RELOAD_SECRET = "bridge-only-token";
    const ok = await POST(request({ businessId: BIZ, category: "sms" }, "bridge-only-token"));
    expect(ok.status).toBe(200);
    expect(reloadUsagePackNow).toHaveBeenCalledWith(BIZ);

    const wrong = await POST(request({ businessId: BIZ }, "other-token"));
    expect(wrong.status).toBe(403);
    const voice = await POST(request({ businessId: BIZ, category: "voice" }, "bridge-only-token"));
    expect(voice.status).toBe(400);
    expect(reloadUsagePackNow).toHaveBeenCalledTimes(1);
  });

  it("rejects a body that is not JSON or has no business id", async () => {
    const bad = await POST(request("not-json"));
    expect(bad.status).toBe(400);
    const missing = await POST(request({ category: "sms" }));
    expect(missing.status).toBe(400);
    const wrong = await POST(request({ businessId: BIZ, category: "voice" }));
    expect(wrong.status).toBe(400);
    expect(reloadUsagePackNow).not.toHaveBeenCalled();
  });

  it("reloads SMS for the business and returns the outcome", async () => {
    const res = await POST(request({ businessId: BIZ, category: "sms" }));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true, data: { outcome: "granted" } });
    expect(reloadUsagePackNow).toHaveBeenCalledWith(BIZ);
  });

  it("defaults the category to SMS when it is omitted", async () => {
    const res = await POST(request({ businessId: BIZ }));
    expect(res.status).toBe(200);
    expect(reloadUsagePackNow).toHaveBeenCalledWith(BIZ);
  });
});
