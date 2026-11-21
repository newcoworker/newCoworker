import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cron-auth", () => ({
  assertCronAuth: vi.fn()
}));
vi.mock("@/lib/knowledge-contradictions/scan", () => ({
  scanAllBusinesses: vi.fn()
}));
vi.mock("@/lib/cron/sweep-run", () => ({
  withSweepRun: (_sweep: string, handler: (req: Request) => Promise<Response>) => handler
}));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

import { POST } from "@/app/api/internal/knowledge-contradiction-sweep/route";
import { assertCronAuth } from "@/lib/cron-auth";
import { scanAllBusinesses } from "@/lib/knowledge-contradictions/scan";

const request = () =>
  new Request("https://example.com/api/internal/knowledge-contradiction-sweep", { method: "POST" });

describe("POST /api/internal/knowledge-contradiction-sweep", () => {
  beforeEach(() => {
    vi.mocked(assertCronAuth).mockReset();
    vi.mocked(scanAllBusinesses).mockReset();
  });

  it("rejects a request without the cron bearer", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(false);

    const res = await POST(request());

    expect(res.status).toBe(403);
    expect(scanAllBusinesses).not.toHaveBeenCalled();
  });

  it("runs the sweep and returns its result", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(true);
    vi.mocked(scanAllBusinesses).mockResolvedValue({
      scanned: 3,
      newConflicts: 1,
      deduped: 0,
      alertsSent: 1,
      errors: []
    });

    const res = await POST(request());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.scanned).toBe(3);
    expect(body.data.newConflicts).toBe(1);
    expect(typeof body.data.durationMs).toBe("number");
  });

  it("returns 500 when the sweep throws", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(true);
    vi.mocked(scanAllBusinesses).mockRejectedValue(new Error("db down"));

    const res = await POST(request());

    expect(res.status).toBe(500);
  });
});
