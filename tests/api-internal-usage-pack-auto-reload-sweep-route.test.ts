import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cron-auth", () => ({
  assertCronAuth: vi.fn()
}));
vi.mock("@/lib/billing/auto-reload-sweep", () => ({
  sweepUsagePackAutoReloads: vi.fn()
}));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

import { POST } from "@/app/api/internal/usage-pack-auto-reload-sweep/route";
import { assertCronAuth } from "@/lib/cron-auth";
import { sweepUsagePackAutoReloads } from "@/lib/billing/auto-reload-sweep";

function request(): Request {
  return new Request("http://localhost/api/internal/usage-pack-auto-reload-sweep", {
    method: "POST",
    headers: { Authorization: "Bearer secret" }
  });
}

const clean = {
  scanned: 1,
  charged: 0,
  granted: 0,
  failed: 0,
  skipped: 1,
  errors: []
};

describe("api/internal/usage-pack-auto-reload-sweep", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(assertCronAuth).mockReturnValue(true);
    vi.mocked(sweepUsagePackAutoReloads).mockResolvedValue(clean);
  });

  it("returns the summary when every candidate succeeded", async () => {
    const res = await POST(request());
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.data.errors).toEqual([]);
  });

  it("fails the response when a candidate threw, so the watchdog sees a crash", async () => {
    vi.mocked(sweepUsagePackAutoReloads).mockResolvedValue({
      ...clean,
      errors: [
        {
          businessId: "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3",
          category: "sms",
          message: 'invalid input syntax for type bigint: "5.4"'
        }
      ]
    });
    const res = await POST(request());
    expect(res.status).toBe(500);
    const json = await res.json();
    expect(json.ok).toBe(false);
    expect(json.error.message).toContain("invalid input syntax for type bigint");
    expect(json.error.message).toContain("sms");
  });
});
