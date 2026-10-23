/**
 * Busy time from accounts the owner checked, read with each account's token.
 *
 * The booking connection's own read stays elsewhere. These tests prove an
 * extra Google or Microsoft account is queried as itself (its connection id,
 * its main calendar only), and that a failed or stale check marks the merged
 * answer incomplete without dropping blocks that did come back.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/calendar-tools/busy-source-store", () => ({
  listSelectedBusyConnections: vi.fn()
}));
vi.mock("@/lib/workspace/proxy", () => ({ workspaceProxyForBusiness: vi.fn() }));
vi.mock("@/lib/calendar-tools/google-ooo", () => ({ readGoogleOutOfOfficeBusy: vi.fn() }));
vi.mock("@/lib/calendar-tools/caldav", () => ({ getCaldavBusyBlocks: vi.fn() }));
vi.mock("@/lib/db/businesses", () => ({ getBusinessTimezone: vi.fn() }));
vi.mock("@/lib/logger", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }
}));

import { listSelectedBusyConnections } from "@/lib/calendar-tools/busy-source-store";
import { workspaceProxyForBusiness } from "@/lib/workspace/proxy";
import { readGoogleOutOfOfficeBusy } from "@/lib/calendar-tools/google-ooo";
import { getCaldavBusyBlocks } from "@/lib/calendar-tools/caldav";
import { getBusinessTimezone } from "@/lib/db/businesses";
import { logger } from "@/lib/logger";
import {
  readSelectedBusyByRef,
  readSelectedConnectionPrimaryBusy,
  withSelectedBusySources
} from "@/lib/calendar-tools/busy-source-read";

const BIZ = "11111111-1111-4111-8111-111111111111";
const START = new Date("2026-10-09T15:00:00Z");
const END = new Date("2026-10-09T23:00:00Z");
const BOOKING = {
  provider: "google",
  connectionId: "nango-book",
  providerConfigKey: "google"
};

function googleLink(connectionId: string) {
  return {
    ref: `workspace:33333333-3333-4333-8333-${connectionId.slice(0, 12).padEnd(12, "3")}`,
    provider: "google" as const,
    connectionId,
    providerConfigKey: "google"
  };
}

const GOOGLE = {
  ref: "workspace:33333333-3333-4333-8333-333333333333",
  provider: "google" as const,
  connectionId: "nango-extra",
  providerConfigKey: "google"
};
const MICROSOFT = {
  ref: "workspace:88888888-8888-4888-8888-888888888888",
  provider: "microsoft" as const,
  connectionId: "nango-outlook",
  providerConfigKey: "outlook"
};
const CALDAV = {
  ref: "caldav:44444444-4444-4444-8444-444444444444",
  provider: "caldav" as const,
  connectionId: "44444444-4444-4444-8444-444444444444",
  providerConfigKey: "caldav-direct"
};

const BASE_BLOCK = {
  start: new Date("2026-10-09T15:00:00Z"),
  end: new Date("2026-10-09T16:00:00Z")
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(workspaceProxyForBusiness).mockReset();
  vi.mocked(readGoogleOutOfOfficeBusy).mockReset();
  vi.mocked(getBusinessTimezone).mockResolvedValue("America/Phoenix");
  vi.mocked(readGoogleOutOfOfficeBusy).mockResolvedValue({ busy: [], complete: true });
  vi.mocked(listSelectedBusyConnections).mockResolvedValue({ connections: [], stale: false });
});

describe("readSelectedConnectionPrimaryBusy", () => {
  it("reads Google primary freeBusy and out-of-office with that account's token", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: {
        calendars: {
          primary: {
            busy: [{ start: "2026-10-09T18:00:00Z", end: "2026-10-09T19:00:00Z" }]
          }
        }
      }
    } as never);
    vi.mocked(readGoogleOutOfOfficeBusy).mockResolvedValue({
      busy: [{ start: new Date("2026-10-09T12:00:00Z"), end: new Date("2026-10-09T13:00:00Z") }],
      complete: true
    });

    const read = await readSelectedConnectionPrimaryBusy(BIZ, GOOGLE, START, END);
    expect(read?.complete).toBe(true);
    expect(read?.busy).toEqual([
      { start: new Date("2026-10-09T18:00:00Z"), end: new Date("2026-10-09T19:00:00Z") },
      { start: new Date("2026-10-09T12:00:00Z"), end: new Date("2026-10-09T13:00:00Z") }
    ]);
    expect(workspaceProxyForBusiness).toHaveBeenCalledWith(
      BIZ,
      { connectionId: "nango-extra", providerConfigKey: "google" },
      expect.objectContaining({
        endpoint: "/calendar/v3/freeBusy",
        data: expect.objectContaining({ items: [{ id: "primary" }] })
      })
    );
    expect(readGoogleOutOfOfficeBusy).toHaveBeenCalledWith(
      BIZ,
      { connectionId: "nango-extra", providerConfigKey: "google" },
      "primary",
      START,
      END,
      "America/Phoenix"
    );
    expect(workspaceProxyForBusiness).not.toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ connectionId: "nango-book" }),
      expect.anything()
    );
  });

  it("falls back to UTC when the business zone is missing, invalid, or unreadable", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: { calendars: { primary: { busy: [] } } }
    } as never);

    vi.mocked(getBusinessTimezone).mockResolvedValue(null);
    await readSelectedConnectionPrimaryBusy(BIZ, GOOGLE, START, END);
    expect(readGoogleOutOfOfficeBusy).toHaveBeenLastCalledWith(
      BIZ,
      expect.anything(),
      "primary",
      START,
      END,
      "UTC"
    );

    vi.mocked(getBusinessTimezone).mockResolvedValue("Not/AZone");
    await readSelectedConnectionPrimaryBusy(BIZ, GOOGLE, START, END);
    expect(readGoogleOutOfOfficeBusy).toHaveBeenLastCalledWith(
      BIZ,
      expect.anything(),
      "primary",
      START,
      END,
      "UTC"
    );

    vi.mocked(getBusinessTimezone).mockRejectedValue(new Error("db down"));
    await readSelectedConnectionPrimaryBusy(BIZ, GOOGLE, START, END);
    expect(readGoogleOutOfOfficeBusy).toHaveBeenLastCalledWith(
      BIZ,
      expect.anything(),
      "primary",
      START,
      END,
      "UTC"
    );
  });

  it("marks the Google read incomplete when primary freeBusy or out-of-office fails", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: null } as never);
    vi.mocked(readGoogleOutOfOfficeBusy).mockResolvedValue({
      busy: [{ start: START, end: END }],
      complete: true
    });
    const missing = await readSelectedConnectionPrimaryBusy(BIZ, GOOGLE, START, END);
    expect(missing).toEqual({ busy: [{ start: START, end: END }], complete: false });
    expect(logger.warn).toHaveBeenCalledWith(
      "selected account freeBusy could not read primary",
      expect.objectContaining({ ref: GOOGLE.ref })
    );

    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: { calendars: { primary: {} } }
    } as never);
    vi.mocked(readGoogleOutOfOfficeBusy).mockResolvedValue(null);
    const oooMissing = await readSelectedConnectionPrimaryBusy(BIZ, GOOGLE, START, END);
    expect(oooMissing).toEqual({ busy: [], complete: false });

    vi.mocked(readGoogleOutOfOfficeBusy).mockResolvedValue({ busy: [], complete: false });
    const oooPartial = await readSelectedConnectionPrimaryBusy(BIZ, GOOGLE, START, END);
    expect(oooPartial).toEqual({ busy: [], complete: false });

    vi.mocked(readGoogleOutOfOfficeBusy).mockRejectedValue(new Error("ooo down"));
    const oooThrown = await readSelectedConnectionPrimaryBusy(BIZ, GOOGLE, START, END);
    expect(oooThrown).toEqual({ busy: [], complete: false });
    expect(logger.warn).toHaveBeenCalledWith(
      "selected account out-of-office read failed",
      expect.objectContaining({ error: "ooo down" })
    );

    vi.mocked(readGoogleOutOfOfficeBusy).mockRejectedValue("string ooo");
    const oooString = await readSelectedConnectionPrimaryBusy(BIZ, GOOGLE, START, END);
    expect(oooString?.complete).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      "selected account out-of-office read failed",
      expect.objectContaining({ error: "string ooo" })
    );
  });

  it("returns null when the Google proxy has no connection", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue(null);
    await expect(readSelectedConnectionPrimaryBusy(BIZ, GOOGLE, START, END)).resolves.toBeNull();
  });

  it("lets a Google proxy failure propagate to the caller", async () => {
    vi.mocked(workspaceProxyForBusiness).mockRejectedValue(new Error("timeout"));
    await expect(readSelectedConnectionPrimaryBusy(BIZ, GOOGLE, START, END)).rejects.toThrow(
      "timeout"
    );
  });

  it("reads Microsoft getSchedule on the mailbox default and drops free time", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: {
        value: [
          {
            scheduleItems: [
              {
                status: "busy",
                start: { dateTime: "2026-10-09T15:00:00" },
                end: { dateTime: "2026-10-09T16:00:00" }
              },
              {
                status: "free",
                start: { dateTime: "2026-10-09T17:00:00" },
                end: { dateTime: "2026-10-09T18:00:00" }
              },
              {
                status: "workingElsewhere",
                start: { dateTime: "2026-10-09T18:00:00" },
                end: { dateTime: "2026-10-09T19:00:00" }
              },
              {
                status: "oof",
                start: { dateTime: "2026-10-09T19:00:00" },
                end: { dateTime: "2026-10-09T20:00:00" }
              },
              { start: { dateTime: "2026-10-09T20:00:00" } },
              {
                status: 1,
                start: { dateTime: "2026-10-09T21:00:00" },
                end: { dateTime: "2026-10-09T22:00:00" }
              }
            ]
          }
        ]
      }
    } as never);

    const read = await readSelectedConnectionPrimaryBusy(BIZ, MICROSOFT, START, END);
    expect(read?.complete).toBe(true);
    expect(read?.busy.map((block) => block.start.toISOString())).toEqual([
      "2026-10-09T15:00:00.000Z",
      "2026-10-09T19:00:00.000Z",
      "2026-10-09T21:00:00.000Z"
    ]);
    expect(workspaceProxyForBusiness).toHaveBeenCalledWith(
      BIZ,
      { connectionId: "nango-outlook", providerConfigKey: "outlook" },
      expect.objectContaining({
        endpoint: "/v1.0/me/calendar/getSchedule",
        data: expect.objectContaining({ schedules: ["me"] })
      })
    );
  });

  it("treats an empty Microsoft schedule as free and complete", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);
    await expect(readSelectedConnectionPrimaryBusy(BIZ, MICROSOFT, START, END)).resolves.toEqual({
      busy: [],
      complete: true
    });
  });

  it("returns null when Microsoft getSchedule has no connection", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue(null);
    await expect(readSelectedConnectionPrimaryBusy(BIZ, MICROSOFT, START, END)).resolves.toBeNull();
  });

  it("falls back to the mailbox calendarView when getSchedule is rejected", async () => {
    vi.mocked(workspaceProxyForBusiness)
      .mockRejectedValueOnce(Object.assign(new Error("no getSchedule"), { response: { status: 404 } }))
      .mockResolvedValueOnce({
        data: {
          value: [
            {
              start: { dateTime: "2026-10-09T15:00:00" },
              end: { dateTime: "2026-10-09T16:00:00" },
              showAs: "busy"
            }
          ]
        }
      } as never);

    const read = await readSelectedConnectionPrimaryBusy(BIZ, MICROSOFT, START, END);
    expect(read?.complete).toBe(true);
    expect(read?.busy).toHaveLength(1);
    expect(workspaceProxyForBusiness).toHaveBeenLastCalledWith(
      BIZ,
      { connectionId: "nango-outlook", providerConfigKey: "outlook" },
      expect.objectContaining({ endpoint: "/v1.0/me/calendarView", method: "GET" })
    );
    expect(logger.info).toHaveBeenCalled();
  });

  it("returns null when the calendarView fallback has no connection", async () => {
    vi.mocked(workspaceProxyForBusiness)
      .mockRejectedValueOnce(Object.assign(new Error("no getSchedule"), { response: { status: 400 } }))
      .mockResolvedValueOnce(null);
    await expect(readSelectedConnectionPrimaryBusy(BIZ, MICROSOFT, START, END)).resolves.toBeNull();
  });

  it("propagates a Microsoft failure that never reached the provider", async () => {
    vi.mocked(workspaceProxyForBusiness).mockRejectedValue(new Error("timeout"));
    await expect(readSelectedConnectionPrimaryBusy(BIZ, MICROSOFT, START, END)).rejects.toThrow(
      "timeout"
    );
    vi.mocked(workspaceProxyForBusiness).mockRejectedValue("down");
    await expect(readSelectedConnectionPrimaryBusy(BIZ, MICROSOFT, START, END)).rejects.toBe(
      "down"
    );
  });

  it("reads the CalDAV connection's busy blocks", async () => {
    const block = { start: START, end: END };
    vi.mocked(getCaldavBusyBlocks).mockResolvedValue({ ok: true, busy: [block] });
    await expect(readSelectedConnectionPrimaryBusy(BIZ, CALDAV, START, END)).resolves.toEqual({
      busy: [block],
      complete: true
    });
    expect(getCaldavBusyBlocks).toHaveBeenCalledWith(BIZ, START, END);

    vi.mocked(getCaldavBusyBlocks).mockResolvedValue({
      ok: false,
      result: { ok: false, detail: "calendar_not_connected" }
    });
    await expect(readSelectedConnectionPrimaryBusy(BIZ, CALDAV, START, END)).resolves.toBeNull();
  });
});

describe("withSelectedBusySources", () => {
  it("returns the booking read unchanged when nothing else is checked", async () => {
    const base = { busy: [BASE_BLOCK], complete: true };
    const merged = await withSelectedBusySources(BIZ, BOOKING, base, START, END);
    expect(merged).toBe(base);
    expect(workspaceProxyForBusiness).not.toHaveBeenCalled();
  });

  it("unions each selected account, using that account's connection", async () => {
    vi.mocked(listSelectedBusyConnections).mockResolvedValue({
      connections: [GOOGLE, MICROSOFT, CALDAV],
      stale: false
    });
    vi.mocked(workspaceProxyForBusiness).mockImplementation(async (_businessId, conn, req) => {
      const endpoint = (req as { endpoint: string }).endpoint;
      if (endpoint.includes("freeBusy")) {
        expect(conn.connectionId).toBe("nango-extra");
        return {
          data: {
            calendars: {
              primary: { busy: [{ start: "2026-10-09T18:00:00Z", end: "2026-10-09T19:00:00Z" }] }
            }
          }
        } as never;
      }
      if (endpoint.includes("getSchedule")) {
        expect(conn.connectionId).toBe("nango-outlook");
        return {
          data: {
            value: [
              {
                scheduleItems: [
                  {
                    status: "busy",
                    start: { dateTime: "2026-10-09T20:00:00" },
                    end: { dateTime: "2026-10-09T21:00:00" }
                  }
                ]
              }
            ]
          }
        } as never;
      }
      throw new Error(`unexpected ${endpoint}`);
    });
    vi.mocked(getCaldavBusyBlocks).mockResolvedValue({
      ok: true,
      busy: [{ start: new Date("2026-10-09T12:00:00Z"), end: new Date("2026-10-09T13:00:00Z") }]
    });

    const original = [BASE_BLOCK];
    const base = { busy: original, complete: true };
    const merged = await withSelectedBusySources(BIZ, BOOKING, base, START, END);
    expect(original).toHaveLength(1);
    expect(merged.busy).toHaveLength(4);
    expect(merged.complete).toBe(true);
    expect(merged.busy.map((block) => block.start.toISOString())).toEqual([
      "2026-10-09T15:00:00.000Z",
      "2026-10-09T18:00:00.000Z",
      "2026-10-09T20:00:00.000Z",
      "2026-10-09T12:00:00.000Z"
    ]);
  });

  it("marks the answer incomplete when a selected read fails, and keeps the blocks", async () => {
    vi.mocked(listSelectedBusyConnections).mockResolvedValue({
      connections: [googleLink("bad"), googleLink("boom"), googleLink("stringboom")],
      stale: false
    });
    vi.mocked(workspaceProxyForBusiness).mockImplementation(async (_businessId, conn) => {
      if (conn.connectionId === "bad") return null;
      if (conn.connectionId === "boom") throw new Error("nope");
      if (conn.connectionId === "stringboom") throw "down";
      return { data: { calendars: { primary: { busy: [] } } } } as never;
    });
    const base = { busy: [BASE_BLOCK], complete: true };
    const merged = await withSelectedBusySources(BIZ, BOOKING, base, START, END);
    expect(merged.busy).toEqual([BASE_BLOCK]);
    expect(merged.complete).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      "selected account busy read failed",
      expect.objectContaining({ error: "nope" })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "selected account busy read failed",
      expect.objectContaining({ error: "down" })
    );
  });

  it("marks the answer incomplete when a selected read is partial or the ref is stale", async () => {
    vi.mocked(listSelectedBusyConnections).mockResolvedValue({
      connections: [GOOGLE],
      stale: true
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: { calendars: { primary: { busy: [{ start: "2026-10-09T18:00:00Z", end: "2026-10-09T19:00:00Z" }] } } }
    } as never);
    vi.mocked(readGoogleOutOfOfficeBusy).mockResolvedValue({ busy: [], complete: false });
    const base = { busy: [BASE_BLOCK], complete: false };
    const merged = await withSelectedBusySources(BIZ, BOOKING, base, START, END);
    expect(merged.busy).toHaveLength(2);
    expect(merged.complete).toBe(false);
  });

  it("marks the answer incomplete when the saved list cannot be read", async () => {
    vi.mocked(listSelectedBusyConnections).mockRejectedValueOnce(new Error("db down"));
    const base = { busy: [BASE_BLOCK], complete: true };
    const fromError = await withSelectedBusySources(BIZ, BOOKING, base, START, END);
    expect(fromError).toEqual({ busy: base.busy, complete: false });
    expect(fromError.busy).toBe(base.busy);
    expect(logger.warn).toHaveBeenCalledWith(
      "selected busy accounts could not be listed",
      expect.objectContaining({ error: "db down" })
    );

    vi.mocked(listSelectedBusyConnections).mockRejectedValueOnce("string down");
    const fromString = await withSelectedBusySources(BIZ, BOOKING, base, START, END);
    expect(fromString.complete).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      "selected busy accounts could not be listed",
      expect.objectContaining({ error: "string down" })
    );
  });

  it("marks the answer incomplete for a stale ref even when no account remains to read", async () => {
    vi.mocked(listSelectedBusyConnections).mockResolvedValue({ connections: [], stale: true });
    const base = { busy: [BASE_BLOCK], complete: true };
    const merged = await withSelectedBusySources(BIZ, BOOKING, base, START, END);
    expect(merged).toEqual({ busy: [BASE_BLOCK], complete: false });
    expect(merged.busy).not.toBe(base.busy);
  });
});

describe("readSelectedBusyByRef", () => {
  it("returns nothing when the saved list cannot be read", async () => {
    vi.mocked(listSelectedBusyConnections).mockRejectedValueOnce(new Error("db down"));
    expect(await readSelectedBusyByRef(BIZ, BOOKING, START, END)).toEqual([]);
    vi.mocked(listSelectedBusyConnections).mockRejectedValueOnce("down");
    expect(await readSelectedBusyByRef(BIZ, BOOKING, START, END)).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      "selected busy accounts could not be listed",
      expect.objectContaining({ error: "down" })
    );
  });

  it("keeps each account labeled, and marks a failed or stale read incomplete", async () => {
    vi.mocked(listSelectedBusyConnections).mockResolvedValueOnce({
      connections: [GOOGLE],
      stale: false
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({
      data: {
        calendars: {
          primary: { busy: [{ start: "2026-10-09T18:00:00Z", end: "2026-10-09T19:00:00Z" }] }
        }
      }
    } as never);
    const read = await readSelectedBusyByRef(BIZ, BOOKING, START, END);
    expect(read).toEqual([
      {
        ref: GOOGLE.ref,
        complete: true,
        busy: [{ start: new Date("2026-10-09T18:00:00.000Z"), end: new Date("2026-10-09T19:00:00.000Z") }]
      }
    ]);

    vi.mocked(listSelectedBusyConnections).mockResolvedValueOnce({
      connections: [GOOGLE],
      stale: true
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce(null as never);
    const stale = await readSelectedBusyByRef(BIZ, BOOKING, START, END);
    expect(stale).toEqual([{ ref: GOOGLE.ref, busy: [], complete: false }]);

    vi.mocked(listSelectedBusyConnections).mockResolvedValueOnce({
      connections: [GOOGLE],
      stale: false
    });
    vi.mocked(workspaceProxyForBusiness).mockRejectedValueOnce("boom");
    const failed = await readSelectedBusyByRef(BIZ, BOOKING, START, END);
    expect(failed).toEqual([{ ref: GOOGLE.ref, busy: [], complete: false }]);
    vi.mocked(listSelectedBusyConnections).mockResolvedValueOnce({
      connections: [GOOGLE],
      stale: false
    });
    vi.mocked(workspaceProxyForBusiness).mockRejectedValueOnce(new Error("boom"));
    const failedError = await readSelectedBusyByRef(BIZ, BOOKING, START, END);
    expect(failedError).toEqual([{ ref: GOOGLE.ref, busy: [], complete: false }]);
    expect(logger.warn).toHaveBeenCalledWith(
      "selected account busy read failed",
      expect.objectContaining({ error: "boom" })
    );
  });
});
