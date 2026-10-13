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

import { workspaceProxyForBusiness } from "@/lib/workspace/proxy";
import { bookCaldavAppointment } from "@/lib/calendar-tools/caldav";
import { listWriteExtraConnections } from "@/lib/calendar-tools/busy-source-store";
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
    expect(load).toEqual({ written: [], failures: [] });

    vi.mocked(listWriteExtraConnections).mockRejectedValueOnce(new Error("load error"));
    const loadError = await mirrorBookingToWriteExtras(BIZ, EVENT);
    expect(loadError).toEqual({ written: [], failures: [] });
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
});
