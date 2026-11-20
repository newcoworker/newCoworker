import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cron-auth", () => ({
  assertCronAuth: vi.fn()
}));
vi.mock("@/lib/cron/sweep-run", () => ({
  withSweepRun: (_sweep: string, handler: (req: Request) => Promise<Response>) => handler
}));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));
vi.mock("@/lib/ai-flows/queue-health", () => ({
  sweepQueueHealth: vi.fn()
}));
vi.mock("@/lib/ai-flows/sms-trigger-health", () => ({
  sweepSmsTriggerHealth: vi.fn()
}));

import { POST } from "@/app/api/internal/aiflow-queue-health/route";
import { assertCronAuth } from "@/lib/cron-auth";
import { logger } from "@/lib/logger";
import { sweepQueueHealth } from "@/lib/ai-flows/queue-health";
import { sweepSmsTriggerHealth } from "@/lib/ai-flows/sms-trigger-health";

const request = () =>
  new Request("https://example.com/api/internal/aiflow-queue-health", { method: "POST" });

const EMPTY = {
  stuck: 0,
  queueAlerted: 0,
  queueCleared: 0,
  queuePending: 0,
  queueRecheckSkipped: 0,
  queueSuppressed: 0,
  queueLeaseSkipped: 0,
  calendarBursts: 0,
  calendarAlerted: 0,
  calendarCleared: 0,
  queueEscalated: 0,
  calendarEscalated: 0,
  errors: [] as string[]
};

const EMPTY_SMS = {
  flowsChecked: 0,
  missed: 0,
  pending: 0,
  alerted: 0,
  cleared: 0,
  escalated: 0,
  leaseSkipped: 0,
  truncated: false,
  errors: [] as string[]
};

describe("POST /api/internal/aiflow-queue-health", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(assertCronAuth).mockReturnValue(true);
    vi.mocked(sweepQueueHealth).mockResolvedValue(EMPTY);
    vi.mocked(sweepSmsTriggerHealth).mockResolvedValue(EMPTY_SMS);
  });

  it("rejects a request without the cron bearer", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(false);
    const res = await POST(request());
    expect(res.status).toBe(403);
    expect(sweepQueueHealth).not.toHaveBeenCalled();
    expect(sweepSmsTriggerHealth).not.toHaveBeenCalled();
  });

  it("returns the sweep summary", async () => {
    vi.mocked(sweepQueueHealth).mockResolvedValue({ ...EMPTY, queueAlerted: 1, stuck: 1 });
    const res = await POST(request());
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.sweep).toBe("aiflow-queue-health");
    expect(body.data.queueAlerted).toBe(1);
    expect(body.data.smsTriggerHealth).toEqual(EMPTY_SMS);
    expect(logger.info).toHaveBeenCalledWith(
      "aiflow-queue-health: summary",
      expect.objectContaining({ queueAlerted: 1, stuck: 1, smsMissed: 0 })
    );
  });

  it("runs the sibling SMS-trigger sweep and merges its summary", async () => {
    vi.mocked(sweepSmsTriggerHealth).mockResolvedValue({ ...EMPTY_SMS, missed: 1, pending: 1 });
    const res = await POST(request());
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(sweepSmsTriggerHealth).toHaveBeenCalledTimes(1);
    expect(body.data.smsTriggerHealth.missed).toBe(1);
    expect(logger.info).toHaveBeenCalledWith(
      "aiflow-queue-health: summary",
      expect.objectContaining({ smsMissed: 1, smsPending: 1 })
    );
  });

  it("returns 500 when the sweep throws, including a non-Error throw", async () => {
    vi.mocked(sweepQueueHealth).mockRejectedValueOnce(new Error("db down"));
    const failed = await POST(request());
    expect(failed.status).toBe(500);
    expect(logger.error).toHaveBeenCalledWith("aiflow-queue-health: failed", { error: "db down" });
    vi.mocked(sweepQueueHealth).mockRejectedValueOnce("nope");
    const stringFailed = await POST(request());
    expect(stringFailed.status).toBe(500);
    expect(logger.error).toHaveBeenCalledWith("aiflow-queue-health: failed", { error: "nope" });
  });
});
