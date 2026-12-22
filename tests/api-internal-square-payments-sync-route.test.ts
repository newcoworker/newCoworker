/**
 * Internal Square payments sync route: cron bearer gate, summary, and
 * failure envelope. The sweep itself is covered in
 * tests/square-payments-sync.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cron-auth", () => ({
  assertCronAuth: vi.fn()
}));
vi.mock("@/lib/cron/sweep-run", () => ({
  withSweepRun: (_sweep: string, handler: (req: Request) => Promise<Response>) => handler
}));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));
vi.mock("@/lib/square/payments-sync", () => ({
  runSquarePaymentsSync: vi.fn()
}));

import { assertCronAuth } from "@/lib/cron-auth";
import { runSquarePaymentsSync } from "@/lib/square/payments-sync";
import { POST } from "@/app/api/internal/square-payments-sync/route";

const request = () =>
  new Request("https://example.com/api/internal/square-payments-sync", { method: "POST" });

beforeEach(() => {
  vi.clearAllMocks();
});

describe("POST /api/internal/square-payments-sync", () => {
  it("rejects a bad cron bearer", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(false);
    const res = await POST(request());
    expect(res.status).toBe(403);
    expect(runSquarePaymentsSync).not.toHaveBeenCalled();
  });

  it("runs the sweep and returns its summary", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(true);
    vi.mocked(runSquarePaymentsSync).mockResolvedValue({
      connections: 1,
      synced: 1,
      partial: 0,
      insufficientScopes: 0,
      failed: 0,
      payments: 3
    });
    const res = await POST(request());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Record<string, unknown> };
    expect(body.data).toMatchObject({ connections: 1, synced: 1, payments: 3 });
  });

  it("returns 500 when the sweep throws", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(true);
    vi.mocked(runSquarePaymentsSync).mockRejectedValue(new Error("db down"));
    const res = await POST(request());
    expect(res.status).toBe(500);
  });

  it("returns 500 for a non-Error throw", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(true);
    vi.mocked(runSquarePaymentsSync).mockRejectedValue("string failure");
    const res = await POST(request());
    expect(res.status).toBe(500);
  });
});
