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
  // eq returns itself as well as order: the resume query chains two
  // eq filters (sweep, then ok), so a single-filter chain would throw.
  const eq = vi.fn();
  eq.mockReturnValue({ eq, order });
  const select = vi.fn().mockReturnValue({ eq });
  const from = vi.fn().mockReturnValue({ select });
  vi.mocked(createSupabaseServiceClient).mockResolvedValue({ from } as never);
  return { from, select, eq, order, limit };
}

type SweepRunRow = {
  sweep: string;
  ok: boolean;
  summary: Record<string, unknown>;
  errors: string[];
  started_at: string;
  finished_at: string;
};

/**
 * A fake cron_sweep_runs table that applies eq/order/limit the way
 * PostgREST would, so the resume query can be tested against the rows
 * a real run leaves behind instead of a single canned row.
 */
function mockSweepTable(rows: SweepRunRow[]) {
  let working = [...rows];
  const limit = vi.fn().mockImplementation((n: number) => {
    const page = working.slice(0, n);
    return Promise.resolve({
      data: page.map((row) => ({ summary: row.summary })),
      error: null
    });
  });
  const order = vi.fn().mockImplementation((column: string, options: { ascending: boolean }) => {
    const direction = options.ascending ? 1 : -1;
    working = [...working].sort((a, b) => {
      const left = String(a[column as keyof SweepRunRow]);
      const right = String(b[column as keyof SweepRunRow]);
      return left < right ? -direction : left > right ? direction : 0;
    });
    return { limit };
  });
  const eq = vi.fn().mockImplementation((column: string, value: unknown) => {
    working = working.filter((row) => (row as Record<string, unknown>)[column] === value);
    return { eq, order };
  });
  const select = vi.fn().mockReturnValue({ eq });
  const from = vi.fn().mockReturnValue({ select });
  vi.mocked(createSupabaseServiceClient).mockResolvedValue({ from } as never);
  return { from, select, eq, order, limit };
}

describe("POST /api/internal/knowledge-contradiction-sweep", () => {
  beforeEach(() => {
    process.env.KNOWLEDGE_CONTRADICTION_ALERTS_ENABLED = "true"; // pragma: allowlist secret
  });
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
    expect(vi.mocked(scanAllBusinesses)).toHaveBeenCalledWith(expect.objectContaining({ resumeFrom: null }));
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
    expect(vi.mocked(scanAllBusinesses)).toHaveBeenCalledWith(expect.objectContaining({ resumeFrom: "biz-d" }));
  });

  it("skips the current run's own start row when reading the resume position", async () => {
    // Round 31 (Bugbot 4738186388): withSweepRun inserts the current
    // run's start row (ok false, empty summary, finished_at equal to
    // started_at) before runSweep, and readSweepResume ordered by
    // finished_at desc and took the first row, which is the start row,
    // so resumeFrom was always null and leftover tenants were never
    // picked up. On the parent head the sweep starts at the top.
    vi.mocked(assertCronAuth).mockReturnValue(true);
    const resumeFrom = "11111111-1111-4111-8111-111111111111";
    mockSweepTable([
      {
        sweep: "knowledge-contradiction-sweep",
        ok: true,
        summary: { partial: true, unscanned: ["biz-z"], resumeFrom },
        errors: [],
        started_at: "2026-11-30T10:00:00.000Z",
        finished_at: "2026-11-30T10:01:00.000Z"
      },
      {
        sweep: "knowledge-contradiction-sweep",
        ok: false,
        summary: {},
        errors: ["run started; no finish recorded (killed before the finish write)"],
        started_at: "2026-11-30T11:00:00.000Z",
        finished_at: "2026-11-30T11:00:00.000Z"
      }
    ]);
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
    expect(vi.mocked(scanAllBusinesses)).toHaveBeenCalledWith(expect.objectContaining({ resumeFrom }));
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
    expect(vi.mocked(scanAllBusinesses)).toHaveBeenCalledWith(expect.objectContaining({ resumeFrom: null }));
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
    expect(vi.mocked(scanAllBusinesses)).toHaveBeenCalledWith(expect.objectContaining({ resumeFrom: null }));
  });

  it("returns 500 when the sweep throws", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(true);
    vi.mocked(scanAllBusinesses).mockRejectedValue(new Error("db down"));

    const res = await POST(request());

    expect(res.status).toBe(500);
  });
});
