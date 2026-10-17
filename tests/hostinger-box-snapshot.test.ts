import { describe, expect, it, vi } from "vitest";
import type { BoxEventInput } from "@/lib/vps/box-events";
import { runHostingerHistorySweep } from "@/lib/vps/hostinger-box-snapshot";

const NOW = Date.parse("2026-10-17T12:00:00.000Z");
const FIVE_MIN = 5 * 60 * 1000;

function biz(id: string, vm: string | null, status: string | null = "active") {
  return { id, hostinger_vps_id: vm, status };
}

describe("runHostingerHistorySweep", () => {
  it("snapshots due boxes, redacts action errors, and skips a fresh one", async () => {
    const insert = vi.fn(async (_businessId: string, _events: BoxEventInput[]) => undefined);
    const listActions = vi.fn(async (vmId: number) => {
      if (vmId === 2) throw new Error("actions down");
      if (vmId === 3) throw "nope";
      if (vmId === 6) return [{ id: vmId, name: "restart", state: "success" }];
      return [
        {
          id: vmId,
          name: "restart",
          state: "success",
          created_at: "2026-10-17T11:00:00.000Z",
          error: "token=supersecret"
        }
      ];
    });
    const getVirtualMachine = vi.fn(async (vmId: number) => {
      if (vmId === 4) throw new Error("state down");
      if (vmId === 5) throw "state-string";
      return { state: "running", cpus: 2, memory: 4096, disk: 80, plan: "kvm2", bandwidth: 4000 };
    });
    const candidates = [
      biz("", "1"),
      biz("wiped", "9", "wiped"),
      biz("bad", "abc"),
      biz("novm", null),
      biz("fresh", "8"),
      biz("due", "1"),
      biz("act-err", "2"),
      biz("act-str", "3"),
      biz("state-err", "4"),
      biz("state-str", "5"),
      biz("ninth", "6"),
      biz("tenth", "7"),
      biz("open", "20", null),
      biz("extra", "21"),
      biz("overflow", "22")
    ];
    const recent = [
      { business_id: "fresh", observed_at: new Date(NOW - FIVE_MIN + 1).toISOString() },
      { business_id: "fresh", observed_at: "2000-01-01T00:00:00.000Z" },
      { business_id: "due", observed_at: "not-a-date" },
      { business_id: "extra", observed_at: new Date(NOW - 10 * 60 * 1000).toISOString() },
      { business_id: "overflow", observed_at: new Date(NOW - FIVE_MIN).toISOString() }
    ];
    const result = await runHostingerHistorySweep({
      nowMs: NOW,
      listCandidates: async () => candidates,
      listRecentActions: async () => recent,
      listActions,
      getVirtualMachine,
      insert
    });
    expect(result.considered).toBe(11);
    expect(result.snapshotted).toBe(8);
    expect(listActions).toHaveBeenCalledTimes(8);
    expect(listActions).not.toHaveBeenCalledWith(22);
    expect(listActions).not.toHaveBeenCalledWith(21);
    expect(result.errors.some((line) => line.includes("actions down"))).toBe(true);
    expect(result.errors.some((line) => line.includes("actions failed"))).toBe(true);
    expect(result.errors.some((line) => line.includes("state down"))).toBe(true);
    expect(result.errors.some((line) => line.includes("state failed"))).toBe(true);
    const dueInsert = insert.mock.calls.find((call) => call[0] === "due");
    expect(String(dueInsert?.[1]?.[0]?.body)).toContain("[redacted]");
    expect(String(dueInsert?.[1]?.[0]?.body)).toContain("name=restart");
    expect(String(dueInsert?.[1]?.[1]?.body)).toContain("state=running");
    expect(dueInsert?.[1]?.map((event) => event.kind)).toEqual(["hostinger_actions", "hostinger_state"]);
  });

  it("records an empty action list and a failed insert", async () => {
    const insert = vi.fn(async (_businessId: string, _events: BoxEventInput[]) => {
      throw new Error("insert down");
    });
    const stringInsert = vi.fn(async (_businessId: string, _events: BoxEventInput[]) => {
      throw "insert-string";
    });
    const empty = await runHostingerHistorySweep({
      nowMs: NOW,
      listCandidates: async () => [biz("empty", "1")],
      listRecentActions: async () => [],
      listActions: async () => [],
      getVirtualMachine: async () => ({ state: "stopped" }),
      insert
    });
    expect(empty.snapshotted).toBe(0);
    expect(empty.errors[0]).toContain("insert down");
    expect(String(insert.mock.calls[0][1][0].body)).toBe("actions=0");

    const bothDown = await runHostingerHistorySweep({
      nowMs: NOW,
      listCandidates: async () => [biz("gone", "2")],
      listRecentActions: async () => [
        { business_id: "gone", observed_at: new Date(NOW - FIVE_MIN).toISOString() }
      ],
      listActions: async () => {
        throw new Error("a");
      },
      getVirtualMachine: async () => {
        throw new Error("b");
      },
      insert: stringInsert
    });
    expect(bothDown.snapshotted).toBe(0);
    expect(stringInsert).not.toHaveBeenCalled();
    expect(bothDown.errors).toHaveLength(2);

    const stringFail = await runHostingerHistorySweep({
      nowMs: NOW,
      listCandidates: async () => [biz("str", "3")],
      listRecentActions: async () => [],
      listActions: async () => [],
      getVirtualMachine: async () => ({ state: "running", cpus: 1 }),
      insert: stringInsert
    });
    expect(stringFail.snapshotted).toBe(0);
    expect(stringFail.errors[0]).toContain("insert failed");
  });
});
