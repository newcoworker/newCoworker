import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

import { logger } from "@/lib/logger";
import {
  cancelSetmoreAppointment,
  clearSetmoreTokenCache,
  createSetmoreAppointment,
  createSetmoreCustomer,
  exchangeSetmoreRefreshToken,
  listSetmoreBusyAppointments,
  listSetmoreServices,
  listSetmoreStaff,
  rescheduleSetmoreAppointment,
  searchSetmoreSlots
} from "@/lib/setmore/client";

const CONN = { id: "conn-1", business_id: "biz-1", refreshToken: "refresh-secret" };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

beforeEach(() => {
  delete process.env.SETMORE_API_BASE_URL;
  clearSetmoreTokenCache();
  vi.clearAllMocks();
});

afterEach(() => {
  delete process.env.SETMORE_API_BASE_URL;
  clearSetmoreTokenCache();
  vi.useRealTimers();
});

function bearerOf(fetchImpl: { mock: { calls: unknown[][] } }): string {
  const api = [...fetchImpl.mock.calls].reverse().find((call) => !String(call[0]).includes("oauth2"));
  const init = api?.[1] as RequestInit | undefined;
  const headers = init?.headers as Record<string, string> | undefined;
  return headers?.Authorization ?? "";
}

describe("Setmore client gate and tokens", () => {
  it("exchanges a refresh token on the default host and on an override", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ access_token: "fresh", expires_in: 900 }));
    await expect(exchangeSetmoreRefreshToken("refresh-secret", fetchImpl)).resolves.toEqual({
      accessToken: "fresh",
      expiresIn: 900
    });
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe(
      "https://developer.setmore.com/api/v1/o/oauth2/token?refreshToken=refresh-secret"
    );

    process.env.SETMORE_API_BASE_URL = "  https://example.test/setmore/  ";
    const override = vi.fn().mockResolvedValue(jsonResponse({ data: { access_token: "over" } }));
    await expect(exchangeSetmoreRefreshToken("other-token", override)).resolves.toEqual({
      accessToken: "over",
      expiresIn: null
    });
    expect(String(override.mock.calls[0]?.[0])).toBe(
      "https://example.test/setmore/o/oauth2/token?refreshToken=other-token"
    );
  });

  it("reads the access token from the nested, data, and top-level shapes", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ data: { token: { access_token: "nested", expires_in: 900 } } }))
      .mockResolvedValueOnce(jsonResponse({ data: [] }))
      .mockResolvedValueOnce(jsonResponse({ data: { token: {}, access_token: "data-level", expires_in: 120 } }))
      .mockResolvedValueOnce(jsonResponse({ data: [] }))
      .mockResolvedValueOnce(jsonResponse({ data: { token: { access_token: "" } }, access_token: "root", expires_in: 90 }))
      .mockResolvedValueOnce(jsonResponse({ data: [] }));
    await expect(listSetmoreServices(CONN, fetchImpl)).resolves.toEqual([]);
    expect(bearerOf(fetchImpl)).toBe("Bearer nested");
    clearSetmoreTokenCache();
    await listSetmoreServices({ ...CONN, id: "conn-2" }, fetchImpl);
    expect(bearerOf(fetchImpl)).toBe("Bearer data-level");
    clearSetmoreTokenCache();
    await listSetmoreServices({ ...CONN, id: "conn-3" }, fetchImpl);
    expect(bearerOf(fetchImpl)).toBe("Bearer root");
  });

  it("falls through expires_in and caches a hit", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ data: { token: { access_token: "t1" }, expires_in: 800 } }))
      .mockResolvedValueOnce(jsonResponse({ data: [] }))
      .mockResolvedValueOnce(jsonResponse({ data: [] }))
      .mockResolvedValueOnce(jsonResponse({ data: { token: { access_token: "t2" } }, expiresIn: 700 }))
      .mockResolvedValueOnce(jsonResponse({ data: [] }))
      .mockResolvedValueOnce(jsonResponse({ access_token: "t3" }))
      .mockResolvedValueOnce(jsonResponse({ data: [] }))
      .mockResolvedValueOnce(jsonResponse({ data: [] }));
    await listSetmoreServices({ ...CONN, id: "conn-a" }, fetchImpl);
    await listSetmoreServices({ ...CONN, id: "conn-a" }, fetchImpl);
    expect(bearerOf(fetchImpl)).toBe("Bearer t1");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    clearSetmoreTokenCache();
    await listSetmoreServices({ ...CONN, id: "conn-b" }, fetchImpl);
    expect(bearerOf(fetchImpl)).toBe("Bearer t2");
    clearSetmoreTokenCache("other");
    await listSetmoreServices({ ...CONN, id: "conn-c" }, fetchImpl);
    await listSetmoreServices({ ...CONN, id: "conn-c" }, fetchImpl);
    expect(bearerOf(fetchImpl)).toBe("Bearer t3");
    expect(fetchImpl).toHaveBeenCalledTimes(8);
  });

  it("refreshes a token that is inside the expiry slack", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: "short", expires_in: 30 }))
      .mockResolvedValueOnce(jsonResponse({ data: [] }))
      .mockResolvedValueOnce(jsonResponse({ access_token: "fresh", expires_in: 900 }))
      .mockResolvedValueOnce(jsonResponse({ data: [] }));
    await listSetmoreServices(CONN, fetchImpl);
    await listSetmoreServices(CONN, fetchImpl);
    expect(bearerOf(fetchImpl)).toBe("Bearer fresh");
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it("maps token HTTP failures and a body with no token", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ error: "no" }, 401))
      .mockResolvedValueOnce(jsonResponse({ error: "no" }, 500))
      .mockResolvedValueOnce(jsonResponse({ data: { nope: true } }))
      .mockResolvedValueOnce(new Response("not-json", { status: 200 }));
    await expect(listSetmoreServices(CONN, fetchImpl)).rejects.toMatchObject({ code: "auth_failed", status: 401 });
    await expect(listSetmoreServices(CONN, fetchImpl)).rejects.toMatchObject({ code: "request_failed", status: 500 });
    await expect(listSetmoreServices(CONN, fetchImpl)).rejects.toMatchObject({ code: "auth_failed" });
    await expect(listSetmoreServices(CONN, fetchImpl)).rejects.toMatchObject({ code: "auth_failed" });
  });

  it("maps an abort and a network failure", async () => {
    vi.useFakeTimers();
    const hanging = vi.fn((_url: string, init: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    });
    const pending = listSetmoreServices(CONN, hanging);
    const rejected = pending.catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(rejected).resolves.toMatchObject({ code: "upstream_timeout" });

    vi.useRealTimers();
    const down = vi.fn(async () => {
      throw new Error("socket");
    });
    await expect(listSetmoreServices(CONN, down)).rejects.toMatchObject({ code: "upstream_unreachable" });
  });
});

describe("Setmore resource calls", () => {
  function tokenThen(payload: unknown, status = 200) {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: "tok", expires_in: 900 }))
      .mockResolvedValueOnce(
        status === 204 ? new Response(null, { status: 204 }) : jsonResponse(payload, status)
      );
    return fetchImpl as typeof fetchImpl & ((url: string, init: RequestInit) => Promise<Response>);
  }

  it("lists services and staff from the envelopes Setmore uses", async () => {
    const services = tokenThen({
      data: [
        { key: "svc-1", service_name: "Facial", duration: "45" },
        { service_key: "svc-2", name: "Peel", duration_minutes: 30 },
        { id: "", name: "skip" },
        "nope"
      ]
    });
    await expect(listSetmoreServices(CONN, services)).resolves.toEqual([
      { key: "svc-1", name: "Facial", durationMinutes: 45 },
      { key: "svc-2", name: "Peel", durationMinutes: 30 }
    ]);

    clearSetmoreTokenCache();
    const staff = tokenThen({
      data: {
        staffs: [
          { key: "st-1", first_name: "Ada", last_name: "Lovelace" },
          { staff_key: "st-2", name: "Front desk" },
          { id: "st-3" },
          { first_name: "No", last_name: "Key" }
        ]
      }
    });
    await expect(listSetmoreStaff(CONN, staff)).resolves.toEqual([
      { key: "st-1", name: "Ada Lovelace" },
      { key: "st-2", name: "Front desk" },
      { key: "st-3", name: null }
    ]);

    clearSetmoreTokenCache();
    const items = tokenThen({ items: [{ key: "svc-9", name: "Consult" }] });
    await expect(listSetmoreServices(CONN, items)).resolves.toEqual([
      { key: "svc-9", name: "Consult", durationMinutes: null }
    ]);

    clearSetmoreTokenCache();
    const bare = tokenThen([{ key: "svc-8", name: "Bare" }]);
    await expect(listSetmoreServices(CONN, bare)).resolves.toEqual([
      { key: "svc-8", name: "Bare", durationMinutes: null }
    ]);

    clearSetmoreTokenCache();
    const empty = tokenThen(null);
    await expect(listSetmoreServices(CONN, empty)).resolves.toEqual([]);

    clearSetmoreTokenCache();
    const unknown = tokenThen({ hello: true });
    await expect(listSetmoreServices(CONN, unknown)).resolves.toEqual([]);
  });

  it("searches one day at a time, drops junk, and caps the fan-out", async () => {
    const fetchImpl = vi.fn(async (url: string, _init?: RequestInit) => {
      if (String(url).includes("oauth2")) return jsonResponse({ access_token: "tok", expires_in: 900 });
      const day = new URL(url).searchParams.get("unused");
      void day;
      return jsonResponse({
        data: {
          slots: [
            "2026-06-02T15:00:00.000Z",
            { start_time: "not-a-time" },
            { start: "2026-06-02T16:00:00.000Z", end: "2026-06-02T16:30:00.000Z" },
            { start_time: "2026-05-01T00:00:00.000Z" },
            { slot: "2026-06-02T18:00:00.000Z" },
            { label: "no time" }
          ]
        }
      });
    });
    const slots = await searchSetmoreSlots(
      CONN,
      {
        staffKey: "st",
        serviceKey: "svc",
        windowStart: new Date("2026-06-02T01:00:00.000Z"),
        windowEnd: new Date("2026-06-02T20:00:00.000Z"),
        timeZone: "UTC",
        durationMinutes: 20
      },
      fetchImpl
    );
    expect(slots.map((slot) => slot.startIso)).toEqual([
      "2026-06-02T15:00:00.000Z",
      "2026-06-02T16:00:00.000Z",
      "2026-06-02T18:00:00.000Z"
    ]);
    expect(slots[0].endIso).toBe("2026-06-02T15:20:00.000Z");
    expect(slots[1].endIso).toBe("2026-06-02T16:30:00.000Z");
    const posts = fetchImpl.mock.calls.filter((call) => !String(call[0]).includes("oauth2"));
    expect(posts.length).toBe(1);
    const posted = JSON.parse(String((posts[0][1] as RequestInit).body)) as { selected_date: string };
    expect(posted.selected_date).toBe("2026-06-02");

    clearSetmoreTokenCache();
    const beforeTail = fetchImpl.mock.calls.filter((call) => !String(call[0]).includes("oauth2")).length;
    await searchSetmoreSlots(
      CONN,
      {
        staffKey: "st",
        serviceKey: "svc",
        windowStart: new Date("2026-06-02T14:00:00.000Z"),
        windowEnd: new Date("2026-06-02T16:00:00.000Z"),
        timeZone: "Asia/Tokyo",
        durationMinutes: 30
      },
      fetchImpl
    );
    const tailDays = fetchImpl.mock.calls
      .filter((call) => !String(call[0]).includes("oauth2"))
      .slice(beforeTail)
      .map((call) => JSON.parse(String((call[1] as RequestInit).body)).selected_date as string);
    expect(tailDays).toEqual(["2026-06-02", "2026-06-03"]);

    clearSetmoreTokenCache();
    const none = await searchSetmoreSlots(
      CONN,
      {
        staffKey: "st",
        serviceKey: "svc",
        windowStart: new Date("2026-06-02T14:00:00.000Z"),
        windowEnd: new Date("2026-06-02T14:00:00.000Z"),
        timeZone: "Not/AZone",
        durationMinutes: 30
      },
      fetchImpl
    );
    expect(none).toEqual([]);

    clearSetmoreTokenCache();
    await searchSetmoreSlots(
      CONN,
      {
        staffKey: "st",
        serviceKey: "svc",
        windowStart: new Date("2026-06-02T01:00:00.000Z"),
        windowEnd: new Date("2026-06-02T02:00:00.000Z"),
        timeZone: "Not/AZone",
        durationMinutes: 30
      },
      fetchImpl
    );

    clearSetmoreTokenCache();
    const beforeWide = fetchImpl.mock.calls.filter((call) => !String(call[0]).includes("oauth2")).length;
    const wide = await searchSetmoreSlots(
      CONN,
      {
        staffKey: "st",
        serviceKey: "svc",
        windowStart: new Date("2026-06-01T00:00:00.000Z"),
        windowEnd: new Date("2026-07-15T00:00:00.000Z"),
        timeZone: "UTC",
        durationMinutes: 30
      },
      fetchImpl
    );
    expect(wide.length).toBeGreaterThan(0);
    const widePosts = fetchImpl.mock.calls.filter((call) => !String(call[0]).includes("oauth2"));
    expect(widePosts.length - beforeWide).toBe(14);
  });

  it("creates a customer and an appointment, and retries once after a 401", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: "tok-1", expires_in: 900 }))
      .mockResolvedValueOnce(jsonResponse({ error: "expired" }, 401))
      .mockResolvedValueOnce(jsonResponse({ access_token: "tok-2", expires_in: 900 }))
      .mockResolvedValueOnce(jsonResponse({ data: { customer: { key: "cust-1" } } }));
    await expect(
      createSetmoreCustomer(CONN, { firstName: "Ada", lastName: "Lovelace", email: "ada@example.com", phone: "+1555" }, fetchImpl)
    ).resolves.toBe("cust-1");

    clearSetmoreTokenCache();
    const again = tokenThen({ data: { appointment_key: "appt-1" } });
    await expect(
      createSetmoreAppointment(
        CONN,
        {
          staffKey: "st",
          serviceKey: "svc",
          customerKey: "cust-1",
          startIso: "2026-06-02T15:00:00.000Z",
          endIso: "2026-06-02T15:30:00.000Z",
          comment: "Estimate"
        },
        again
      )
    ).resolves.toBe("appt-1");

    clearSetmoreTokenCache();
    const missing = tokenThen(null);
    await expect(
      createSetmoreCustomer(CONN, { firstName: "Ada", lastName: "Lovelace" }, missing)
    ).rejects.toMatchObject({ code: "request_failed" });

    clearSetmoreTokenCache();
    const noAppt = tokenThen({ ok: true });
    await expect(
      createSetmoreAppointment(
        CONN,
        {
          staffKey: "st",
          serviceKey: "svc",
          customerKey: "cust-1",
          startIso: "2026-06-02T15:00:00.000Z",
          endIso: "2026-06-02T15:30:00.000Z"
        },
        noAppt
      )
    ).rejects.toMatchObject({ code: "request_failed" });
  });

  it("moves and cancels, including an empty success body", async () => {
    const move = tokenThen({ data: { key: "appt-1" } });
    await rescheduleSetmoreAppointment(
      CONN,
      "appt/1",
      { startIso: "2026-06-03T15:00:00.000Z", endIso: "2026-06-03T15:30:00.000Z", staffKey: "st", serviceKey: "svc" },
      move
    );
    const moveUrl = String(move.mock.calls[1][0]);
    expect(moveUrl).toContain(`/bookingapi/appointments/${encodeURIComponent("appt/1")}`);
    expect(JSON.parse(String((move.mock.calls[1][1] as RequestInit).body))).toMatchObject({
      staff_key: "st",
      service_key: "svc"
    });

    clearSetmoreTokenCache();
    const bare = tokenThen({ id: "appt-2" });
    await rescheduleSetmoreAppointment(
      CONN,
      "appt-2",
      { startIso: "2026-06-03T15:00:00.000Z", endIso: "2026-06-03T15:30:00.000Z" },
      bare
    );
    expect(JSON.parse(String((bare.mock.calls[1][1] as RequestInit).body))).not.toHaveProperty("staff_key");

    clearSetmoreTokenCache();
    const gone = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: "tok", expires_in: 900 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    await cancelSetmoreAppointment(CONN, "appt-2", gone);

    clearSetmoreTokenCache();
    const blank = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: "tok", expires_in: 900 }))
      .mockResolvedValueOnce(new Response("", { status: 200 }));
    await cancelSetmoreAppointment(CONN, "appt-3", blank);

    clearSetmoreTokenCache();
    const junk = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: "tok", expires_in: 900 }))
      .mockResolvedValueOnce(new Response("nope", { status: 200 }));
    await cancelSetmoreAppointment(CONN, "appt-4", junk);
  });

  it("retries a 401 once and then fails closed", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: "tok-1", expires_in: 900 }))
      .mockResolvedValueOnce(jsonResponse({ error: "no" }, 401))
      .mockResolvedValueOnce(jsonResponse({ access_token: "tok-2", expires_in: 900 }))
      .mockResolvedValueOnce(jsonResponse({ error: "still" }, 401));
    await expect(cancelSetmoreAppointment(CONN, "appt-9", fetchImpl)).rejects.toMatchObject({
      code: "auth_failed",
      status: 401
    });
    expect(logger.warn).toHaveBeenCalled();

    clearSetmoreTokenCache();
    const failed = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: "tok", expires_in: 900 }))
      .mockResolvedValueOnce(jsonResponse({ error: "down" }, 503));
    await expect(
      listSetmoreBusyAppointments(
        CONN,
        new Date("2026-06-02T00:00:00.000Z"),
        new Date("2026-06-03T00:00:00.000Z"),
        failed
      )
    ).rejects.toMatchObject({ code: "request_failed", status: 503 });
    expect(String(failed.mock.calls[1][0])).toContain("start_time=");
  });

  it("uses global fetch when no fetch is injected, and ignores a body that cannot be read", async () => {
    const previous = globalThis.fetch;
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: "tok", expires_in: 900 }))
      .mockResolvedValueOnce(jsonResponse({ data: [] })) as typeof fetch;
    try {
      await expect(listSetmoreServices(CONN)).resolves.toEqual([]);
    } finally {
      globalThis.fetch = previous;
    }

    clearSetmoreTokenCache();
    const unreadable = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: "tok", expires_in: 900 }))
      .mockResolvedValueOnce({
        status: 200,
        ok: true,
        text: () => Promise.reject(new Error("bad body"))
      } as unknown as Response);
    await expect(listSetmoreServices(CONN, unreadable)).resolves.toEqual([]);
  });

  it("keeps overlapping appointments and drops cancelled or unreadable ones", async () => {
    const fetchImpl = tokenThen({
      appointments: [
        { start_time: "2026-06-02T15:00:00.000Z", end_time: "2026-06-02T16:00:00.000Z", status: "confirmed" },
        { start_time: "2026-06-02T17:00:00.000Z", end: "2026-06-02T18:00:00.000Z", status: "cancelled" },
        { start_time: "2026-06-02T19:00:00.000Z", end_time: "2026-06-02T20:00:00.000Z", appointment_status: "canceled" },
        { start_time: "2026-06-02T21:00:00.000Z", end_time: "2026-06-02T22:00:00.000Z", cancelled: true },
        { start: "2026-06-02T12:00:00.000Z", end_time: "2026-06-02T13:00:00.000Z", canceled: true },
        { start_time: "nope", end_time: "2026-06-02T13:00:00.000Z" },
        { start_time: "2026-06-02T13:00:00.000Z", end_time: "2026-06-02T12:00:00.000Z" },
        { start_time: "2026-06-01T00:00:00.000Z", end_time: "2026-06-01T01:00:00.000Z" },
        { start_time: "2026-06-02T15:30:00.000Z" }
      ]
    });
    const blocks = await listSetmoreBusyAppointments(
      CONN,
      new Date("2026-06-02T14:00:00.000Z"),
      new Date("2026-06-02T23:00:00.000Z"),
      fetchImpl
    );
    expect(blocks).toEqual([
      { start: new Date("2026-06-02T15:00:00.000Z"), end: new Date("2026-06-02T16:00:00.000Z") }
    ]);
    const listUrl = String(fetchImpl.mock.calls[1][0]);
    expect(listUrl).toContain("start_time=");
    expect(listUrl).toContain("end_time=");
  });
});
