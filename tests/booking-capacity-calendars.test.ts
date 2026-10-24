/**
 * Location busy versus one staff member's calendar.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/voice-tools/connections", () => ({ resolveCalendarConnection: vi.fn() }));
vi.mock("@/lib/calendar-tools/caldav", () => ({ getCaldavBusyBlocks: vi.fn() }));
vi.mock("@/lib/calendar-tools/busy-source-read", () => ({ readSelectedBusyByRef: vi.fn() }));
vi.mock("@/lib/setmore/busy", () => ({
  mergeSetmoreBusy: vi.fn(async (_businessId: string, base: unknown) => base)
}));
vi.mock("@/lib/calendar-tools/handlers", () => ({ getWorkspaceBusyBlocks: vi.fn() }));

import { resolveCalendarConnection } from "@/lib/voice-tools/connections";
import { getCaldavBusyBlocks } from "@/lib/calendar-tools/caldav";
import { readSelectedBusyByRef } from "@/lib/calendar-tools/busy-source-read";
import { mergeSetmoreBusy } from "@/lib/setmore/busy";
import { getWorkspaceBusyBlocks } from "@/lib/calendar-tools/handlers";
import { loadStaffCalendarPartition } from "@/lib/booking-page/capacity-calendars";

const BIZ = "11111111-1111-4111-8111-111111111111";
const START = new Date("2026-01-05T15:00:00Z");
const END = new Date("2026-01-05T18:00:00Z");

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(readSelectedBusyByRef).mockResolvedValue([]);
});

describe("loadStaffCalendarPartition", () => {
  it("returns null without a supported booking calendar", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValueOnce(null as never);
    expect(await loadStaffCalendarPartition(BIZ, START, END)).toBeNull();
    vi.mocked(resolveCalendarConnection).mockResolvedValueOnce({ provider: "vagaro" } as never);
    expect(await loadStaffCalendarPartition(BIZ, START, END)).toBeNull();
  });

  it("reads CalDAV as the room and labels each selected account", async () => {
    const conn = { provider: "caldav", connectionId: "c", providerConfigKey: "caldav" };
    vi.mocked(resolveCalendarConnection).mockResolvedValue(conn as never);
    vi.mocked(getCaldavBusyBlocks).mockResolvedValueOnce({ ok: false } as never);
    expect(await loadStaffCalendarPartition(BIZ, START, END)).toBeNull();

    vi.mocked(getCaldavBusyBlocks).mockResolvedValueOnce({
      ok: true,
      busy: [{ start: START, end: END }]
    } as never);
    vi.mocked(readSelectedBusyByRef).mockResolvedValueOnce([
      { ref: "caldav:ana", busy: [], complete: true }
    ]);
    const parted = await loadStaffCalendarPartition(BIZ, START, END);
    expect(parted?.locationBusy).toEqual([{ start: START, end: END }]);
    expect(parted?.byRef).toEqual([{ ref: "caldav:ana", busy: [], complete: true }]);
    expect(mergeSetmoreBusy).toHaveBeenCalled();
  });

  it("skips selected accounts on the workspace read, and returns null when that read fails", async () => {
    const conn = { provider: "google", connectionId: "c", providerConfigKey: "google" };
    vi.mocked(resolveCalendarConnection).mockResolvedValue(conn as never);
    vi.mocked(getWorkspaceBusyBlocks).mockResolvedValueOnce(null);
    expect(await loadStaffCalendarPartition(BIZ, START, END)).toBeNull();

    vi.mocked(getWorkspaceBusyBlocks).mockResolvedValueOnce({
      busy: [{ start: START, end: END }],
      complete: true
    });
    const parted = await loadStaffCalendarPartition(BIZ, START, END);
    expect(getWorkspaceBusyBlocks).toHaveBeenCalledWith(BIZ, conn, START, END, {
      skipSelectedSources: true
    });
    expect(parted?.locationBusy).toEqual([{ start: START, end: END }]);

    vi.mocked(readSelectedBusyByRef).mockClear();
    vi.mocked(getWorkspaceBusyBlocks).mockResolvedValueOnce({
      busy: [],
      complete: false
    });
    expect(await loadStaffCalendarPartition(BIZ, START, END)).toBeNull();
    expect(readSelectedBusyByRef).not.toHaveBeenCalled();
  });
});
