import { describe, expect, it, vi } from "vitest";
import { sweepStalledAdminOps } from "@/lib/admin/ops-stall";

const NOW = new Date("2026-10-17T12:00:00.000Z");
const STALE = "2026-10-17T11:58:00.000Z";
const FRESH = "2026-10-17T11:58:00.001Z";

type Job = {
  id: string;
  kind: string;
  stepIndex: number;
  stepTotal: number;
  stallKicks: number;
  stallAlertedAt: string | null;
  businessId: string | null;
  updatedAt: string;
  leaseUntil: string | null;
  status: string;
};

function job(overrides: Partial<Job> & { id: string }): Job {
  return {
    kind: "redeploy_deploy_client",
    stepIndex: 4,
    stepTotal: 6,
    stallKicks: 0,
    stallAlertedAt: null,
    businessId: null,
    updatedAt: STALE,
    leaseUntil: null,
    status: "running",
    ...overrides
  };
}

function deps(rows: Job[]) {
  return {
    now: () => NOW,
    listRunning: vi.fn(async () => rows),
    recordStallKick: vi.fn(async (_row: Job, _now: Date) => 1 as number | null),
    kick: vi.fn(async () => ({ ok: true, detail: "" })),
    alert: vi.fn(async () => true),
    markAlerted: vi.fn(async () => undefined)
  };
}

describe("sweepStalledAdminOps", () => {
  it("returns an empty result when nothing is running", async () => {
    const io = deps([]);
    const result = await sweepStalledAdminOps(io);
    expect(result).toEqual({ considered: 0, kicked: 0, skipped: 0, alerted: 0, errors: [] });
    expect(io.recordStallKick).not.toHaveBeenCalled();
  });

  it("kicks only a running job with a free lease that has been quiet for two minutes", async () => {
    const stalled = job({ id: "stale-free" });
    const expired = job({ id: "stale-expired", leaseUntil: "2026-10-17T11:59:59.999Z" });
    const io = deps([
      job({ id: "queued", status: "queued" }),
      job({ id: "bad-lease", leaseUntil: "not-a-date" }),
      job({ id: "held", leaseUntil: NOW.toISOString() }),
      job({ id: "future", leaseUntil: "2026-10-17T12:30:00.000Z" }),
      job({ id: "bad-updated", updatedAt: "" }),
      job({ id: "fresh", updatedAt: FRESH }),
      stalled,
      expired
    ]);
    io.recordStallKick.mockImplementation(async (row: Job) => (row.id === "stale-expired" ? null : 1));
    const result = await sweepStalledAdminOps(io);
    expect(result.considered).toBe(2);
    expect(result.kicked).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.alerted).toBe(0);
    expect(result.errors).toEqual([]);
    expect(io.kick).toHaveBeenCalledTimes(1);
    expect(io.kick).toHaveBeenCalledWith("stale-free");
    expect(io.alert).not.toHaveBeenCalled();
    expect(io.recordStallKick).toHaveBeenCalledWith(stalled, NOW);
  });

  it("lets a thrown list error escape so the route records a failed run", async () => {
    const io = deps([]);
    io.listRunning.mockRejectedValueOnce(new Error("db down"));
    await expect(sweepStalledAdminOps(io)).rejects.toThrow("db down");
  });

  it("alerts once the re-kick count passes the limit and stamps the row", async () => {
    const row = job({ id: "over", stallKicks: 3, businessId: "biz-1" });
    const io = deps([row]);
    io.recordStallKick.mockResolvedValue(4);
    const result = await sweepStalledAdminOps(io);
    expect(result.kicked).toBe(1);
    expect(result.alerted).toBe(1);
    expect(result.errors).toEqual(["over redeploy_deploy_client re-kicked 4 times at step 4/6"]);
    expect(io.alert).toHaveBeenCalledWith(row, 4);
    expect(io.markAlerted).toHaveBeenCalledWith("over", NOW.toISOString());
  });

  it("does not alert on the third re-kick", async () => {
    const io = deps([job({ id: "third", stallKicks: 2 })]);
    io.recordStallKick.mockResolvedValue(3);
    const result = await sweepStalledAdminOps(io);
    expect(result.kicked).toBe(1);
    expect(result.alerted).toBe(0);
    expect(result.errors).toEqual([]);
    expect(io.alert).not.toHaveBeenCalled();
  });

  it("keeps the error and does not send a second mail after the alert is stamped", async () => {
    const io = deps([
      job({ id: "already", stallKicks: 4, stallAlertedAt: "2026-10-17T11:40:00.000Z" })
    ]);
    io.recordStallKick.mockResolvedValue(5);
    io.kick.mockResolvedValue({ ok: false, detail: "worker returned 500" });
    const result = await sweepStalledAdminOps(io);
    expect(result.kicked).toBe(0);
    expect(result.alerted).toBe(0);
    expect(result.errors).toEqual([
      "already kick failed: worker returned 500",
      "already redeploy_deploy_client re-kicked 5 times at step 4/6"
    ]);
    expect(io.alert).not.toHaveBeenCalled();
    expect(io.markAlerted).not.toHaveBeenCalled();
  });

  it("leaves the alert unstamped when the mail is not sent", async () => {
    const io = deps([job({ id: "unsent", stallKicks: 3 })]);
    io.recordStallKick.mockResolvedValue(4);
    io.alert.mockResolvedValue(false);
    const result = await sweepStalledAdminOps(io);
    expect(result.alerted).toBe(0);
    expect(result.errors).toEqual(["unsent redeploy_deploy_client re-kicked 4 times at step 4/6"]);
    expect(io.markAlerted).not.toHaveBeenCalled();
  });

  it("still alerts when the kick call throws", async () => {
    const io = deps([job({ id: "throw-kick", stallKicks: 3 })]);
    io.recordStallKick.mockResolvedValue(4);
    io.kick.mockRejectedValueOnce(new Error("socket hang up"));
    const result = await sweepStalledAdminOps(io);
    expect(result.kicked).toBe(0);
    expect(result.alerted).toBe(1);
    expect(result.errors[0]).toBe("throw-kick kick failed: socket hang up");
    expect(io.alert).toHaveBeenCalled();
  });

  it("records a non-Error kick failure without alerting under the limit", async () => {
    const io = deps([job({ id: "string-kick" })]);
    io.kick.mockRejectedValueOnce("connect reset");
    const result = await sweepStalledAdminOps(io);
    expect(result.errors).toEqual(["string-kick kick failed: connect reset"]);
    expect(io.alert).not.toHaveBeenCalled();
  });

  it("isolates a record failure and still kicks the next job", async () => {
    const io = deps([job({ id: "bad-row" }), job({ id: "next-row" })]);
    io.recordStallKick.mockRejectedValueOnce(new Error("write failed"));
    io.recordStallKick.mockResolvedValueOnce(1);
    const result = await sweepStalledAdminOps(io);
    expect(result.kicked).toBe(1);
    expect(result.errors).toEqual(["bad-row write failed"]);
    expect(io.kick).toHaveBeenCalledTimes(1);
    expect(io.kick).toHaveBeenCalledWith("next-row");
  });

  it("records a non-Error record failure on that job only", async () => {
    const io = deps([job({ id: "string-row" })]);
    io.recordStallKick.mockRejectedValueOnce("db string");
    const result = await sweepStalledAdminOps(io);
    expect(result.kicked).toBe(0);
    expect(result.errors).toEqual(["string-row db string"]);
    expect(io.kick).not.toHaveBeenCalled();
  });

  it("keeps the kick when the alert or its stamp throws", async () => {
    const alertBoom = deps([job({ id: "alert-boom", stallKicks: 3 })]);
    alertBoom.recordStallKick.mockResolvedValue(4);
    alertBoom.alert.mockRejectedValueOnce(new Error("smtp down"));
    const alerted = await sweepStalledAdminOps(alertBoom);
    expect(alerted.kicked).toBe(1);
    expect(alerted.alerted).toBe(0);
    expect(alerted.errors).toEqual([
      "alert-boom redeploy_deploy_client re-kicked 4 times at step 4/6",
      "alert-boom smtp down"
    ]);
    expect(alertBoom.markAlerted).not.toHaveBeenCalled();

    const markBoom = deps([job({ id: "mark-boom", stallKicks: 3 })]);
    markBoom.recordStallKick.mockResolvedValue(4);
    markBoom.markAlerted.mockRejectedValueOnce("stamp string");
    const stamped = await sweepStalledAdminOps(markBoom);
    expect(stamped.kicked).toBe(1);
    expect(stamped.alerted).toBe(0);
    expect(stamped.errors).toContain("mark-boom stamp string");
  });
});
