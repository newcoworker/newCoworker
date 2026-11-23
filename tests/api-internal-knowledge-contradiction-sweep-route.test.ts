import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cron-auth", () => ({
  assertCronAuth: vi.fn()
}));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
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
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { scanAllBusinesses } from "@/lib/knowledge-contradictions/scan";

const request = () =>
  new Request("https://example.com/api/internal/knowledge-contradiction-sweep", { method: "POST" });

/** Fake PostgREST chain for the last cron_sweep_runs row. */
function mockSupabase(summary: unknown, error: { message: string } | null = null) {
  const limit = vi.fn().mockResolvedValue({
    data: summary === undefined ? [] : [{ summary }],
    error
  });
  const order = vi.fn().mockReturnValue({ limit });
  const eq = vi.fn().mockReturnValue({ order });
  const select = vi.fn().mockReturnValue({ eq });
  const from = vi.fn().mockReturnValue({ select });
  vi.mocked(createSupabaseServiceClient).mockResolvedValue({ from } as never);
  return { from, select, eq, order, limit };
}

describe("POST /api/internal/knowledge-contradiction-sweep", () => {
  beforeEach(() => {
    vi.mocked(assertCronAuth).mockReset();
    vi.mocked(scanAllBusinesses).mockReset();
    vi.mocked(createSupabaseServiceClient).mockReset();
    // No previous run by default: the sweep starts at the top.
    mockSupabase(undefined);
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
      errors: [],
      partial: false,
      unscanned: [],
      resumeFrom: null
    });

    const res = await POST(request());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.scanned).toBe(3);
    expect(body.data.newConflicts).toBe(1);
    expect(typeof body.data.durationMs).toBe("number");
    expect(vi.mocked(scanAllBusinesses)).toHaveBeenCalledWith({ resumeFrom: null });
  });

  it("resumes from the previous partial run's position", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(true);
    mockSupabase({ partial: true, unscanned: ["biz-d", "biz-e"], resumeFrom: "biz-d" });
    vi.mocked(scanAllBusinesses).mockResolvedValue({
      scanned: 2,
      newConflicts: 0,
      deduped: 0,
      alertsSent: 0,
      errors: [],
      partial: false,
      unscanned: [],
      resumeFrom: null
    });

    const res = await POST(request());

    expect(res.status).toBe(200);
    expect(vi.mocked(scanAllBusinesses)).toHaveBeenCalledWith({ resumeFrom: "biz-d" });
  });

  it("starts at the top when the last run completed fully", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(true);
    mockSupabase({ partial: false, unscanned: [], resumeFrom: null });
    vi.mocked(scanAllBusinesses).mockResolvedValue({
      scanned: 3,
      newConflicts: 0,
      deduped: 0,
      alertsSent: 0,
      errors: [],
      partial: false,
      unscanned: [],
      resumeFrom: null
    });

    const res = await POST(request());

    expect(res.status).toBe(200);
    expect(vi.mocked(scanAllBusinesses)).toHaveBeenCalledWith({ resumeFrom: null });
  });

  it("starts at the top when the resume read fails, and still runs the sweep", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(true);
    mockSupabase(undefined, { message: "db down" });
    vi.mocked(scanAllBusinesses).mockResolvedValue({
      scanned: 3,
      newConflicts: 0,
      deduped: 0,
      alertsSent: 0,
      errors: [],
      partial: false,
      unscanned: [],
      resumeFrom: null
    });

    const res = await POST(request());

    expect(res.status).toBe(200);
    expect(vi.mocked(scanAllBusinesses)).toHaveBeenCalledWith({ resumeFrom: null });
  });

  it("returns 500 when the sweep throws", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(true);
    vi.mocked(scanAllBusinesses).mockRejectedValue(new Error("db down"));

    const res = await POST(request());

    expect(res.status).toBe(500);
  });
});
