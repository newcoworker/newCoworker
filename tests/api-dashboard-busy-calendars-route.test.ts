/**
 * Bookings setting: which connected accounts block open times.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ getAuthUser: vi.fn(), requireBusinessRole: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({ rateLimit: vi.fn(() => ({ success: true })) }));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/voice-tools/connections", () => ({ resolveCalendarConnection: vi.fn() }));
vi.mock("@/lib/calendar-tools/shared-calendar", () => ({
  getSharedCalendar: vi.fn(),
  SHARED_CALENDAR_NAME: "shared"
}));
vi.mock("@/lib/calendar-tools/booking-write-target", () => ({
  describeBookingWrite: vi.fn()
}));
vi.mock("@/lib/calendar-tools/busy-source-store", () => ({
  listBusySourceAccounts: vi.fn(),
  listSelectedBusyConnections: vi.fn(),
  saveCalendarAccess: vi.fn(),
  ensureCalendarAccess: vi.fn()
}));
vi.mock("@/lib/calendar-tools/scheduling-access", () => ({
  listSchedulingCalendarChoices: vi.fn(async () => [])
}));
vi.mock("@/lib/calendar-tools/busy-source-read", () => ({
  readSelectedConnectionPrimaryBusy: vi.fn()
}));

import { GET, PUT } from "@/app/api/dashboard/booking-page/busy-calendars/route";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { resolveCalendarConnection } from "@/lib/voice-tools/connections";
import { getSharedCalendar } from "@/lib/calendar-tools/shared-calendar";
import { describeBookingWrite } from "@/lib/calendar-tools/booking-write-target";
import {
  ensureCalendarAccess,
  listBusySourceAccounts,
  listSelectedBusyConnections,
  saveCalendarAccess
} from "@/lib/calendar-tools/busy-source-store";
import { readSelectedConnectionPrimaryBusy } from "@/lib/calendar-tools/busy-source-read";
import { logger } from "@/lib/logger";

const BIZ = "11111111-1111-4111-8111-111111111111";
const BASE = "http://localhost/api/dashboard/booking-page/busy-calendars";
const GOOGLE = {
  provider: "google",
  connectionId: "conn-1",
  providerConfigKey: "google"
};
const BOOKING_REF = "workspace:22222222-2222-4222-8222-222222222222";
const EXTRA_REF = "workspace:33333333-3333-4333-8333-333333333333";
const EXTRA_LINK = {
  ref: EXTRA_REF,
  provider: "google" as const,
  connectionId: "nango-extra",
  providerConfigKey: "google"
};

function quietWrite() {
  return {
    canonical: null,
    inviteEmail: null,
    skipSharedCreate: false,
    writeCalendarId: null,
    writeCalendarName: null,
    writeAccountEmail: null,
    writeAccountRef: null,
    chosenWriteAccountRef: null,
    busyReadEmail: null,
    busyReadRef: null,
    mismatch: false,
    ownerCopy: false,
    ownerCopyRef: null,
    ownerWriteSuppressed: false,
    writeAccountChoices: [] as Array<{ ref: string; email: string | null; provider: string; label: string }>
  };
}

const QUIET_PAYLOAD = {
  writeCalendarName: "shared",
  writeAccountEmail: null,
  writeAccountRef: null,
  chosenWriteAccountRef: null,
  busyReadEmail: null,
  busyReadRef: null,
  mismatch: false,
  ownerCopy: false,
  ownerWriteSuppressed: false,
  writeAccountChoices: [],
  inviteEmail: null
};

function accountsWithExtra() {
  return {
    booking: GOOGLE,
    accounts: [
      {
        ref: BOOKING_REF,
        provider: "google" as const,
        label: "Google: owner@example.com",
        email: "owner@example.com",
        alwaysIncluded: true,
        selected: true,
        needsReauth: false
      },
      {
        ref: EXTRA_REF,
        provider: "google" as const,
        label: "Google: other@example.com",
        email: "other@example.com",
        alwaysIncluded: false,
        selected: false,
        needsReauth: false
      }
    ]
  };
}

function get(): Promise<Response> {
  return GET(new Request(`${BASE}?businessId=${BIZ}`));
}

function put(body: unknown): Promise<Response> {
  return PUT(
    new Request(`${BASE}?businessId=${BIZ}`, {
      method: "PUT",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" }
    })
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getAuthUser).mockResolvedValue({ id: "u-1", isAdmin: false } as never);
  vi.mocked(requireBusinessRole).mockResolvedValue(undefined as never);
  vi.mocked(rateLimit).mockReturnValue({ success: true } as never);
  vi.mocked(resolveCalendarConnection).mockResolvedValue(GOOGLE as never);
  vi.mocked(getSharedCalendar).mockResolvedValue({ calendarId: "shared-cal" } as never);
  vi.mocked(listBusySourceAccounts).mockResolvedValue({ booking: GOOGLE, accounts: [] } as never);
  vi.mocked(listSelectedBusyConnections).mockResolvedValue({ connections: [], stale: false });
  vi.mocked(ensureCalendarAccess).mockResolvedValue({
    readExclusions: [],
    writeExtras: [],
    legacyIncludes: []
  });
  vi.mocked(saveCalendarAccess).mockResolvedValue({ ok: true });
  vi.mocked(readSelectedConnectionPrimaryBusy).mockResolvedValue({ busy: [], complete: true });
  vi.mocked(describeBookingWrite).mockResolvedValue(quietWrite());
});

describe("GET /api/dashboard/booking-page/busy-calendars", () => {
  it("returns connected accounts, the booking account email, and the write calendar", async () => {
    vi.mocked(listBusySourceAccounts).mockResolvedValue(accountsWithExtra() as never);
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      data: {
        provider: "google",
        accountEmail: "owner@example.com",
        accounts: [
          { ...accountsWithExtra().accounts[0], write: true, canWrite: false },
          { ...accountsWithExtra().accounts[1], write: false, canWrite: true }
        ],
        accountWarnings: [],
        staleAccounts: false,
        writeCalendarId: "shared-cal",
        ...QUIET_PAYLOAD
      }
    });
    expect(requireBusinessRole).toHaveBeenCalledWith(BIZ, "manage_settings");
  });

  it("lets an admin skip the role check", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({ id: "admin", isAdmin: true } as never);
    vi.mocked(getSharedCalendar).mockResolvedValue(null);
    const res = await get();
    expect(res.status).toBe(200);
    expect(requireBusinessRole).not.toHaveBeenCalled();
    expect((await res.json()).data.writeCalendarId).toBeNull();
  });

  it("still returns connected accounts when the book is not Google", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "microsoft",
      connectionId: "c",
      providerConfigKey: "outlook"
    } as never);
    const microsoft = await get();
    expect((await microsoft.json()).data).toEqual({
      provider: "microsoft",
      accountEmail: null,
      accounts: [],
      accountWarnings: [],
      staleAccounts: false,
      writeCalendarId: "shared-cal",
      ...QUIET_PAYLOAD
    });

    vi.mocked(listSelectedBusyConnections).mockClear();
    vi.mocked(resolveCalendarConnection).mockResolvedValue(null);
    const none = await get();
    expect((await none.json()).data.provider).toBeNull();
    expect(listSelectedBusyConnections).not.toHaveBeenCalled();
  });

  it("requires a session and a business id", async () => {
    vi.mocked(getAuthUser).mockResolvedValue(null);
    expect((await get()).status).toBe(401);

    vi.mocked(getAuthUser).mockResolvedValue({ id: "u-1", isAdmin: false } as never);
    const missing = await GET(new Request(BASE));
    expect(missing.status).toBe(400);
  });

  it("rate limits", async () => {
    vi.mocked(rateLimit).mockReturnValue({ success: false } as never);
    expect((await get()).status).toBe(429);
  });
});

describe("PUT /api/dashboard/booking-page/busy-calendars", () => {
  it("saves read exclusions and write extras", async () => {
    vi.mocked(listBusySourceAccounts).mockResolvedValue(accountsWithExtra() as never);
    const res = await put({
      readExclusions: [EXTRA_REF, EXTRA_REF],
      writeExtras: []
    });
    expect(res.status).toBe(200);
    expect(saveCalendarAccess).toHaveBeenCalledWith(BIZ, {
      readExclusions: [EXTRA_REF],
      writeExtras: []
    });
    const body = await res.json();
    expect(body.data.accounts).toHaveLength(2);
    expect(body.data.accountEmail).toBe("owner@example.com");
    expect(body.data.calendarIds).toBeUndefined();
    expect(body.data.writeCalendarId).toBe("shared-cal");
  });

  it("reads every calendar and writes only the booking calendar when both lists are empty", async () => {
    vi.mocked(listBusySourceAccounts).mockResolvedValue(accountsWithExtra() as never);
    const res = await put({ readExclusions: [], writeExtras: [] });
    expect(res.status).toBe(200);
    expect(saveCalendarAccess).toHaveBeenCalledWith(BIZ, {
      readExclusions: [],
      writeExtras: []
    });
  });

  it("drops a write target from the exclusion list", async () => {
    vi.mocked(listBusySourceAccounts).mockResolvedValue(accountsWithExtra() as never);
    const res = await put({ readExclusions: [EXTRA_REF], writeExtras: [EXTRA_REF] });
    expect(res.status).toBe(200);
    expect(saveCalendarAccess).toHaveBeenCalledWith(BIZ, {
      readExclusions: [],
      writeExtras: [EXTRA_REF]
    });
  });

  it("refuses the booking account, an unknown account, a pasted id, and a list over the cap", async () => {
    vi.mocked(listBusySourceAccounts).mockResolvedValue(accountsWithExtra() as never);
    const booking = await put({ readExclusions: [BOOKING_REF], writeExtras: [] });
    expect(booking.status).toBe(400);
    expect((await booking.json()).error.message).toBe("That account is not a connected calendar.");

    const unknown = await put({
      readExclusions: ["workspace:99999999-9999-4999-8999-999999999999"],
      writeExtras: []
    });
    expect(unknown.status).toBe(400);

    const pasted = await put({ calendarIds: ["personal@example.com"] });
    expect(pasted.status).toBe(400);
    expect((await pasted.json()).error.message).toBe("That account is not a connected calendar.");

    const tooManyRefs = Array.from({ length: 31 }, () => EXTRA_REF);
    const tooMany = await put({ readExclusions: tooManyRefs, writeExtras: [] });
    expect(tooMany.status).toBe(400);
    expect((await tooMany.json()).error.message).toBe("30 connected accounts is the limit.");

    const zodRefs = Array.from({ length: 36 }, () => EXTRA_REF);
    const zodCap = await put({ readExclusions: zodRefs, writeExtras: [] });
    expect(zodCap.status).toBe(400);
    expect((await zodCap.json()).error.message).toBe("30 connected accounts is the limit.");

    const badShape = await put({ readExclusions: "not-a-list", writeExtras: [] });
    expect(badShape.status).toBe(400);
    expect((await badShape.json()).error.message).toBe("That account is not a connected calendar.");

    const empty = await put({});
    expect(empty.status).toBe(400);
    expect((await empty.json()).error.message).toBe("That account is not a connected calendar.");
    expect(saveCalendarAccess).not.toHaveBeenCalled();
  });

  it("lets a Microsoft booking check connected accounts", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "microsoft",
      connectionId: "c",
      providerConfigKey: "outlook"
    } as never);
    vi.mocked(listBusySourceAccounts).mockResolvedValue(accountsWithExtra() as never);
    const saved = await put({ readExclusions: [EXTRA_REF], writeExtras: [] });
    expect(saved.status).toBe(200);
    expect(saveCalendarAccess).toHaveBeenCalledWith(BIZ, {
      readExclusions: [EXTRA_REF],
      writeExtras: []
    });
  });

  it("asks the owner to open Bookings when the page row is missing", async () => {
    vi.mocked(listBusySourceAccounts).mockResolvedValue(accountsWithExtra() as never);
    vi.mocked(saveCalendarAccess).mockResolvedValue({ ok: false, detail: "no_booking_page" });
    const res = await put({ readExclusions: [EXTRA_REF], writeExtras: [] });
    expect(res.status).toBe(404);
    expect((await res.json()).error.message).toBe("Open Bookings once, then try again.");
  });

  it("tells the owner when a checked account is no longer connected", async () => {
    vi.mocked(listSelectedBusyConnections).mockResolvedValue({ connections: [], stale: true });
    const res = await get();
    expect(res.status).toBe(200);
    expect((await res.json()).data.staleAccounts).toBe(true);
    expect(readSelectedConnectionPrimaryBusy).not.toHaveBeenCalled();
  });

  it("names a selected account whose calendar could not be read", async () => {
    vi.mocked(listBusySourceAccounts).mockResolvedValue(accountsWithExtra() as never);
    vi.mocked(listSelectedBusyConnections).mockResolvedValue({
      connections: [EXTRA_LINK],
      stale: false
    });
    vi.mocked(readSelectedConnectionPrimaryBusy).mockResolvedValue({ busy: [], complete: false });
    const incomplete = await get();
    expect((await incomplete.json()).data.accountWarnings).toEqual([
      { ref: EXTRA_REF, reason: "unreadable" }
    ]);

    vi.mocked(readSelectedConnectionPrimaryBusy).mockResolvedValue(null);
    const missing = await get();
    expect((await missing.json()).data.accountWarnings).toEqual([
      { ref: EXTRA_REF, reason: "unreadable" }
    ]);

    vi.mocked(readSelectedConnectionPrimaryBusy).mockRejectedValue(new Error("timeout"));
    const thrown = await get();
    expect((await thrown.json()).data.accountWarnings).toEqual([
      { ref: EXTRA_REF, reason: "unreadable" }
    ]);

    vi.mocked(readSelectedConnectionPrimaryBusy).mockRejectedValue("string failure");
    const stringThrown = await put({ readExclusions: [EXTRA_REF], writeExtras: [] });
    expect((await stringThrown.json()).data.accountWarnings).toEqual([
      { ref: EXTRA_REF, reason: "unreadable" }
    ]);
    expect(logger.warn).toHaveBeenCalledWith(
      "busy-calendars: selected account probe failed",
      expect.objectContaining({ error: "string failure", ref: EXTRA_REF })
    );

    vi.mocked(readSelectedConnectionPrimaryBusy).mockResolvedValue({ busy: [], complete: true });
    const ok = await get();
    expect((await ok.json()).data.accountWarnings).toEqual([]);
  });

  it("rate limits writes", async () => {
    vi.mocked(rateLimit).mockReturnValue({ success: false } as never);
    expect((await put({ readExclusions: [], writeExtras: [] })).status).toBe(429);
    expect(saveCalendarAccess).not.toHaveBeenCalled();
  });
});

describe("busy calendar write account choice", () => {
  it("locks the account bookings are written to and warns when it is not the busy-read account", async () => {
    vi.mocked(listBusySourceAccounts).mockResolvedValue(accountsWithExtra() as never);
    vi.mocked(describeBookingWrite).mockResolvedValue({
      ...quietWrite(),
      writeCalendarId: "shared-cal",
      writeCalendarName: "shared",
      writeAccountEmail: "other@example.com",
      writeAccountRef: EXTRA_REF,
      busyReadEmail: "owner@example.com",
      busyReadRef: BOOKING_REF,
      mismatch: true,
      ownerCopy: true,
      writeAccountChoices: [
        { ref: BOOKING_REF, email: "owner@example.com", provider: "google", label: "Owner" },
        { ref: EXTRA_REF, email: "other@example.com", provider: "google", label: "Team" }
      ]
    });
    const body = (await (await get()).json()).data;
    expect(body.mismatch).toBe(true);
    expect(body.accounts[0]).toMatchObject({ ref: BOOKING_REF, write: true, canWrite: true });
    expect(body.accounts[1]).toMatchObject({ ref: EXTRA_REF, write: true, canWrite: false });
  });

  it("saves an explicit write account and the owner-copy switch", async () => {
    vi.mocked(listBusySourceAccounts).mockResolvedValue(accountsWithExtra() as never);
    vi.mocked(describeBookingWrite).mockResolvedValue({
      ...quietWrite(),
      writeAccountChoices: [
        { ref: BOOKING_REF, email: "owner@example.com", provider: "google", label: "Owner" }
      ]
    });
    const res = await put({
      readExclusions: [],
      writeExtras: [],
      writeAccountRef: BOOKING_REF,
      ownerWriteSuppressed: true
    });
    expect(res.status).toBe(200);
    expect(saveCalendarAccess).toHaveBeenCalledWith(BIZ, {
      readExclusions: [],
      writeExtras: [],
      writeAccountRef: BOOKING_REF,
      ownerWriteSuppressed: true
    });

    const rejected = await put({
      readExclusions: [],
      writeExtras: [],
      writeAccountRef: EXTRA_REF
    });
    expect(rejected.status).toBe(400);
  });

  it("does not store the busy-read account as a write extra", async () => {
    vi.mocked(listBusySourceAccounts).mockResolvedValue(accountsWithExtra() as never);
    vi.mocked(describeBookingWrite).mockResolvedValue({
      ...quietWrite(),
      writeAccountRef: "workspace:44444444-4444-4444-8444-444444444444",
      busyReadRef: BOOKING_REF,
      writeAccountChoices: [
        { ref: BOOKING_REF, email: "owner@example.com", provider: "google", label: "Owner" },
        { ref: EXTRA_REF, email: "other@example.com", provider: "google", label: "Team" }
      ]
    });
    const res = await put({
      readExclusions: [],
      writeExtras: [BOOKING_REF, EXTRA_REF]
    });
    expect(res.status).toBe(200);
    expect(saveCalendarAccess).toHaveBeenCalledWith(BIZ, {
      readExclusions: [],
      writeExtras: [EXTRA_REF]
    });
  });
});
