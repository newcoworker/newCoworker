import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn() } }));
vi.mock("@/lib/supabase/server", () => ({ createSupabaseServiceClient: vi.fn() }));
vi.mock("@/lib/workspace/proxy", () => ({ workspaceProxyStatusForBusiness: vi.fn() }));
vi.mock("@/lib/calendar-tools/caldav", () => ({
  cancelCaldavAppointment: vi.fn(),
  rescheduleCaldavAppointment: vi.fn()
}));

import { cancelCaldavAppointment, rescheduleCaldavAppointment } from "@/lib/calendar-tools/caldav";
import { wallClockInZone } from "@/lib/calendar-tools/wall-clock";
import type { WrittenCalendarRecord } from "@/lib/calendar-tools/write-account";
import {
  parkFailedCopyRows,
  recordClaimPreservingCalendars,
  syncWrittenCalendarsForEvent,
  writtenCalendarsAfterProviderChange
} from "@/lib/calendar-tools/written-calendar-sync";
import { logger } from "@/lib/logger";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { workspaceProxyStatusForBusiness } from "@/lib/workspace/proxy";

const BIZ = "11111111-1111-4111-8111-111111111111";
const START = "2026-08-01T15:00:00.000Z";
const END = "2026-08-01T15:30:00.000Z";
const RESCHEDULE = { kind: "reschedule" as const, startIso: START, endIso: END };
const sleep = vi.fn(async () => {});

type Scripted = { data?: unknown; error?: { message: string } | null };

function record(over: Partial<WrittenCalendarRecord> = {}): WrittenCalendarRecord {
  return {
    role: "owner",
    provider: "google",
    calendarId: "primary",
    eventId: "copy-1",
    accountRef: null,
    accountEmail: "owner@example.com",
    connectionId: "conn-owner",
    providerConfigKey: "google-calendar",
    ...over
  };
}

function makeDb(results: Scripted[]) {
  const calls: Array<{ table: string; name: string; args: unknown[] }> = [];
  let idx = 0;
  const next = () => results[idx++] ?? { data: null, error: null };
  const from = (table: string) => {
    const builder: Record<string, unknown> = {};
    for (const name of ["select", "update", "delete", "eq"]) {
      builder[name] = (...args: unknown[]) => {
        calls.push({ table, name, args });
        return builder;
      };
    }
    builder["then"] = (resolve: (value: unknown) => unknown) => Promise.resolve(next()).then(resolve);
    return builder;
  };
  return { db: { from }, calls };
}

function scriptClient(results: Scripted[]) {
  const made = makeDb(results);
  vi.mocked(createSupabaseServiceClient).mockResolvedValue(made.db as never);
  return made;
}

beforeEach(() => {
  vi.clearAllMocks();
  sleep.mockClear();
  vi.mocked(workspaceProxyStatusForBusiness).mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("syncWrittenCalendarsForEvent", () => {
  it("moves a Google copy and a Microsoft copy onto the new time", async () => {
    const google = record({ calendarId: "cal/id", eventId: "ev/1" });
    const microsoft = record({
      provider: "microsoft",
      calendarId: "team/cal",
      eventId: "ms/1",
      connectionId: "conn-ms",
      providerConfigKey: "microsoft-calendar"
    });
    const primary = record({
      role: "extra",
      provider: "microsoft",
      eventId: "ms-primary",
      connectionId: "conn-ms",
      providerConfigKey: "microsoft-calendar"
    });
    const booking = record({ role: "booking", eventId: "evt-1" });
    scriptClient([{ data: [{ id: "row-1", written_calendars: [booking, google, microsoft, primary] }], error: null }]);
    vi.mocked(workspaceProxyStatusForBusiness).mockResolvedValue({ status: 200, data: {} });

    const kept = await syncWrittenCalendarsForEvent(BIZ, "evt-1", RESCHEDULE, sleep);

    expect(kept).toEqual([booking, google, microsoft, primary]);
    expect(workspaceProxyStatusForBusiness).toHaveBeenCalledTimes(3);
    expect(workspaceProxyStatusForBusiness).toHaveBeenCalledWith(
      BIZ,
      { connectionId: "conn-owner", providerConfigKey: "google-calendar" },
      {
        endpoint: "/calendar/v3/calendars/cal%2Fid/events/ev%2F1",
        method: "PATCH",
        params: { sendUpdates: "none" },
        data: {
          start: { dateTime: START, timeZone: "UTC" },
          end: { dateTime: END, timeZone: "UTC" }
        }
      }
    );
    expect(workspaceProxyStatusForBusiness).toHaveBeenCalledWith(
      BIZ,
      { connectionId: "conn-ms", providerConfigKey: "microsoft-calendar" },
      {
        endpoint: "/v1.0/me/calendars/team%2Fcal/events/ms%2F1",
        method: "PATCH",
        data: {
          start: { dateTime: wallClockInZone(new Date(START), "UTC"), timeZone: "UTC" },
          end: { dateTime: wallClockInZone(new Date(END), "UTC"), timeZone: "UTC" }
        }
      }
    );
    expect(workspaceProxyStatusForBusiness).toHaveBeenCalledWith(
      BIZ,
      { connectionId: "conn-ms", providerConfigKey: "microsoft-calendar" },
      {
        endpoint: "/v1.0/me/events/ms-primary",
        method: "PATCH",
        data: {
          start: { dateTime: wallClockInZone(new Date(START), "UTC"), timeZone: "UTC" },
          end: { dateTime: wallClockInZone(new Date(END), "UTC"), timeZone: "UTC" }
        }
      }
    );
    expect(sleep).not.toHaveBeenCalled();
  });

  it("leaves the ledger alone when every kept copy is already stored that way", async () => {
    const booking = record({ role: "booking", eventId: "evt-1" });
    const owner = record();
    const { calls } = scriptClient([{ data: [{ id: "row-1", written_calendars: [booking, owner] }], error: null }]);
    vi.mocked(workspaceProxyStatusForBusiness).mockResolvedValue({ status: 204, data: null });

    const kept = await syncWrittenCalendarsForEvent(BIZ, " evt-1 ", RESCHEDULE, sleep);

    expect(kept).toEqual([booking, owner]);
    expect(calls.filter((call) => call.name === "update")).toHaveLength(0);
  });

  it("deletes every copy, and treats 404 and 410 as already gone", async () => {
    const booking = record({ role: "booking", eventId: "evt-1" });
    const missing = record({ eventId: "gone-404" });
    const gone = record({
      role: "mirror",
      provider: "microsoft",
      eventId: "gone-410",
      connectionId: "conn-ms",
      providerConfigKey: "microsoft-calendar"
    });
    const { calls } = scriptClient([
      { data: [{ id: "row-1", written_calendars: [booking, missing, gone] }], error: null },
      { error: null }
    ]);
    vi.mocked(workspaceProxyStatusForBusiness).mockImplementation(async (_business, _link, req) => {
      const endpoint = (req as { endpoint: string }).endpoint;
      return { status: endpoint.includes("gone-410") ? 410 : 404, data: null };
    });

    const kept = await syncWrittenCalendarsForEvent(BIZ, "evt-1", { kind: "cancel" }, sleep);

    expect(kept).toEqual([booking]);
    expect(workspaceProxyStatusForBusiness).toHaveBeenCalledTimes(2);
    expect(sleep).not.toHaveBeenCalled();
    const googleDelete = vi.mocked(workspaceProxyStatusForBusiness).mock.calls.find((call) =>
      String((call[2] as { endpoint: string }).endpoint).includes("gone-404")
    );
    expect(googleDelete?.[2]).toMatchObject({
      method: "DELETE",
      params: { sendUpdates: "none" }
    });
    const microsoftDelete = vi.mocked(workspaceProxyStatusForBusiness).mock.calls.find((call) =>
      String((call[2] as { endpoint: string }).endpoint).includes("gone-410")
    );
    expect(microsoftDelete?.[2]).toEqual({
      endpoint: "/v1.0/me/events/gone-410",
      method: "DELETE"
    });
    expect(calls.find((call) => call.name === "update")?.args[0]).toEqual({
      written_calendars: [booking]
    });
  });

  it("keeps a copy that fails and drops one that succeeded when cancelling", async () => {
    const booking = record({ role: "booking", eventId: "evt-1" });
    const ok = record({ eventId: "copy-ok" });
    const failed = record({ role: "extra", eventId: "copy-bad" });
    const { calls } = scriptClient([
      { data: [{ id: "row-1", written_calendars: [booking, ok, failed] }], error: null },
      { error: null }
    ]);
    vi.mocked(workspaceProxyStatusForBusiness).mockImplementation(async (_business, _link, req) => {
      const endpoint = (req as { endpoint: string }).endpoint;
      if (endpoint.includes("copy-ok")) return { status: 200, data: {} };
      return { status: 500, data: {} };
    });

    const kept = await syncWrittenCalendarsForEvent(BIZ, "evt-1", { kind: "cancel" }, sleep);

    expect(kept).toEqual([booking, failed]);
    expect(workspaceProxyStatusForBusiness).toHaveBeenCalledTimes(4);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(250);
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: gave up",
      expect.objectContaining({ eventId: "copy-bad", businessId: BIZ })
    );
    expect(calls.find((call) => call.name === "update")?.args[0]).toEqual({
      written_calendars: [booking, failed]
    });
  });

  it("keeps both copies when a reschedule only partly succeeds", async () => {
    const ok = record({ eventId: "copy-ok" });
    const failed = record({ role: "extra", eventId: "copy-bad" });
    scriptClient([{ data: [{ id: "row-1", written_calendars: [ok, failed] }], error: null }]);
    vi.mocked(workspaceProxyStatusForBusiness).mockImplementation(async (_business, _link, req) => {
      const endpoint = (req as { endpoint: string }).endpoint;
      if (endpoint.includes("copy-ok")) return { status: 200, data: {} };
      return { status: 500, data: {} };
    });

    const kept = await syncWrittenCalendarsForEvent(BIZ, "evt-1", RESCHEDULE, sleep);

    expect(kept).toEqual([ok, failed]);
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: gave up",
      expect.objectContaining({ eventId: "copy-bad" })
    );
  });

  it("retries a null response, a thrown Error, and a thrown string", async () => {
    const owner = record();
    scriptClient([{ data: [{ id: "row-1", written_calendars: [owner] }], error: null }]);
    vi.mocked(workspaceProxyStatusForBusiness)
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("net"))
      .mockResolvedValueOnce({ status: 200, data: {} });

    const kept = await syncWrittenCalendarsForEvent(BIZ, "evt-1", { kind: "cancel" }, sleep);

    expect(kept).toEqual([]);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: attempt failed",
      expect.objectContaining({ status: null, attempt: 1 })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: attempt threw",
      expect.objectContaining({ error: "net" })
    );
  });

  it("retries a CalDAV cancel, including a result with no detail", async () => {
    const copy = record({ provider: "caldav", eventId: "ics-1", connectionId: null, providerConfigKey: null });
    const { calls } = scriptClient([
      { data: [{ id: "row-1", written_calendars: [copy] }], error: null },
      { error: null }
    ]);
    vi.mocked(cancelCaldavAppointment)
      .mockResolvedValueOnce({ ok: false } as never)
      .mockResolvedValueOnce({ ok: false, detail: "calendar_cancel_failed" } as never)
      .mockResolvedValueOnce({ ok: true, data: { canceled: true } } as never);

    const kept = await syncWrittenCalendarsForEvent(BIZ, "evt-1", { kind: "cancel" }, sleep);

    expect(kept).toEqual([]);
    expect(cancelCaldavAppointment).toHaveBeenCalledTimes(3);
    expect(cancelCaldavAppointment).toHaveBeenCalledWith(BIZ, "ics-1");
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: attempt failed",
      expect.objectContaining({ detail: null })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: attempt failed",
      expect.objectContaining({ detail: "calendar_cancel_failed" })
    );
    expect(calls.find((call) => call.name === "update")?.args[0]).toEqual({ written_calendars: [] });
  });

  it("retries a CalDAV reschedule and keeps the copy once it moves", async () => {
    const copy = record({ provider: "caldav", eventId: "ics-2" });
    scriptClient([{ data: [{ id: "row-1", written_calendars: [copy] }], error: null }]);
    vi.mocked(rescheduleCaldavAppointment)
      .mockResolvedValueOnce({ ok: false, detail: "calendar_reschedule_failed" } as never)
      .mockResolvedValueOnce({ ok: false } as never)
      .mockResolvedValueOnce({ ok: true, data: { rescheduled: true } } as never);

    const kept = await syncWrittenCalendarsForEvent(BIZ, "evt-1", RESCHEDULE, sleep);

    expect(kept).toEqual([copy]);
    expect(rescheduleCaldavAppointment).toHaveBeenCalledTimes(3);
    expect(rescheduleCaldavAppointment).toHaveBeenLastCalledWith(BIZ, "ics-2", START, END);
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: attempt failed",
      expect.objectContaining({ detail: "calendar_reschedule_failed" })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: attempt failed",
      expect.objectContaining({ detail: null, attempt: 2 })
    );
  });

  it("retries a CalDAV call that throws", async () => {
    const copy = record({ provider: "caldav", eventId: "ics-throw" });
    scriptClient([{ data: [{ id: "row-1", written_calendars: [copy] }], error: null }]);
    vi.mocked(rescheduleCaldavAppointment)
      .mockRejectedValueOnce(new Error("caldav down"))
      .mockResolvedValueOnce({ ok: true, data: { rescheduled: true } } as never);

    const kept = await syncWrittenCalendarsForEvent(BIZ, "evt-1", RESCHEDULE, sleep);

    expect(kept).toEqual([copy]);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: attempt threw",
      expect.objectContaining({ error: "caldav down" })
    );
  });

  it("gives up on a CalDAV copy after three failures", async () => {
    const copy = record({ provider: "caldav", eventId: "ics-fail" });
    scriptClient([{ data: [{ id: "row-1", written_calendars: [copy] }], error: null }]);
    vi.mocked(cancelCaldavAppointment).mockResolvedValue({
      ok: false,
      detail: "calendar_cancel_failed"
    } as never);

    const kept = await syncWrittenCalendarsForEvent(BIZ, "evt-1", { kind: "cancel" }, sleep);

    expect(kept).toEqual([copy]);
    expect(cancelCaldavAppointment).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: gave up",
      expect.objectContaining({ eventId: "ics-fail", businessId: BIZ })
    );
  });

  it("treats a missing CalDAV event as gone without retrying", async () => {
    const copy = record({ provider: "caldav", eventId: "ics-gone" });
    scriptClient([
      { data: [{ id: "row-1", written_calendars: [copy] }], error: null },
      { error: null }
    ]);
    vi.mocked(rescheduleCaldavAppointment).mockResolvedValue({
      ok: false,
      detail: "booking_not_found"
    } as never);

    const kept = await syncWrittenCalendarsForEvent(BIZ, "evt-1", RESCHEDULE, sleep);

    expect(kept).toEqual([]);
    expect(rescheduleCaldavAppointment).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("logs once and keeps a copy whose provider or connection cannot be called", async () => {
    const unknown = record({ provider: "vagaro", eventId: "vag-1" });
    const noConnection = record({ eventId: "no-conn", connectionId: null, providerConfigKey: "google-calendar" });
    const noKey = record({ role: "extra", eventId: "no-key", connectionId: "conn-owner", providerConfigKey: null });
    scriptClient([
      { data: [{ id: "row-1", written_calendars: [unknown, noConnection, noKey] }], error: null }
    ]);

    const kept = await syncWrittenCalendarsForEvent(BIZ, "evt-1", { kind: "cancel" }, sleep);

    expect(kept).toEqual([unknown, noConnection, noKey]);
    expect(workspaceProxyStatusForBusiness).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: provider has no copy api",
      expect.objectContaining({ provider: "vagaro" })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: no connection",
      expect.objectContaining({ eventId: "no-conn" })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: no connection",
      expect.objectContaining({ eventId: "no-key" })
    );
  });

  it("returns nothing for a blank event id, a failed read, or an empty ledger", async () => {
    expect(await syncWrittenCalendarsForEvent(BIZ, "  ", RESCHEDULE, sleep)).toEqual([]);
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();

    scriptClient([{ data: null, error: { message: "nope" } }]);
    expect(await syncWrittenCalendarsForEvent(BIZ, "evt-1", RESCHEDULE, sleep)).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: ledger read failed",
      expect.objectContaining({ error: "nope" })
    );

    vi.mocked(createSupabaseServiceClient).mockRejectedValueOnce(new Error("no env"));
    expect(await syncWrittenCalendarsForEvent(BIZ, "evt-1", RESCHEDULE, sleep)).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: ledger read threw",
      expect.objectContaining({ error: "no env" })
    );

    vi.mocked(createSupabaseServiceClient).mockRejectedValueOnce("raw read");
    expect(await syncWrittenCalendarsForEvent(BIZ, "evt-1", RESCHEDULE, sleep)).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: ledger read threw",
      expect.objectContaining({ error: "raw read" })
    );

    scriptClient([{ data: null, error: null }]);
    expect(await syncWrittenCalendarsForEvent(BIZ, "evt-1", { kind: "cancel" }, sleep)).toEqual([]);
    expect(workspaceProxyStatusForBusiness).not.toHaveBeenCalled();
  });

  it("rewrites a junk ledger value and skips the update when nothing changed", async () => {
    const booking = record({ role: "booking", eventId: "evt-1" });
    const { calls } = scriptClient([
      {
        data: [
          { id: "row-junk", written_calendars: { nope: true } },
          { id: "row-same", written_calendars: [booking] }
        ],
        error: null
      },
      { error: null }
    ]);

    const kept = await syncWrittenCalendarsForEvent(BIZ, "evt-1", { kind: "cancel" }, sleep);

    expect(kept).toEqual([booking]);
    const updates = calls.filter((call) => call.name === "update");
    expect(updates).toHaveLength(1);
    expect(updates[0].args[0]).toEqual({ written_calendars: [] });
    expect(calls.filter((call) => call.name === "eq").map((call) => call.args)).toContainEqual(["id", "row-junk"]);
  });

  it("retries a ledger update and still returns the list when the update gives up", async () => {
    const booking = record({ role: "booking", eventId: "evt-1" });
    const owner = record();
    const { calls } = scriptClient([
      { data: [{ id: "row-1", written_calendars: [booking, owner] }], error: null },
      { error: { message: "lock" } },
      { error: null }
    ]);
    vi.mocked(workspaceProxyStatusForBusiness).mockResolvedValue({ status: 404, data: null });

    const kept = await syncWrittenCalendarsForEvent(BIZ, "evt-1", { kind: "cancel" }, sleep);

    expect(kept).toEqual([booking]);
    expect(calls.filter((call) => call.name === "update")).toHaveLength(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: ledger update failed",
      expect.objectContaining({ claimId: "row-1", error: "lock", attempt: 1 })
    );
  });

  it("retries a thrown ledger update, then gives up without hiding the in-memory list", async () => {
    const booking = record({ role: "booking", eventId: "evt-1" });
    const owner = record();
    const { db } = makeDb([
      { data: [{ id: "row-1", written_calendars: [booking, owner] }], error: null },
      { error: { message: "1" } },
      { error: { message: "2" } },
      { error: { message: "3" } }
    ]);
    vi.mocked(createSupabaseServiceClient)
      .mockResolvedValueOnce(db as never)
      .mockRejectedValueOnce(new Error("persist down"))
      .mockResolvedValue(db as never);
    vi.mocked(workspaceProxyStatusForBusiness).mockResolvedValue({ status: 404, data: null });

    const kept = await syncWrittenCalendarsForEvent(BIZ, "evt-1", { kind: "cancel" }, sleep);

    expect(kept).toEqual([booking]);
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: ledger update threw",
      expect.objectContaining({ error: "persist down" })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: ledger update gave up",
      expect.objectContaining({ claimId: "row-1" })
    );
  });

  it("waits between attempts when the caller does not inject a sleep", async () => {
    const owner = record();
    scriptClient([{ data: [{ id: "row-1", written_calendars: [owner] }], error: null }]);
    vi.mocked(workspaceProxyStatusForBusiness).mockResolvedValue({ status: 500, data: null });
    vi.useFakeTimers();

    const pending = syncWrittenCalendarsForEvent(BIZ, "evt-1", { kind: "cancel" });
    await vi.runAllTimersAsync();
    const kept = await pending;

    expect(kept).toEqual([owner]);
    expect(workspaceProxyStatusForBusiness).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: gave up",
      expect.objectContaining({ eventId: "copy-1" })
    );
  });
});

describe("writtenCalendarsAfterProviderChange", () => {
  it("cancels, keeps, and moves, and reads when a move has no end", async () => {
    const owner = record();
    expect(await writtenCalendarsAfterProviderChange(BIZ, "  ", { kind: "cancel" })).toEqual([]);

    scriptClient([
      { data: [{ id: "row-1", written_calendars: [owner] }, { id: "row-2", written_calendars: "junk" }], error: null }
    ]);
    const kept = await writtenCalendarsAfterProviderChange(BIZ, "evt-1", { kind: "keep" }, sleep);
    expect(kept).toEqual([owner]);
    expect(workspaceProxyStatusForBusiness).not.toHaveBeenCalled();

    scriptClient([{ data: [{ id: "row-1", written_calendars: [owner] }], error: null }]);
    vi.mocked(workspaceProxyStatusForBusiness).mockResolvedValue({ status: 200, data: {} });
    const moved = await writtenCalendarsAfterProviderChange(
      BIZ,
      "evt-1",
      { kind: "move", startIso: START, endIso: END },
      sleep
    );
    expect(moved).toEqual([owner]);
    expect(workspaceProxyStatusForBusiness).toHaveBeenCalledWith(
      BIZ,
      expect.anything(),
      expect.objectContaining({ method: "PATCH" })
    );

    scriptClient([{ data: [{ id: "row-1", written_calendars: [owner] }], error: null }]);
    vi.mocked(workspaceProxyStatusForBusiness).mockClear();
    const unread = await writtenCalendarsAfterProviderChange(
      BIZ,
      "evt-1",
      { kind: "move", startIso: START, endIso: null },
      sleep
    );
    expect(unread).toEqual([owner]);
    expect(workspaceProxyStatusForBusiness).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: move has no end, leaving the copies",
      expect.objectContaining({ businessId: BIZ, eventId: "evt-1" })
    );
  });

  it("deletes copies on a provider cancel", async () => {
    const owner = record();
    scriptClient([
      { data: [{ id: "row-1", written_calendars: [owner] }], error: null },
      { error: null }
    ]);
    vi.mocked(workspaceProxyStatusForBusiness).mockResolvedValue({ status: 200, data: {} });

    const kept = await writtenCalendarsAfterProviderChange(BIZ, "evt-1", { kind: "cancel" }, sleep);

    expect(kept).toEqual([]);
    expect(workspaceProxyStatusForBusiness).toHaveBeenCalledWith(
      BIZ,
      expect.anything(),
      expect.objectContaining({ method: "DELETE" })
    );
  });

  it("returns nothing when the read of an unchanged appointment fails", async () => {
    scriptClient([{ data: null, error: { message: "down" } }]);
    expect(
      await writtenCalendarsAfterProviderChange(BIZ, "evt-1", { kind: "keep" }, sleep)
    ).toEqual([]);
  });
});

describe("parkFailedCopyRows", () => {
  const parked = {
    start_at: "1970-01-01T00:00:00.000Z",
    manage_token: null
  };

  it("does nothing when every remaining record is the booking itself", async () => {
    await parkFailedCopyRows(BIZ, "evt-1", [record({ role: "booking" })], sleep);
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
  });

  it("logs and skips when the event id is blank", async () => {
    await parkFailedCopyRows(BIZ, "  ", [record()], sleep);
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: cancel left copies with no event id",
      expect.objectContaining({ businessId: BIZ, copyEventIds: ["copy-1"] })
    );
  });

  it("logs when the ledger read fails or finds no row", async () => {
    scriptClient([{ data: null, error: { message: "read down" } }]);
    await parkFailedCopyRows(BIZ, "evt-1", [record()], sleep);
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: cancel left copies but no ledger row",
      expect.objectContaining({ eventId: "evt-1", copyEventIds: ["copy-1"] })
    );

    scriptClient([{ data: [], error: null }]);
    await parkFailedCopyRows(BIZ, "evt-1", [record()], sleep);
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: ledger read failed",
      expect.objectContaining({ error: "read down" })
    );
  });

  it("parks the row's own copies and deletes a sibling that has none", async () => {
    const own = record({ eventId: "on-row" });
    const memory = record({ eventId: "in-memory" });
    const booking = record({ role: "booking", eventId: "evt-1" });
    const { calls } = scriptClient([
      {
        data: [
          { id: "row-copy", written_calendars: [booking, own] },
          { id: "row-clear", written_calendars: [booking] }
        ],
        error: null
      },
      { error: null },
      { error: null }
    ]);

    await parkFailedCopyRows(BIZ, " evt-1 ", [memory], sleep);

    expect(calls.find((call) => call.name === "update")?.args[0]).toEqual({
      ...parked,
      written_calendars: [own],
      attendee_key: "copy-retry:row-copy"
    });
    expect(calls.find((call) => call.name === "delete")).toBeTruthy();
    expect(calls.filter((call) => call.name === "eq").some((call) => call.args[0] === "id" && call.args[1] === "row-clear")).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: parked copies that failed to delete",
      { claimId: "row-copy", copyEventIds: ["on-row"] }
    );
  });

  it("parks the in-memory copies when the row has not stored them yet", async () => {
    const pending = record({ eventId: "in-memory" });
    const { calls } = scriptClient([
      {
        data: [
          { id: "row-1", written_calendars: null },
          { id: "row-2", written_calendars: "junk" }
        ],
        error: null
      },
      { error: null },
      { error: null }
    ]);

    await parkFailedCopyRows(BIZ, "evt-1", [pending], sleep);

    expect(calls.find((call) => call.name === "update")?.args[0]).toEqual({
      ...parked,
      written_calendars: [pending],
      attendee_key: "copy-retry:row-1"
    });
    expect(calls.filter((call) => call.name === "eq").some((call) => call.args[1] === "row-2")).toBe(true);
  });

  it("retries a failed park update, a thrown Error, and a thrown string", async () => {
    const owner = record();
    const made = makeDb([
      { data: [{ id: "row-1", written_calendars: [owner] }], error: null },
      { error: null }
    ]);
    vi.mocked(createSupabaseServiceClient)
      .mockResolvedValueOnce(made.db as never)
      .mockRejectedValueOnce(new Error("down"))
      .mockRejectedValueOnce("down-string")
      .mockResolvedValue(made.db as never);

    await parkFailedCopyRows(BIZ, "evt-1", [owner], sleep);

    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(250);
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: park update threw",
      expect.objectContaining({ error: "down", attempt: 1 })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: park update threw",
      expect.objectContaining({ error: "down-string", attempt: 2 })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: parked copies that failed to delete",
      { claimId: "row-1", copyEventIds: ["copy-1"] }
    );
  });

  it("retries a park error and gives up after three failures", async () => {
    const owner = record();
    scriptClient([
      { data: [{ id: "row-1", written_calendars: [owner] }], error: null },
      { error: { message: "busy" } },
      { error: { message: "busy" } },
      { error: { message: "busy" } }
    ]);

    await parkFailedCopyRows(BIZ, "evt-1", [owner], sleep);

    expect(sleep).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: park update failed",
      expect.objectContaining({ error: "busy", attempt: 3 })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "written calendar copy: could not park failed copies",
      { claimId: "row-1", copyEventIds: ["copy-1"] }
    );
  });
});

describe("recordClaimPreservingCalendars", () => {
  it("uses the 4-argument call for an empty list and passes a non-empty list through", async () => {
    const owner = record();
    const recordClaim = vi.fn(async () => {});

    await recordClaimPreservingCalendars(recordClaim, BIZ, "phone:+1", START, "evt-1", []);
    expect(recordClaim).toHaveBeenCalledWith(BIZ, "phone:+1", START, "evt-1");
    expect(recordClaim.mock.calls[0]).toHaveLength(4);

    await recordClaimPreservingCalendars(recordClaim, BIZ, "phone:+1", START, "evt-1", [owner]);
    expect(recordClaim).toHaveBeenLastCalledWith(BIZ, "phone:+1", START, "evt-1", [owner]);
  });
});
