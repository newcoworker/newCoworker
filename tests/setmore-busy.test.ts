import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/setmore/db", () => ({ listSetmoreBusyBlocks: vi.fn() }));
vi.mock("@/lib/db/setmore-connections", () => ({ getSetmoreConnection: vi.fn() }));
vi.mock("@/lib/setmore/client", () => ({ listSetmoreBusyAppointments: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn() } }));

import { listSetmoreBusyBlocks } from "@/lib/setmore/db";
import { getSetmoreConnection } from "@/lib/db/setmore-connections";
import { listSetmoreBusyAppointments } from "@/lib/setmore/client";
import { mergeSetmoreBusy } from "@/lib/setmore/busy";
import { logger } from "@/lib/logger";

const START = new Date("2026-06-01T00:00:00Z");
const END = new Date("2026-06-08T00:00:00Z");
const BASE = { busy: [{ start: START, end: END }], complete: true };

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.SETMORE_PRO_ENABLED;
});

describe("mergeSetmoreBusy", () => {
  it("appends blocks and stays complete only when both reads are", async () => {
    vi.mocked(listSetmoreBusyBlocks).mockResolvedValue({
      blocks: [{ start: START, end: END }],
      complete: true
    });
    const merged = await mergeSetmoreBusy("biz", BASE, START, END);
    expect(merged.busy).toHaveLength(2);
    expect(merged.complete).toBe(true);

    vi.mocked(listSetmoreBusyBlocks).mockResolvedValue({ blocks: [], complete: false });
    const partial = await mergeSetmoreBusy("biz", BASE, START, END);
    expect(partial.complete).toBe(false);
    expect(partial.busy).toEqual(BASE.busy);
    expect(listSetmoreBusyAppointments).not.toHaveBeenCalled();
  });

  it("adds live Pro appointments when the flag is on and fails closed if that read throws", async () => {
    process.env.SETMORE_PRO_ENABLED = "true";
    vi.mocked(listSetmoreBusyBlocks).mockResolvedValue({ blocks: [], complete: true });
    vi.mocked(getSetmoreConnection).mockResolvedValue(null);
    const absent = await mergeSetmoreBusy("biz", BASE, START, END);
    expect(absent.complete).toBe(true);
    expect(listSetmoreBusyAppointments).not.toHaveBeenCalled();

    vi.mocked(getSetmoreConnection).mockResolvedValue({ is_active: false } as never);
    await mergeSetmoreBusy("biz", BASE, START, END);
    expect(listSetmoreBusyAppointments).not.toHaveBeenCalled();

    vi.mocked(getSetmoreConnection).mockResolvedValue({ is_active: true, id: "sm" } as never);
    vi.mocked(listSetmoreBusyAppointments).mockResolvedValue([{ start: START, end: END }]);
    const live = await mergeSetmoreBusy("biz", BASE, START, END);
    expect(live.busy).toHaveLength(2);
    expect(live.complete).toBe(true);

    vi.mocked(listSetmoreBusyAppointments).mockRejectedValueOnce(new Error("api down"));
    const failed = await mergeSetmoreBusy("biz", BASE, START, END);
    expect(failed.complete).toBe(false);
    expect(failed.busy).toEqual(BASE.busy);

    vi.mocked(listSetmoreBusyAppointments).mockRejectedValueOnce("nope");
    const stringy = await mergeSetmoreBusy("biz", BASE, START, END);
    expect(stringy.complete).toBe(false);

    vi.mocked(getSetmoreConnection).mockRejectedValueOnce(new Error("db"));
    const connFailed = await mergeSetmoreBusy("biz", BASE, START, END);
    expect(connFailed.complete).toBe(false);
  });

  it("keeps the base blocks and marks the read incomplete when the query throws", async () => {
    vi.mocked(listSetmoreBusyBlocks).mockRejectedValueOnce(new Error("db down"));
    const failed = await mergeSetmoreBusy("biz", BASE, START, END);
    expect(failed).toEqual({ busy: BASE.busy, complete: false });
    expect(logger.warn).toHaveBeenCalled();

    vi.mocked(listSetmoreBusyBlocks).mockRejectedValueOnce("nope");
    const stringy = await mergeSetmoreBusy("biz", BASE, START, END);
    expect(stringy.complete).toBe(false);
  });
});
