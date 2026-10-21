/**
 * Copies of a confirmed booking onto the extra calendars the owner checked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/workspace/proxy", () => ({ workspaceProxyForBusiness: vi.fn() }));
vi.mock("@/lib/calendar-tools/caldav", () => ({ bookCaldavAppointment: vi.fn() }));
vi.mock("@/lib/calendar-tools/busy-source-store", () => ({
  listWriteExtraConnections: vi.fn()
}));
vi.mock("@/lib/calendar-tools/booking-write-target", () => ({
  ownerCopyConnection: vi.fn(async () => null)
}));

import { workspaceProxyForBusiness } from "@/lib/workspace/proxy";
import { bookCaldavAppointment } from "@/lib/calendar-tools/caldav";
import { listWriteExtraConnections } from "@/lib/calendar-tools/busy-source-store";
import { ownerCopyConnection } from "@/lib/calendar-tools/booking-write-target";
import { mirrorBookingToWriteExtras } from "@/lib/calendar-tools/write-extras";

const BIZ = "11111111-1111-4111-8111-111111111111";
const EVENT = {
  summary: "Intro",
  startIso: "2026-10-16T17:00:00.000Z",
  endIso: "2026-10-16T17:30:00.000Z",
  description: "Attendee: Lead"
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(ownerCopyConnection).mockResolvedValue(null);
});

describe("mirrorBookingToWriteExtras", () => {
  it("writes a Google event with no attendees and a Microsoft event in UTC", async () => {
    vi.mocked(listWriteExtraConnections).mockResolvedValue([
      {
        ref: "workspace:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        provider: "google",
        connectionId: "g-1",
        providerConfigKey: "google"
      },
      {
        ref: "workspace:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        provider: "microsoft",
        connectionId: "m-1",
        providerConfigKey: "outlook"
      }
    ]);
    vi.mocked(workspaceProxyForBusiness)
      .mockResolvedValueOnce({ data: { id: "g-event" } } as never)
      .mockResolvedValueOnce({ data: { id: "m-event" } } as never);
    const result = await mirrorBookingToWriteExtras(BIZ, EVENT);
    expect(result.written).toHaveLength(2);
    expect(result.failures).toEqual([]);
    const googleCall = vi.mocked(workspaceProxyForBusiness).mock.calls[0][2] as {
      params?: { sendUpdates?: string };
      data?: { attendees?: unknown };
    };
    expect(googleCall.params?.sendUpdates).toBe("none");
    expect(googleCall.data?.attendees).toBeUndefined();
  });

  it("records a failure without throwing, including a CalDAV miss and a load error", async () => {
    vi.mocked(listWriteExtraConnections).mockResolvedValue([
      {
        ref: "caldav:cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        provider: "caldav",
        connectionId: "cd",
        providerConfigKey: "caldav-direct"
      },
      {
        ref: "workspace:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        provider: "google",
        connectionId: "g-1",
        providerConfigKey: "google"
      }
    ]);
    vi.mocked(bookCaldavAppointment).mockResolvedValue({ ok: false, detail: "calendar_not_connected" });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({ data: {} } as never);
    const failed = await mirrorBookingToWriteExtras(BIZ, EVENT);
    expect(failed.written).toEqual([]);
    expect(failed.failures).toHaveLength(2);

    vi.mocked(workspaceProxyForBusiness).mockRejectedValueOnce(new Error("down"));
    vi.mocked(listWriteExtraConnections).mockResolvedValue([
      {
        ref: "workspace:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        provider: "google",
        connectionId: "g-1",
        providerConfigKey: "google"
      }
    ]);
    const thrown = await mirrorBookingToWriteExtras(BIZ, EVENT);
    expect(thrown.failures).toEqual(["workspace:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"]);

    vi.mocked(listWriteExtraConnections).mockRejectedValueOnce("load down");
    const load = await mirrorBookingToWriteExtras(BIZ, EVENT);
    expect(load).toEqual({ written: [], failures: [], events: [] });

    vi.mocked(listWriteExtraConnections).mockRejectedValueOnce(new Error("load error"));
    const loadError = await mirrorBookingToWriteExtras(BIZ, EVENT);
    expect(loadError).toEqual({ written: [], failures: [], events: [] });
  });

  it("records a CalDAV copy and a null Google response", async () => {
    vi.mocked(listWriteExtraConnections).mockResolvedValue([
      {
        ref: "caldav:cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        provider: "caldav",
        connectionId: "cd",
        providerConfigKey: "caldav-direct"
      }
    ]);
    vi.mocked(bookCaldavAppointment).mockResolvedValue({
      ok: true,
      data: { eventId: "cd-1" }
    });
    const copied = await mirrorBookingToWriteExtras(BIZ, EVENT);
    expect(copied.written).toEqual(["caldav:cccccccc-cccc-4ccc-8ccc-cccccccccccc"]);

    vi.mocked(listWriteExtraConnections).mockResolvedValue([
      {
        ref: "workspace:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        provider: "google",
        connectionId: "g-1",
        providerConfigKey: "google"
      },
      {
        ref: "workspace:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        provider: "microsoft",
        connectionId: "m-1",
        providerConfigKey: "outlook"
      }
    ]);
    vi.mocked(workspaceProxyForBusiness)
      .mockResolvedValueOnce(null as never)
      .mockResolvedValueOnce({ data: null } as never);
    const missing = await mirrorBookingToWriteExtras(BIZ, EVENT);
    expect(missing.written).toEqual([]);
    expect(missing.failures).toHaveLength(2);

    vi.mocked(workspaceProxyForBusiness).mockRejectedValueOnce("string down");
    vi.mocked(listWriteExtraConnections).mockResolvedValue([
      {
        ref: "workspace:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        provider: "google",
        connectionId: "g-1",
        providerConfigKey: "google"
      }
    ]);
    const thrown = await mirrorBookingToWriteExtras(BIZ, EVENT);
    expect(thrown.failures).toEqual(["workspace:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"]);
  });

  it("copies onto the busy-read account once, even when that account is also an extra", async () => {
    const owner = {
      ref: "workspace:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      provider: "google" as const,
      connectionId: "g-1",
      providerConfigKey: "google"
    };
    vi.mocked(ownerCopyConnection).mockResolvedValue(owner);
    vi.mocked(listWriteExtraConnections).mockResolvedValue([owner]);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "copy-1" } } as never);
    const result = await mirrorBookingToWriteExtras(BIZ, EVENT);
    expect(result.written).toEqual([owner.ref]);
    expect(result.events).toEqual([
      {
        role: "owner",
        provider: "google",
        calendarId: "primary",
        eventId: "copy-1",
        accountRef: owner.ref,
        accountEmail: null,
        connectionId: "g-1",
        providerConfigKey: "google"
      }
    ]);
    expect(vi.mocked(workspaceProxyForBusiness)).toHaveBeenCalledTimes(1);
  });

  it("still copies checked calendars when the owner lookup fails", async () => {
    vi.mocked(ownerCopyConnection).mockRejectedValueOnce(new Error("owner down"));
    vi.mocked(listWriteExtraConnections).mockResolvedValue([
      {
        ref: "workspace:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        provider: "google",
        connectionId: "g-1",
        providerConfigKey: "google"
      }
    ]);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "g-event" } } as never);
    const failed = await mirrorBookingToWriteExtras(BIZ, EVENT);
    expect(failed.written).toEqual(["workspace:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"]);
    expect(failed.events[0]?.role).toBe("extra");

    vi.mocked(ownerCopyConnection).mockRejectedValueOnce("owner string");
    vi.mocked(listWriteExtraConnections).mockResolvedValue([]);
    const empty = await mirrorBookingToWriteExtras(BIZ, EVENT);
    expect(empty).toEqual({ written: [], failures: [], events: [] });
  });

  it("treats a CalDAV success without an event id as a failed copy", async () => {
    vi.mocked(listWriteExtraConnections).mockResolvedValue([
      {
        ref: "caldav:cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        provider: "caldav",
        connectionId: "cd",
        providerConfigKey: "caldav-direct"
      }
    ]);
    vi.mocked(bookCaldavAppointment).mockResolvedValue({ ok: true, data: {} });
    const missing = await mirrorBookingToWriteExtras(BIZ, EVENT);
    expect(missing.written).toEqual([]);
    expect(missing.failures).toEqual(["caldav:cccccccc-cccc-4ccc-8ccc-cccccccccccc"]);
  });

  it("does not copy a connection that already received the booking", async () => {
    const owner = {
      ref: "workspace:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      provider: "google" as const,
      connectionId: "g-1",
      providerConfigKey: "google"
    };
    const other = {
      ref: "workspace:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      provider: "google" as const,
      connectionId: "g-2",
      providerConfigKey: "google"
    };
    const sameIdOtherKey = {
      ref: "workspace:cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      provider: "microsoft" as const,
      connectionId: "g-1",
      providerConfigKey: "outlook"
    };
    vi.mocked(ownerCopyConnection).mockResolvedValue(owner);
    vi.mocked(listWriteExtraConnections).mockResolvedValue([other, sameIdOtherKey]);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "copy" } } as never);
    const result = await mirrorBookingToWriteExtras(BIZ, EVENT, {
      connectionId: "g-1",
      providerConfigKey: "google"
    });
    expect(result.written).toEqual([other.ref, sameIdOtherKey.ref]);
    expect(result.events.map((event) => event.role)).toEqual(["extra", "extra"]);
    expect(vi.mocked(workspaceProxyForBusiness)).toHaveBeenCalledTimes(2);

    vi.mocked(workspaceProxyForBusiness).mockClear();
    const skipped = await mirrorBookingToWriteExtras(BIZ, EVENT, null);
    expect(skipped.written).toEqual([other.ref, sameIdOtherKey.ref, owner.ref]);
    expect(vi.mocked(workspaceProxyForBusiness)).toHaveBeenCalledTimes(3);
  });
});
