import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/setmore/db", () => ({ listSetmoreBusyBlocks: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn() } }));

import { listSetmoreBusyBlocks } from "@/lib/setmore/db";
import { mergeSetmoreBusy } from "@/lib/setmore/busy";
import { logger } from "@/lib/logger";

const START = new Date("2026-06-01T00:00:00Z");
const END = new Date("2026-06-08T00:00:00Z");
const BASE = { busy: [{ start: START, end: END }], complete: true };

beforeEach(() => {
  vi.clearAllMocks();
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
