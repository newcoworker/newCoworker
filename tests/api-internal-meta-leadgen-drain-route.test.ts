/**
 * POST /api/internal/meta-leadgen-drain: cron bearer, then one drain tick.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const assertCronAuthSpy = vi.fn();
vi.mock("@/lib/cron-auth", () => ({
  assertCronAuth: (...args: unknown[]) => assertCronAuthSpy(...args)
}));

const drainSpy = vi.fn();
vi.mock("@/lib/meta/leadgen-inbox", () => ({
  drainMetaLeadgenInbox: (...args: unknown[]) => drainSpy(...args)
}));

vi.mock("@/lib/cron/sweep-run", () => ({
  withSweepRun: (_name: string, handler: (req: Request) => Promise<Response>) => handler
}));

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

import { POST } from "@/app/api/internal/meta-leadgen-drain/route";
import { logger } from "@/lib/logger";

function makeRequest() {
  return new Request("http://localhost/api/internal/meta-leadgen-drain", {
    method: "POST",
    headers: { Authorization: "Bearer secret" }
  });
}

const EMPTY = {
  claimed: 0,
  processed: 0,
  deferred: 0,
  failed: 0,
  held: 0,
  errors: []
};

beforeEach(() => {
  assertCronAuthSpy.mockReset().mockReturnValue(true);
  drainSpy.mockReset().mockResolvedValue(EMPTY);
  vi.mocked(logger.info).mockClear();
});

describe("POST /api/internal/meta-leadgen-drain", () => {
  it("returns 403 when the cron bearer is wrong", async () => {
    assertCronAuthSpy.mockReturnValue(false);
    const res = await POST(makeRequest());
    expect(res.status).toBe(403);
    expect(drainSpy).not.toHaveBeenCalled();
  });

  it("returns the drain summary", async () => {
    drainSpy.mockResolvedValue({ ...EMPTY, claimed: 2, processed: 1, deferred: 1 });
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.claimed).toBe(2);
    expect(body.data.processed).toBe(1);
    expect(typeof body.data.durationMs).toBe("number");
    expect(logger.info).toHaveBeenCalled();
  });

  it("stays quiet when the inbox had nothing due", async () => {
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(logger.info).not.toHaveBeenCalled();
  });
});
