/**
 * Bookings setting: which extra Google calendars block open times.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ getAuthUser: vi.fn(), requireBusinessRole: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({ rateLimit: vi.fn(() => ({ success: true })) }));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/voice-tools/connections", () => ({ resolveCalendarConnection: vi.fn() }));
vi.mock("@/lib/calendar-tools/shared-calendar", () => ({ getSharedCalendar: vi.fn() }));
vi.mock("@/lib/calendar-tools/busy-calendar-store", () => ({
  readGoogleBusyCalendarConfig: vi.fn(),
  saveExtraBusyCalendarIds: vi.fn()
}));
vi.mock("@/lib/workspace/proxy", () => ({ workspaceProxyForBusiness: vi.fn() }));
vi.mock("@/lib/calendar-tools/busy-google-accounts", () => ({
  listGoogleBusySources: vi.fn(async () => []),
  probeGoogleBusySource: vi.fn(async () => "ok"),
  disconnectGoogleBusySource: vi.fn()
}));

import { DELETE, GET, PUT } from "@/app/api/dashboard/booking-page/busy-calendars/route";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { resolveCalendarConnection } from "@/lib/voice-tools/connections";
import { getSharedCalendar } from "@/lib/calendar-tools/shared-calendar";
import {
  readGoogleBusyCalendarConfig,
  saveExtraBusyCalendarIds
} from "@/lib/calendar-tools/busy-calendar-store";
import { workspaceProxyForBusiness } from "@/lib/workspace/proxy";
import { logger } from "@/lib/logger";
import {
  disconnectGoogleBusySource,
  listGoogleBusySources,
  probeGoogleBusySource
} from "@/lib/calendar-tools/busy-google-accounts";

const BIZ = "11111111-1111-4111-8111-111111111111";
const BASE = "http://localhost/api/dashboard/booking-page/busy-calendars";
const GOOGLE = {
  provider: "google",
  connectionId: "conn-1",
  providerConfigKey: "google"
};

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

function remove(body: unknown): Promise<Response> {
  return DELETE(
    new Request(`${BASE}?businessId=${BIZ}`, {
      method: "DELETE",
      body: typeof body === "string" ? body : JSON.stringify(body),
      headers: { "Content-Type": "application/json" }
    })
  );
}

const BUSY_ROW = "33333333-3333-4333-8333-333333333333";

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getAuthUser).mockResolvedValue({ id: "u-1", isAdmin: false } as never);
  vi.mocked(requireBusinessRole).mockResolvedValue(undefined as never);
  vi.mocked(rateLimit).mockReturnValue({ success: true } as never);
  vi.mocked(resolveCalendarConnection).mockResolvedValue(GOOGLE as never);
  vi.mocked(getSharedCalendar).mockResolvedValue({ calendarId: "shared-cal" } as never);
  vi.mocked(readGoogleBusyCalendarConfig).mockResolvedValue({
    extraIds: ["personal@example.com"],
    accountEmail: "owner@example.com"
  });
  vi.mocked(saveExtraBusyCalendarIds).mockResolvedValue({ ok: true });
  vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
    data: { calendars: { "personal@example.com": { busy: [] } } }
  } as never);
  vi.mocked(listGoogleBusySources).mockResolvedValue([]);
  vi.mocked(probeGoogleBusySource).mockResolvedValue("ok");
  vi.mocked(disconnectGoogleBusySource).mockResolvedValue({ ok: true });
});

describe("GET /api/dashboard/booking-page/busy-calendars", () => {
  it("returns the saved extra calendars and the write calendar", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      data: {
        provider: "google",
        accountEmail: "owner@example.com",
        calendarIds: ["personal@example.com"],
        writeCalendarId: "shared-cal",
        busyAccounts: []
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

  it("answers an empty list when the calendar is not Google", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "microsoft",
      connectionId: "c",
      providerConfigKey: "outlook"
    } as never);
    const microsoft = await get();
    expect((await microsoft.json()).data).toEqual({
      provider: "microsoft",
      accountEmail: null,
      calendarIds: [],
      writeCalendarId: null,
      busyAccounts: []
    });
    expect(listGoogleBusySources).not.toHaveBeenCalled();

    vi.mocked(resolveCalendarConnection).mockResolvedValue(null);
    const none = await get();
    expect((await none.json()).data.provider).toBeNull();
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

  it("returns each busy-source account with the probe status", async () => {
    vi.mocked(listGoogleBusySources).mockResolvedValue([
      {
        id: BUSY_ROW,
        connectionId: "direct:busy",
        providerConfigKey: "google-busy",
        email: "personal@example.com",
        needsReauth: false,
        isActive: true
      }
    ]);
    vi.mocked(probeGoogleBusySource).mockResolvedValue("unreadable");
    const res = await get();
    expect((await res.json()).data.busyAccounts).toEqual([
      { id: BUSY_ROW, email: "personal@example.com", status: "unreadable" }
    ]);
    expect(probeGoogleBusySource).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ id: BUSY_ROW, connectionId: "direct:busy" })
    );
  });
});

describe("PUT /api/dashboard/booking-page/busy-calendars", () => {
  it("saves the list and reports a calendar Google cannot see", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: {
        calendars: {
          "personal@example.com": { errors: [{ reason: "notFound" }], busy: [] }
        }
      }
    } as never);
    const res = await put({ calendarIds: ["  personal@example.com  "] });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: true,
      data: {
        calendarIds: ["personal@example.com"],
        writeCalendarId: "shared-cal",
        warnings: [{ id: "personal@example.com", reason: "not_shared" }],
        accessCheck: "ok"
      }
    });
    expect(saveExtraBusyCalendarIds).toHaveBeenCalledWith(BIZ, GOOGLE, ["personal@example.com"]);
  });

  it("saves an empty list without probing Google", async () => {
    const res = await put({ calendarIds: [] });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({
      calendarIds: [],
      warnings: [],
      accessCheck: "ok"
    });
    expect(workspaceProxyForBusiness).not.toHaveBeenCalled();
  });

  it("rejects an invalid id, a list over the cap, and a non-array body", async () => {
    expect((await put({ calendarIds: ["not an id"] })).status).toBe(400);
    const tooMany = Array.from({ length: 11 }, (_, i) => `c${i}@x.com`);
    const capped = await put({ calendarIds: tooMany });
    expect(capped.status).toBe(400);
    expect((await capped.json()).error.message).toBe("Ten extra calendars is the limit.");

    const huge = Array.from({ length: 20 }, (_, i) => `c${i}@x.com`);
    const zodCap = await put({ calendarIds: huge });
    expect(zodCap.status).toBe(400);
    expect((await zodCap.json()).error.message).toBe("Ten extra calendars is the limit.");

    const badShape = await put({ calendarIds: "brian@x.com" });
    expect(badShape.status).toBe(400);
    expect((await badShape.json()).error.message).toBe("That calendar id is not valid.");
    expect(saveExtraBusyCalendarIds).not.toHaveBeenCalled();
  });

  it("refuses the write when Google is not the calendar provider", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue(null);
    const res = await put({ calendarIds: ["personal@example.com"] });
    expect(res.status).toBe(400);
    expect(saveExtraBusyCalendarIds).not.toHaveBeenCalled();
  });

  it("returns not found when the connection row disappeared", async () => {
    vi.mocked(saveExtraBusyCalendarIds).mockResolvedValue({
      ok: false,
      detail: "calendar_not_connected"
    });
    expect((await put({ calendarIds: ["personal@example.com"] })).status).toBe(404);
  });

  it("still saves when the access probe cannot reach Google", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue(null);
    const missing = await put({ calendarIds: ["personal@example.com"] });
    expect((await missing.json()).data.accessCheck).toBe("unavailable");

    vi.mocked(workspaceProxyForBusiness).mockRejectedValue(new Error("timeout"));
    const thrown = await put({ calendarIds: ["personal@example.com"] });
    expect((await thrown.json()).data.accessCheck).toBe("unavailable");
    expect(logger.warn).toHaveBeenCalled();

    vi.mocked(workspaceProxyForBusiness).mockRejectedValue("string failure");
    const stringThrown = await put({ calendarIds: ["a@x.com"] });
    expect((await stringThrown.json()).data.accessCheck).toBe("unavailable");
  });

  it("treats a freeBusy body with no calendars map as unreadable", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: null } as never);
    const res = await put({ calendarIds: ["personal@example.com"] });
    expect((await res.json()).data.warnings).toEqual([
      { id: "personal@example.com", reason: "unreadable" }
    ]);
  });

  it("rate limits writes", async () => {
    vi.mocked(rateLimit).mockReturnValue({ success: false } as never);
    expect((await put({ calendarIds: [] })).status).toBe(429);
    expect(saveExtraBusyCalendarIds).not.toHaveBeenCalled();
  });

  it("includes busy-source accounts on a successful save", async () => {
    vi.mocked(listGoogleBusySources).mockResolvedValue([
      {
        id: BUSY_ROW,
        connectionId: "direct:busy",
        providerConfigKey: "google-busy",
        email: null,
        needsReauth: true,
        isActive: false
      }
    ]);
    vi.mocked(probeGoogleBusySource).mockResolvedValue("needs_reauth");
    const res = await put({ calendarIds: [] });
    expect((await res.json()).data.busyAccounts).toEqual([
      { id: BUSY_ROW, email: null, status: "needs_reauth" }
    ]);
    expect(workspaceProxyForBusiness).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/dashboard/booking-page/busy-calendars", () => {
  it("disconnects one busy-source account", async () => {
    const res = await remove({ id: BUSY_ROW });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, data: { deleted: true } });
    expect(disconnectGoogleBusySource).toHaveBeenCalledWith(BIZ, BUSY_ROW);
    expect(requireBusinessRole).toHaveBeenCalledWith(BIZ, "manage_settings");
  });

  it("refuses the booking connection, a missing account, and a bad body", async () => {
    vi.mocked(disconnectGoogleBusySource).mockResolvedValueOnce({
      ok: false,
      detail: "not_busy_source"
    });
    const booking = await remove({ id: BUSY_ROW });
    expect(booking.status).toBe(400);
    expect((await booking.json()).error.message).toBe(
      "That account is the booking connection. Disconnect it from Integrations."
    );

    vi.mocked(disconnectGoogleBusySource).mockResolvedValueOnce({
      ok: false,
      detail: "not_found"
    });
    const missing = await remove({ id: BUSY_ROW });
    expect(missing.status).toBe(404);

    const badId = await remove({ id: "not-a-uuid" });
    expect(badId.status).toBe(400);
    expect((await badId.json()).error.message).toBe("That Google account was not found.");

    const badJson = await remove("not json");
    expect(badJson.status).toBe(400);
    expect(disconnectGoogleBusySource).toHaveBeenCalledTimes(2);
  });

  it("refuses while an automation still uses the row", async () => {
    vi.mocked(disconnectGoogleBusySource).mockResolvedValue({
      ok: false,
      detail: "in_use",
      flows: [{ id: "flow-1", name: "Follow up", enabled: true }]
    });
    const res = await remove({ id: BUSY_ROW });
    expect(res.status).toBe(409);
    expect((await res.json()).error.message).toContain("Follow up");
  });

  it("requires a session and rate limits", async () => {
    vi.mocked(getAuthUser).mockResolvedValue(null);
    expect((await remove({ id: BUSY_ROW })).status).toBe(401);

    vi.mocked(getAuthUser).mockResolvedValue({ id: "u-1", isAdmin: false } as never);
    vi.mocked(rateLimit).mockReturnValue({ success: false } as never);
    expect((await remove({ id: BUSY_ROW })).status).toBe(429);
    expect(disconnectGoogleBusySource).not.toHaveBeenCalled();
  });
});
