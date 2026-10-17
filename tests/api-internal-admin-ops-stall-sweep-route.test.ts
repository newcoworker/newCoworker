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
vi.mock("@/lib/admin/ops-jobs", () => ({
  listRunningAdminOpsJobs: vi.fn(),
  recordAdminOpsStallKick: vi.fn(),
  markAdminOpsStallAlerted: vi.fn()
}));
vi.mock("@/lib/admin/ops-kick", () => ({
  kickAdminOpsWorker: vi.fn()
}));
vi.mock("@/lib/email/ops-notify", () => ({
  sendOpsAdminOpsStallEmail: vi.fn()
}));

import { POST } from "@/app/api/internal/admin-ops-stall-sweep/route";
import { assertCronAuth } from "@/lib/cron-auth";
import { logger } from "@/lib/logger";
import {
  listRunningAdminOpsJobs,
  markAdminOpsStallAlerted,
  recordAdminOpsStallKick
} from "@/lib/admin/ops-jobs";
import { kickAdminOpsWorker } from "@/lib/admin/ops-kick";
import { sendOpsAdminOpsStallEmail } from "@/lib/email/ops-notify";

const request = () =>
  new Request("https://example.com/api/internal/admin-ops-stall-sweep", { method: "POST" });

const stalled = {
  id: "784a7af5-0000-4000-8000-000000000001",
  kind: "redeploy_deploy_client",
  stepIndex: 4,
  stepTotal: 6,
  stallKicks: 3,
  stallAlertedAt: null,
  businessId: "11111111-1111-4111-8111-111111111111",
  updatedAt: "2020-01-01T00:00:00.000Z",
  leaseUntil: null,
  status: "running"
};

describe("POST /api/internal/admin-ops-stall-sweep", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(assertCronAuth).mockReturnValue(true);
    vi.mocked(listRunningAdminOpsJobs).mockResolvedValue([]);
    vi.mocked(recordAdminOpsStallKick).mockResolvedValue(1);
    vi.mocked(kickAdminOpsWorker).mockResolvedValue({ ok: true });
    vi.mocked(sendOpsAdminOpsStallEmail).mockResolvedValue(true);
    vi.mocked(markAdminOpsStallAlerted).mockResolvedValue(undefined);
  });

  it("rejects a request without the cron bearer", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(false);
    const res = await POST(request());
    expect(res.status).toBe(403);
    expect(listRunningAdminOpsJobs).not.toHaveBeenCalled();
  });

  it("kicks a quiet running job and alerts when the counter passes the limit", async () => {
    vi.mocked(listRunningAdminOpsJobs).mockResolvedValue([stalled]);
    vi.mocked(recordAdminOpsStallKick).mockResolvedValue(4);
    const res = await POST(request());
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.sweep).toBe("admin-ops-stall-sweep");
    expect(body.data.kicked).toBe(1);
    expect(body.data.alerted).toBe(1);
    expect(body.data.errors).toEqual([
      `${stalled.id} redeploy_deploy_client re-kicked 4 times at step 4/6`
    ]);
    expect(recordAdminOpsStallKick).toHaveBeenCalledWith(
      stalled.id,
      3,
      stalled.updatedAt,
      expect.any(Date)
    );
    expect(kickAdminOpsWorker).toHaveBeenCalledWith(stalled.id);
    expect(sendOpsAdminOpsStallEmail).toHaveBeenCalledWith({
      jobId: stalled.id,
      kind: stalled.kind,
      stepIndex: 4,
      stepTotal: 6,
      stallKicks: 4,
      businessId: stalled.businessId
    });
    expect(markAdminOpsStallAlerted).toHaveBeenCalledWith(stalled.id, expect.any(String));
    expect(logger.info).toHaveBeenCalledWith(
      "admin-ops-stall-sweep: summary",
      expect.objectContaining({ considered: 1, kicked: 1, alerted: 1 })
    );
  });

  it("reports a refused kick without running the step", async () => {
    vi.mocked(listRunningAdminOpsJobs).mockResolvedValue([{ ...stalled, stallKicks: 0 }]);
    vi.mocked(kickAdminOpsWorker).mockResolvedValue({ ok: false, skipped: "worker returned 500" });
    const res = await POST(request());
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.kicked).toBe(0);
    expect(body.data.errors).toEqual([`${stalled.id} kick failed: worker returned 500`]);
    expect(sendOpsAdminOpsStallEmail).not.toHaveBeenCalled();
  });

  it("returns 500 when the list throws", async () => {
    vi.mocked(listRunningAdminOpsJobs).mockRejectedValueOnce(new Error("db down"));
    const res = await POST(request());
    expect(res.status).toBe(500);
    expect(logger.error).toHaveBeenCalledWith("admin-ops-stall-sweep: failed", { error: "db down" });

    vi.mocked(listRunningAdminOpsJobs).mockRejectedValueOnce("list string");
    const again = await POST(request());
    expect(again.status).toBe(500);
    expect(logger.error).toHaveBeenCalledWith("admin-ops-stall-sweep: failed", { error: "list string" });
  });
});
