/**
 * Per-calendar snapshot for the AiFlow pre-send check.
 * One refresh is shared. A miss is not filled from another calendar.
 * Slot confirmation stays on the live provider path.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }
}));
vi.mock("@/lib/supabase/server", () => ({ createSupabaseServiceClient: vi.fn() }));
vi.mock("@/lib/workspace/proxy", () => ({
  workspaceProxyForBusiness: vi.fn(),
  workspaceProxyStatusForBusiness: vi.fn()
}));
vi.mock("@/lib/db/caldav-connections", () => ({ getActiveCaldavConnection: vi.fn() }));
vi.mock("@/lib/caldav/client", () => ({ fetchCaldavEvents: vi.fn() }));

import { logger } from "@/lib/logger";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { workspaceProxyForBusiness, workspaceProxyStatusForBusiness } from "@/lib/workspace/proxy";
import { fetchCaldavEvents } from "@/lib/caldav/client";
import { searchOneReadConnection } from "@/lib/calendar-tools/event-search";
import {
  loadCaldavSnapshot,
  loadEventPageSnapshot,
  loadListSnapshot,
  type CalendarReadDeps
} from "@/lib/calendar-tools/event-snapshot";
import type { CalendarEventInput } from "@/lib/ai-flows/trigger-eval";

const BIZ = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2026-10-31T12:00:00.000Z");
const START = "2026-10-31T12:00:00.000Z";
const END = "2026-11-14T12:00:00.000Z";

type SnapshotRow = {
  payload: unknown;
  windowStart: string | null;
  windowEnd: string | null;
  fetchedAt: string | null;
  failed: boolean;
  refreshUntil: string | null;
};

type Store = NonNullable<CalendarReadDeps["store"]>;

function row(over: Partial<SnapshotRow> = {}): SnapshotRow {
  return {
    payload: { events: [], overflowed: false },
    windowStart: "2026-10-31T12:00:00.000Z",
    windowEnd: "2026-11-20T12:00:00.000Z",
    fetchedAt: "2026-10-31T11:59:00.000Z",
    failed: false,
    refreshUntil: null,
    ...over
  };
}

function scriptStore(behavior: {
  reads?: Array<SnapshotRow | null | Error | string>;
  claims?: Array<boolean | Error | string>;
  saveError?: Error | string | null;
  releaseError?: Error | string | null;
}): { store: Store; saves: Array<Record<string, unknown>>; claims: Array<Record<string, unknown>> } {
  const reads = [...(behavior.reads ?? [])];
  const claims = [...(behavior.claims ?? [])];
  const saves: Array<Record<string, unknown>> = [];
  const claimArgs: Array<Record<string, unknown>> = [];
  const store: Store = {
    async read() {
      const next = reads.shift() ?? null;
      if (next instanceof Error || typeof next === "string") throw next;
      return next;
    },
    async claim(input) {
      claimArgs.push(input as unknown as Record<string, unknown>);
      const next = claims.shift() ?? false;
      if (next instanceof Error || typeof next === "string") throw next;
      return next;
    },
    async save(input) {
      if (behavior.saveError) throw behavior.saveError;
      saves.push(input as unknown as Record<string, unknown>);
    },
    async release() {
      if (behavior.releaseError) throw behavior.releaseError;
    }
  };
  return { store, saves, claims: claimArgs };
}

function deps(store: Store, over: Partial<CalendarReadDeps> = {}): CalendarReadDeps {
  return {
    store,
    now: () => NOW,
    sleep: async () => undefined,
    ttlMs: 180_000,
    waitMs: 0,
    pollMs: 100,
    leaseMs: 20_000,
    useSnapshot: true,
    ...over
  };
}

function event(over: Partial<CalendarEventInput> = {}): CalendarEventInput {
  return {
    id: "ev-1",
    title: "Intro",
    description: "call",
    location: "room",
    organizerEmail: "owner@example.com",
    attendees: ["Lead <lead@example.com>"],
    startIso: "2026-11-02T17:00:00.000Z",
    endIso: "2026-11-02T17:30:00.000Z",
    allDay: false,
    cancelled: false,
    calendar: "primary",
    timeZone: "America/Phoenix",
    ...over
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(createSupabaseServiceClient).mockReset();
  delete process.env.CALENDAR_SNAPSHOT_TTL_MS;
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
});

describe("loadEventPageSnapshot", () => {
  it("reads a fresh snapshot and does not call the provider", async () => {
    const saved = event();
    const { store, saves, claims } = scriptStore({
      reads: [
        row({
          payload: {
            events: [saved],
            overflowed: false
          }
        })
      ]
    });
    const fetch = vi.fn();
    const page = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "conn",
      calendarId: null,
      timeMin: START,
      timeMax: END,
      deps: deps(store),
      fetch
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(claims).toHaveLength(0);
    expect(saves).toHaveLength(0);
    expect(page.failed).toBe(false);
    expect(page.events[0]).toMatchObject({ id: "ev-1", title: "Intro", calendar: "primary" });
  });

  it("claims a miss, fetches once, and serves that snapshot to the next run", async () => {
    let stored: SnapshotRow | null = null;
    const store: Store = {
      async read() {
        return stored;
      },
      async claim() {
        if (stored?.fetchedAt) return false;
        stored = row({ fetchedAt: null, payload: {}, refreshUntil: "2026-10-31T12:00:20.000Z" });
        return true;
      },
      async save(input) {
        stored = {
          payload: input.payload,
          windowStart: input.windowStart,
          windowEnd: input.windowEnd,
          fetchedAt: input.fetchedAt,
          failed: input.failed,
          refreshUntil: null
        };
      },
      async release() {
        if (stored) stored = { ...stored, refreshUntil: null };
      }
    };
    let fetches = 0;
    const gate = deferred();
    const fetch = vi.fn(async (window: { start: string; end: string }) => {
      fetches += 1;
      expect(Date.parse(window.end) - Date.parse(END)).toBe(180_000);
      await gate.promise;
      return { events: [event()], failed: false, overflowed: false };
    });
    const input = {
      businessId: BIZ,
      provider: "google",
      connectionId: "conn",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: deps(store),
      fetch
    };
    const first = loadEventPageSnapshot(input);
    const second = loadEventPageSnapshot(input);
    gate.resolve();
    const [a, b] = await Promise.all([first, second]);
    expect(fetches).toBe(1);
    expect(a.events).toHaveLength(1);
    expect(b.events).toHaveLength(1);
    const third = await loadEventPageSnapshot(input);
    expect(fetches).toBe(1);
    expect(third.events[0]?.id).toBe("ev-1");
  });

  it("does not reuse another calendar's snapshot", async () => {
    const { store } = scriptStore({ reads: [null, null], claims: [true, true] });
    const fetch = vi.fn(async () => ({ events: [event()], failed: false, overflowed: false }));
    await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "conn",
      calendarId: "cal-a",
      timeMin: START,
      timeMax: END,
      deps: deps(store),
      fetch
    });
    await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "microsoft",
      connectionId: "conn",
      calendarId: "cal-b",
      timeMin: START,
      timeMax: END,
      deps: deps(store),
      fetch
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("waits for the in-flight refresh, then refreshes when the window is short", async () => {
    const leased = row({
      fetchedAt: null,
      refreshUntil: "2026-10-31T12:00:30.000Z",
      payload: {}
    });
    const wide = row({
      windowEnd: "2026-12-01T00:00:00.000Z",
      payload: { events: [event({ id: "wide" })], overflowed: true }
    });
    const { store, claims } = scriptStore({
      reads: [null, leased, leased, wide],
      claims: [false, true]
    });
    const fetch = vi.fn(async () => ({ events: [event({ id: "new" })], failed: false, overflowed: false }));
    const waited = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "conn",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: deps(store, { waitMs: 20, pollMs: 10 }),
      fetch
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(waited.events[0]?.id).toBe("wide");
    expect(waited.overflowed).toBe(true);
    expect(claims).toHaveLength(1);

    const short = row({ windowEnd: "2026-11-01T00:00:00.000Z" });
    const again = scriptStore({ reads: [short], claims: [true] });
    const refreshed = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "conn-2",
      calendarId: " ",
      timeMin: START,
      timeMax: END,
      deps: deps(again.store),
      fetch
    });
    expect(refreshed.events[0]?.id).toBe("new");
    expect(again.claims[0]?.calendarKey).toBe(`events:google:conn-2:primary`);
    expect(String(again.claims[0]?.calendarKey).length).toBeLessThanOrEqual(400);
  });

  it("refreshes a fresh failure when the circuit probe asks", async () => {
    const freshFail = row({
      failed: true,
      payload: { events: [], overflowed: false },
      fetchedAt: "2026-10-31T11:59:30.000Z"
    });
    const cached = scriptStore({ reads: [freshFail] });
    const skipped = vi.fn();
    const quiet = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "conn",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: deps(cached.store),
      fetch: skipped
    });
    expect(skipped).not.toHaveBeenCalled();
    expect(quiet.failed).toBe(true);

    const forced = scriptStore({ reads: [freshFail], claims: [true] });
    const live = vi.fn(async () => ({
      events: [event({ id: "live" })],
      failed: false,
      overflowed: false
    }));
    const page = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "conn-force",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: deps(forced.store, { forceRefresh: true }),
      fetch: live
    });
    expect(live).toHaveBeenCalled();
    expect(page.events[0]?.id).toBe("live");
    expect(forced.claims[0]).toMatchObject({ force: true });
  });

  it("does not let a probe join an in-flight cached read", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { store } = scriptStore({ reads: [null, null], claims: [true, true] });
    const fetch = vi.fn(async () => {
      await gate;
      return { events: [], failed: true, overflowed: false };
    });
    const shared = {
      businessId: BIZ,
      provider: "google" as const,
      connectionId: "conn-flight",
      calendarId: "primary",
      timeMin: START,
      timeMax: END
    };
    const first = loadEventPageSnapshot({
      ...shared,
      deps: deps(store),
      fetch
    });
    const second = loadEventPageSnapshot({
      ...shared,
      deps: deps(store, { forceRefresh: true }),
      fetch
    });
    release();
    const [cached, probe] = await Promise.all([first, second]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(cached.failed).toBe(true);
    expect(probe.failed).toBe(true);
  });

  it("does not treat a cached failure as the probe's live read", async () => {
    const freshFail = row({
      failed: true,
      payload: { events: [], overflowed: false },
      fetchedAt: "2026-10-31T11:59:30.000Z",
      refreshUntil: "2026-10-31T12:00:00.050Z"
    });
    const { store, claims } = scriptStore({
      reads: [freshFail, freshFail, freshFail, null],
      claims: [false, true]
    });
    const live = vi.fn(async () => ({
      events: [event({ id: "live-probe" })],
      failed: false,
      overflowed: false
    }));
    const page = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "conn-probe",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: deps(store, { forceRefresh: true, waitMs: 20, pollMs: 10 }),
      fetch: live
    });
    expect(live).toHaveBeenCalled();
    expect(page.events[0]?.id).toBe("live-probe");
    expect(claims[1]).toMatchObject({ force: true });
  });

  it("keeps a fresh success found after a probe loses the lease", async () => {
    const freshFail = row({
      failed: true,
      fetchedAt: "2026-10-31T11:59:30.000Z",
      refreshUntil: "2026-10-31T12:00:00.050Z"
    });
    const freshOk = row({
      failed: false,
      fetchedAt: "2026-10-31T11:59:30.000Z",
      payload: {
        events: [{ id: "cached-ok", title: "Visit", attendees: [], startIso: START, endIso: END }],
        overflowed: false
      }
    });
    const { store } = scriptStore({ reads: [freshFail, freshFail, freshOk], claims: [false] });
    const live = vi.fn();
    const page = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "conn-after",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: deps(store, { forceRefresh: true, waitMs: 0, pollMs: 10 }),
      fetch: live
    });
    expect(live).not.toHaveBeenCalled();
    expect(page.events[0]?.id).toBe("cached-ok");
  });

  it("gives up when the lease is held for the whole wait", async () => {
    const leased = row({ fetchedAt: null, refreshUntil: "2026-10-31T13:00:00.000Z" });
    const { store } = scriptStore({
      reads: [leased, leased, leased, leased],
      claims: [false, false]
    });
    const fetch = vi.fn();
    const page = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "conn",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: deps(store, { waitMs: 20, pollMs: 10 }),
      fetch
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(page).toEqual({ events: [], failed: true, overflowed: false });
  });

  it("stops waiting when the lease drops and then claims", async () => {
    const dropped = row({ fetchedAt: null, refreshUntil: "not-a-date" });
    const { store, claims } = scriptStore({
      reads: [null, dropped, null],
      claims: [false, true]
    });
    const fetch = vi.fn(async () => ({ events: [], failed: false, overflowed: false }));
    const page = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "conn",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: deps(store, { waitMs: 50, pollMs: 10 }),
      fetch
    });
    expect(page.failed).toBe(false);
    expect(claims).toHaveLength(2);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps a failed snapshot until the TTL and does not refill it from elsewhere", async () => {
    const { store } = scriptStore({
      reads: [row({ failed: true, payload: null, windowStart: null, windowEnd: null })]
    });
    const fetch = vi.fn();
    const page = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "conn",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: deps(store),
      fetch
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(page.failed).toBe(true);
  });

  it("refreshes a stale or malformed snapshot and stores a provider failure", async () => {
    const stale = row({ fetchedAt: "2026-10-31T11:00:00.000Z" });
    const malformed = row({ payload: { events: "nope" } });
    const badDate = row({ windowStart: "nope", windowEnd: "nope" });
    const { store, saves } = scriptStore({
      reads: [stale],
      claims: [true]
    });
    const fetch = vi.fn(async () => ({ events: [], failed: true, overflowed: false }));
    const failed = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "conn",
      calendarId: "x".repeat(500),
      timeMin: START,
      timeMax: END,
      deps: deps(store),
      fetch
    });
    expect(failed.failed).toBe(true);
    expect(saves[0]?.failed).toBe(true);
    expect(String(saves[0]?.calendarKey).length).toBe(400);

    const broken = scriptStore({ reads: [malformed, badDate], claims: [true, true] });
    await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "conn",
      calendarId: "primary",
      timeMin: "not-a-date",
      timeMax: "also-bad",
      deps: deps(broken.store),
      fetch: async (window) => {
        expect(window.end).toBe("also-bad");
        return { events: [event()], failed: false, overflowed: false };
      }
    });
    await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "conn-b",
      calendarId: "",
      timeMin: START,
      timeMax: END,
      deps: deps(broken.store),
      fetch: async () => ({ events: [event()], failed: false, overflowed: false })
    });
  });

  it("fetches live when the claim fails, and still returns the page if save or release fails", async () => {
    const claimed = scriptStore({ reads: [new Error("read down")], claims: ["claim down"] });
    const live = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "conn",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: deps(claimed.store),
      fetch: async () => ({ events: [event()], failed: false, overflowed: false })
    });
    expect(live.events).toHaveLength(1);
    expect(claimed.saves).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalledWith(
      "calendar snapshot: read failed",
      expect.objectContaining({ error: "read down" })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "calendar snapshot: claim failed",
      expect.objectContaining({ error: "claim down" })
    );

    const stringRead = scriptStore({ reads: ["string read"], claims: [new Error("claim err")] });
    await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "conn",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: deps(stringRead.store),
      fetch: async () => ({ events: [], failed: false, overflowed: false })
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "calendar snapshot: read failed",
      expect.objectContaining({ error: "string read" })
    );

    const saveBoom = scriptStore({
      reads: [null],
      claims: [true],
      saveError: new Error("save down"),
      releaseError: "release down"
    });
    const kept = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "conn",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: deps(saveBoom.store),
      fetch: async () => ({ events: [event({ id: "kept" })], failed: false, overflowed: false })
    });
    expect(kept.events[0]?.id).toBe("kept");
    expect(logger.warn).toHaveBeenCalledWith(
      "calendar snapshot: save failed",
      expect.objectContaining({ error: "save down" })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "calendar snapshot: release failed",
      expect.objectContaining({ error: "release down" })
    );

    const providerBoom = scriptStore({ reads: [null], claims: [true], saveError: "save string" });
    const unread = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "conn",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: deps(providerBoom.store),
      fetch: async () => {
        throw "provider down";
      }
    });
    expect(unread.failed).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      "calendar snapshot: provider read failed",
      expect.objectContaining({ error: "provider down" })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "calendar snapshot: save failed",
      expect.objectContaining({ error: "save string" })
    );
  });

  it("uses the default clock, sleep, and TTL, including a thrown refresh", async () => {
    const { store, claims } = scriptStore({
      reads: [null, row({ fetchedAt: new Date().toISOString() })],
      claims: [false]
    });
    const page = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "conn",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: { useSnapshot: true, store, waitMs: 1, pollMs: 1, ttlMs: 180_000 },
      fetch: vi.fn()
    });
    expect(page.failed).toBe(false);
    expect(claims[0]?.leaseMs).toBe(20_000);

    process.env.CALENDAR_SNAPSHOT_TTL_MS = "1000";
    const low = scriptStore({ reads: [null], claims: [true] });
    await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "low",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: { useSnapshot: true, store: low.store, now: () => NOW, sleep: async () => undefined },
      fetch: async () => ({ events: [], failed: false, overflowed: false })
    });
    expect(low.claims[0]?.ttlMs).toBe(120_000);

    process.env.CALENDAR_SNAPSHOT_TTL_MS = "999999";
    const high = scriptStore({ reads: [null], claims: [true] });
    await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "high",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: { useSnapshot: true, store: high.store, now: () => NOW, sleep: async () => undefined },
      fetch: async () => ({ events: [], failed: false, overflowed: false })
    });
    expect(high.claims[0]?.ttlMs).toBe(300_000);

    process.env.CALENDAR_SNAPSHOT_TTL_MS = "nope";
    const junk = scriptStore({ reads: [null], claims: [true] });
    await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "junk",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: { useSnapshot: true, store: junk.store, now: () => NOW, sleep: async () => undefined },
      fetch: async () => ({ events: [], failed: false, overflowed: false })
    });
    expect(junk.claims[0]?.ttlMs).toBe(180_000);

    process.env.CALENDAR_SNAPSHOT_TTL_MS = "   ";
    const blank = scriptStore({ reads: [null], claims: [true] });
    await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "blank",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: { useSnapshot: true, store: blank.store, now: () => NOW, sleep: async () => undefined },
      fetch: async () => ({ events: [], failed: false, overflowed: false })
    });
    expect(blank.claims[0]?.ttlMs).toBe(180_000);

    const exploded = scriptStore({ reads: [null] });
    const blown = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "boom",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: {
        useSnapshot: true,
        store: exploded.store,
        now: () => {
          throw new Error("clock down");
        },
        ttlMs: 180_000
      },
      fetch: vi.fn()
    });
    expect(blown.failed).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      "calendar snapshot: refresh failed",
      expect.objectContaining({ error: "clock down" })
    );
  });

  it("round-trips stored events and skips rows that are not events", async () => {
    const long = "d".repeat(5000);
    const attendees = Array.from({ length: 41 }, (_, i) => `person-${i}@example.com`);
    const many = Array.from({ length: 101 }, (_, i) => event({ id: `id-${i}`, title: "t" }));
    const { store } = scriptStore({
      reads: [
        row({
          payload: {
            events: [
              event({ description: long, title: "n".repeat(600), id: "i".repeat(500), attendees }),
              event({ calendar: "shared", organizerEmail: undefined, timeZone: undefined, description: undefined }),
              { id: "", title: "skip" },
              { id: "ok", title: 4 },
              null,
              "nope"
            ],
            overflowed: false
          }
        }),
        row({
          payload: { events: many, overflowed: false }
        })
      ]
    });
    const page = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "conn",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: deps(store),
      fetch: vi.fn()
    });
    expect(page.events).toHaveLength(2);
    expect(page.events[0]?.description?.length).toBe(5000);
    expect(page.events[0]?.attendees).toHaveLength(41);
    expect(page.events[1]?.calendar).toBe("shared");
    expect(page.events[1]?.description).toBe("");

    const capped = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "cap",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: deps(store),
      fetch: vi.fn()
    });
    expect(capped.events).toHaveLength(100);
    expect(capped.overflowed).toBe(true);

    const { store: writer, saves } = scriptStore({ reads: [null], claims: [true] });
    await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "write",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: deps(writer),
      fetch: async () => ({
        events: [
          event({ description: long, attendees, title: "n".repeat(600) }),
          { id: "", title: "no", calendar: "primary" } as CalendarEventInput,
          { id: "bad", title: 1, calendar: "primary" } as unknown as CalendarEventInput,
          event({
            attendees: ["ok", 3 as unknown as string],
            organizerEmail: "",
            timeZone: ""
          })
        ],
        failed: false,
        overflowed: true
      })
    });
    const payload = saves[0]?.payload as { events: Array<Record<string, unknown>>; overflowed: boolean };
    expect(payload.overflowed).toBe(true);
    expect(payload.events).toHaveLength(2);
    expect(String(payload.events[0]?.description).length).toBe(4000);
    expect((payload.events[0]?.attendees as unknown[]).length).toBe(40);
    expect(payload.events[1]?.organizerEmail).toBeNull();
    expect(payload.events[1]?.timeZone).toBeNull();
  });

  it("covers stale windows, a claim that throws on the retry, and an unowned provider failure", async () => {
    const missingWindow = row({ windowStart: null, windowEnd: "2026-11-20T12:00:00.000Z" });
    const missingEnd = row({ windowEnd: null });
    const badFetched = row({ fetchedAt: "nope" });
    const badEnd = row({ windowEnd: "nope" });
    const lateStart = row({ windowStart: "2026-11-01T00:00:00.000Z" });
    const exactTtl = row({ fetchedAt: new Date(NOW.getTime() - 180_000).toISOString() });
    const nullPayload = row({ payload: null });
    const stringPayload = row({ payload: "events" });
    const { store } = scriptStore({
      reads: [missingWindow, missingEnd, badFetched, badEnd, lateStart, exactTtl, nullPayload, stringPayload],
      claims: [true, true, true, true, true, true, true, true]
    });
    const fetch = vi.fn(async () => ({
      events: [
        event({
          calendar: "shared",
          startIso: undefined,
          endIso: undefined,
          location: undefined,
          attendees: undefined
        }),
        { id: 4, title: "nope", calendar: "primary" } as unknown as CalendarEventInput
      ],
      failed: false,
      overflowed: false
    }));
    for (let i = 0; i < 8; i += 1) {
      await loadEventPageSnapshot({
        businessId: BIZ,
        provider: "google",
        connectionId: `gap-${i}`,
        calendarId: "primary",
        timeMin: START,
        timeMax: END,
        deps: deps(store),
        fetch
      });
    }
    expect(fetch).toHaveBeenCalled();

    const retry = scriptStore({
      reads: [null, row({ fetchedAt: null, refreshUntil: null }), null],
      claims: [false, new Error("second claim")]
    });
    const retried = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "retry",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: deps(retry.store, { waitMs: 10, pollMs: 10 }),
      fetch: async () => ({ events: [event({ id: "after" })], failed: false, overflowed: false })
    });
    expect(retried.events[0]?.id).toBe("after");

    const unowned = scriptStore({ reads: [null], claims: ["no lease"] });
    const thrown = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "unowned",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: deps(unowned.store),
      fetch: async () => {
        throw new Error("live down");
      }
    });
    expect(thrown.failed).toBe(true);

    const odd = scriptStore({
      reads: [
        row({
          payload: {
            events: [
              {
                id: "odd",
                title: "T",
                description: 1,
                location: 2,
                organizerEmail: 3,
                attendees: "no",
                startIso: 4,
                endIso: 5,
                calendar: "nope",
                timeZone: 6
              },
              { id: 9, title: "skip" },
              { id: "x", title: 2 }
            ],
            overflowed: false
          }
        })
      ]
    });
    const decoded = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "odd",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: deps(odd.store),
      fetch: vi.fn()
    });
    expect(decoded.events[0]).toMatchObject({
      id: "odd",
      description: "",
      location: "",
      calendar: "primary"
    });
    expect(decoded.events[0]?.startIso).toBeUndefined();
    expect(decoded.events[0]?.organizerEmail).toBeUndefined();
  });

  it("reads the provider directly when no snapshot store is configured", async () => {
    const fetch = vi.fn(async (window: { end: string }) => {
      expect(window.end).toBe(END);
      return { events: [event()], failed: false, overflowed: false };
    });
    const page = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "conn",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      fetch
    });
    expect(page.events).toHaveLength(1);

    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    const optedInWithoutStore = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "opt-in-no-store",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: { useSnapshot: true },
      fetch: async (window) => {
        expect(window.end).toBe(END);
        return { events: [], failed: false, overflowed: false };
      }
    });
    expect(optedInWithoutStore.failed).toBe(false);

    process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54321";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "   ";
    const stillLive = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "blank-key",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      fetch: async () => ({ events: [], failed: false, overflowed: false })
    });
    expect(stillLive.failed).toBe(false);
  });
});

describe("loadListSnapshot", () => {
  it("caches a listed account, a primary fallback, and a failed list", async () => {
    const listed = scriptStore({ reads: [null], claims: [true] });
    const fetch = vi.fn(async () => ({
      kind: "listed" as const,
      calendars: [
        { id: "cal-1", name: "Main" },
        { id: "", name: "skip" }
      ],
      truncated: true
    }));
    const first = await loadListSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "conn",
      deps: deps(listed.store),
      fetch
    });
    expect(first).toEqual({
      kind: "listed",
      calendars: [{ id: "cal-1", name: "Main" }],
      truncated: true
    });
    expect(listed.claims[0]).toMatchObject({ checkWindow: false, neededStart: null, neededEnd: null });

    const cached = scriptStore({
      reads: [
        row({
          payload: {
            kind: "listed",
            calendars: [{ id: "cal-1", name: 5 }, null, { id: "cal-2", name: "Two" }, "bad"],
            truncated: false
          }
        })
      ]
    });
    const fromRow = await loadListSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "cached",
      deps: deps(cached.store),
      fetch: vi.fn()
    });
    expect(fromRow).toEqual({
      kind: "listed",
      calendars: [
        { id: "cal-1", name: "" },
        { id: "cal-2", name: "Two" }
      ],
      truncated: false
    });

    const primary = scriptStore({
      reads: [row({ payload: { kind: "primary", incomplete: false } })]
    });
    const scope = await loadListSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "scope",
      deps: deps(primary.store),
      fetch: vi.fn()
    });
    expect(scope).toEqual({ kind: "primary", incomplete: false });

    const broken = scriptStore({
      reads: [row({ payload: { kind: "listed", calendars: [null] } }), row({ payload: { kind: "listed" } })]
    });
    expect(
      await loadListSnapshot({
        businessId: BIZ,
        provider: "google",
        connectionId: "empty",
        deps: deps(broken.store),
        fetch: vi.fn()
      })
    ).toEqual({ kind: "primary", incomplete: true });
    expect(
      await loadListSnapshot({
        businessId: BIZ,
        provider: "google",
        connectionId: "nocal",
        deps: deps(broken.store),
        fetch: vi.fn()
      })
    ).toEqual({ kind: "primary", incomplete: true });

    const failed = scriptStore({ reads: [null], claims: [true] });
    const again = await loadListSnapshot({
      businessId: BIZ,
      provider: "outlook",
      connectionId: "c".repeat(500),
      deps: deps(failed.store),
      fetch: async () => ({ kind: "primary", incomplete: true })
    });
    expect(again).toEqual({ kind: "primary", incomplete: true });
    expect(failed.saves[0]?.failed).toBe(true);
    expect(String(failed.claims[0]?.calendarKey).startsWith("list:outlook:")).toBe(true);

    const failedRow = scriptStore({
      reads: [
        row({ failed: true, payload: { kind: "primary", incomplete: true } }),
        row({ payload: null }),
        row({ payload: "list" }),
        row({ payload: { kind: "other" } })
      ],
      claims: [true, true, true]
    });
    expect(
      await loadListSnapshot({
        businessId: BIZ,
        provider: "google",
        connectionId: "failed-row",
        deps: deps(failedRow.store),
        fetch: vi.fn()
      })
    ).toEqual({ kind: "primary", incomplete: true });
    const listFetch = vi.fn(async () => ({ kind: "listed" as const, calendars: [{ id: "only", name: "Only" }], truncated: false }));
    for (const id of ["null-payload", "string-payload", "other-kind"]) {
      await loadListSnapshot({
        businessId: BIZ,
        provider: "google",
        connectionId: id,
        deps: deps(failedRow.store),
        fetch: listFetch
      });
    }
    expect(listFetch).toHaveBeenCalledTimes(3);

    const listThrew = scriptStore({ reads: [null], claims: [true] });
    const afterThrow = await loadListSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "list-throw",
      deps: deps(listThrew.store),
      fetch: async () => {
        throw new Error("list down");
      }
    });
    expect(afterThrow).toEqual({ kind: "primary", incomplete: true });

    const direct = await loadListSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "direct",
      fetch: async () => ({ kind: "primary", incomplete: false })
    });
    expect(direct).toEqual({ kind: "primary", incomplete: false });
  });
});

describe("loadCaldavSnapshot", () => {
  it("caches hits and skips rows that are not events", async () => {
    const { store, saves } = scriptStore({ reads: [null], claims: [true] });
    const saved = await loadCaldavSnapshot({
      businessId: BIZ,
      connectionId: "caldav-1",
      timeMin: START,
      timeMax: END,
      deps: deps(store),
      fetch: async () => ({
        hits: [
          {
            id: "u1",
            title: "Visit",
            start: START,
            end: END,
            allDay: false,
            description: "n".repeat(5000),
            location: "office",
            attendees: [
              { name: "Ann", email: "ann@example.com" },
              { name: null, email: null }
            ],
            calendar: { provider: "caldav", label: "Home", ref: "caldav:caldav-1" }
          },
          {
            id: "",
            title: "skip",
            start: null,
            end: null,
            allDay: false,
            attendees: [],
            calendar: { provider: "caldav", label: "Home", ref: "caldav:1" }
          }
        ],
        failed: false
      })
    });
    expect(saved.hits).toHaveLength(1);
    expect(saved.hits[0]?.description?.length).toBe(4000);
    expect(saves[0]?.failed).toBe(false);

    const cached = scriptStore({
      reads: [
        row({
          payload: {
            hits: [
              {
                id: "u2",
                title: "Later",
                start: 5,
                end: null,
                allDay: true,
                attendees: [null, { name: 4, email: 5 }, { name: "Bo", email: "bo@example.com" }],
                calendar: { provider: "microsoft", label: "Work", ref: "ref" }
              },
              {
                id: "u3",
                title: "Other",
                calendar: { provider: "nope", label: "L", ref: "r" }
              },
              { id: "u4", title: "Missing calendar" },
              { id: "u5", title: "Bad label", calendar: { provider: "google", label: 1, ref: "r" } },
              null
            ]
          }
        })
      ]
    });
    const hits = await loadCaldavSnapshot({
      businessId: BIZ,
      connectionId: "cached",
      timeMin: START,
      timeMax: END,
      deps: deps(cached.store),
      fetch: vi.fn()
    });
    expect(hits.failed).toBe(false);
    expect(hits.hits.map((hit) => hit.id)).toEqual(["u2", "u3"]);
    expect(hits.hits[0]?.calendar.provider).toBe("microsoft");
    expect(hits.hits[0]?.start).toBeNull();
    expect(hits.hits[0]?.attendees[0]).toEqual({ name: null, email: null });
    expect(hits.hits[0]?.attendees[1]).toEqual({ name: "Bo", email: "bo@example.com" });
    expect(hits.hits[1]?.calendar.provider).toBe("google");
    expect(hits.hits[1]?.description).toBe("");

    const failed = scriptStore({
      reads: [row({ failed: true, payload: null })]
    });
    const unread = await loadCaldavSnapshot({
      businessId: BIZ,
      connectionId: "failed",
      timeMin: START,
      timeMax: END,
      deps: deps(failed.store),
      fetch: vi.fn()
    });
    expect(unread).toEqual({ hits: [], failed: true, overflowed: false });

    const gaps = scriptStore({
      reads: [
        row({ payload: null }),
        row({ payload: { hits: "no" } }),
        row({
          payload: {
            hits: [
              { id: 1, title: "no" },
              { id: "t", title: 2, calendar: { provider: "google", label: "L", ref: "r" } },
              {
                id: "bare",
                title: "Bare",
                calendar: { provider: "caldav", label: "L", ref: "r" }
              }
            ]
          }
        })
      ],
      claims: [true, true]
    });
    const gapFetch = vi.fn(async () => ({
      hits: [
        {
          id: "long",
          title: "T",
          start: null,
          end: null,
          allDay: true,
          attendees: [{ name: "n".repeat(250), email: "e".repeat(400) }],
          calendar: { provider: "caldav" as const, label: "Home", ref: "ref" }
        }
      ],
      failed: false
    }));
    await loadCaldavSnapshot({
      businessId: BIZ,
      connectionId: "gap-null",
      timeMin: START,
      timeMax: END,
      deps: deps(gaps.store),
      fetch: gapFetch
    });
    await loadCaldavSnapshot({
      businessId: BIZ,
      connectionId: "gap-hits",
      timeMin: START,
      timeMax: END,
      deps: deps(gaps.store),
      fetch: gapFetch
    });
    const bare = await loadCaldavSnapshot({
      businessId: BIZ,
      connectionId: "gap-bare",
      timeMin: START,
      timeMax: END,
      deps: deps(gaps.store),
      fetch: vi.fn()
    });
    expect(bare.hits[0]?.id).toBe("bare");
    expect(bare.hits[0]?.location).toBe("");
    expect(gapFetch).toHaveBeenCalled();
    const savedHit = (gaps.saves[0]?.payload as { hits: Array<Record<string, unknown>> }).hits[0];
    expect(String((savedHit?.attendees as Array<{ name: string }>)[0]?.name).length).toBe(200);

    const direct = await loadCaldavSnapshot({
      businessId: BIZ,
      connectionId: "direct",
      timeMin: START,
      timeMax: END,
      fetch: async (window) => {
        expect(window.end).toBe(END);
        return { hits: [], failed: false };
      }
    });
    expect(direct).toEqual({ hits: [], failed: false, overflowed: false });

    const many = Array.from({ length: 101 }, (_, i) => ({
      id: `h-${i}`,
      title: "Busy",
      start: START,
      end: END,
      allDay: false,
      attendees: [] as { name: string | null; email: string | null }[],
      calendar: { provider: "caldav" as const, label: "Home", ref: "ref" }
    }));
    const capped = scriptStore({ reads: [null], claims: [true] });
    const truncated = await loadCaldavSnapshot({
      businessId: BIZ,
      connectionId: "overflow",
      timeMin: START,
      timeMax: END,
      deps: deps(capped.store),
      fetch: async () => ({ hits: many, failed: false })
    });
    expect(truncated.hits.map((hit) => hit.id)).toContain("h-100");
    expect(truncated.hits).toHaveLength(101);
    expect(truncated.overflowed).toBe(false);
    expect(truncated.failed).toBe(false);
    const savedIds = (
      capped.saves[0]?.payload as { hits: Array<{ id: string }> }
    ).hits.map((hit) => hit.id);
    expect(savedIds).toContain("h-100");
    const liveMany = await loadCaldavSnapshot({
      businessId: BIZ,
      connectionId: "live-overflow",
      timeMin: START,
      timeMax: END,
      fetch: async () => ({ hits: many, failed: false })
    });
    expect(liveMany.hits).toHaveLength(101);
    expect(liveMany.overflowed).toBe(false);

    const flagged = scriptStore({
      reads: [
        row({
          payload: {
            hits: [
              {
                id: "flagged",
                title: "Later",
                calendar: { provider: "caldav", label: "Home", ref: "ref" }
              }
            ],
            overflowed: true
          }
        })
      ]
    });
    const flaggedPage = await loadCaldavSnapshot({
      businessId: BIZ,
      connectionId: "flagged",
      timeMin: START,
      timeMax: END,
      deps: deps(flagged.store),
      fetch: vi.fn()
    });
    expect(flaggedPage.hits.map((hit) => hit.id)).toEqual(["flagged"]);
    expect(flaggedPage.overflowed).toBe(true);
    expect(flaggedPage.failed).toBe(false);
  });

  it("fails a CalDAV snapshot that is too large to store, instead of keeping a prefix", async () => {
    const tooMany = Array.from({ length: 2001 }, (_, i) => ({
      id: `big-${i}`,
      title: "Busy",
      start: START,
      end: END,
      allDay: false,
      attendees: [] as { name: string | null; email: string | null }[],
      calendar: { provider: "caldav" as const, label: "Home", ref: "ref" }
    }));
    const huge = scriptStore({ reads: [null], claims: [true] });
    const refused = await loadCaldavSnapshot({
      businessId: BIZ,
      connectionId: "huge",
      timeMin: START,
      timeMax: END,
      deps: deps(huge.store),
      fetch: async () => ({ hits: tooMany, failed: false })
    });
    expect(refused.failed).toBe(true);
    expect(refused.hits).toEqual([]);
    expect(huge.saves[0]?.failed).toBe(false);
    expect((huge.saves[0]?.payload as { hits: unknown[]; overflowed: boolean }).overflowed).toBe(true);
    expect((huge.saves[0]?.payload as { hits: unknown[] }).hits).toEqual([]);

    const partial = scriptStore({ reads: [null], claims: [true] });
    const incomplete = await loadCaldavSnapshot({
      businessId: BIZ,
      connectionId: "partial",
      timeMin: START,
      timeMax: END,
      deps: deps(partial.store),
      fetch: async () => ({
        hits: tooMany.slice(0, 2),
        failed: false,
        overflowed: true
      })
    });
    expect(incomplete.failed).toBe(true);
    expect(incomplete.hits).toEqual([]);
    expect(partial.saves[0]?.failed).toBe(false);

    const down = scriptStore({ reads: [null], claims: [true] });
    const failedFetch = await loadCaldavSnapshot({
      businessId: BIZ,
      connectionId: "down",
      timeMin: START,
      timeMax: END,
      deps: deps(down.store),
      fetch: async () => ({ hits: [], failed: true })
    });
    expect(failedFetch).toEqual({ hits: [], failed: true, overflowed: false });
    expect(down.saves[0]?.failed).toBe(true);
  });

  it("stores a thrown CalDAV read as a failure", async () => {
    const { store } = scriptStore({ reads: [null], claims: [true] });
    const page = await loadCaldavSnapshot({
      businessId: BIZ,
      connectionId: "throw",
      timeMin: START,
      timeMax: END,
      deps: deps(store),
      fetch: async () => {
        throw new Error("caldav down");
      }
    });
    expect(page.failed).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      "calendar snapshot: provider read failed",
      expect.objectContaining({ error: "caldav down" })
    );
  });
});

describe("supabase snapshot store", () => {
  function dbMock(opts: {
    read: { data: unknown; error: { message: string } | null };
    claim: { data: unknown; error: { message: string } | null };
    updateError?: { message: string } | null;
    updateErrorSecond?: { message: string } | null;
  }) {
    const maybeSingle = vi.fn().mockResolvedValue(opts.read);
    const selectEq2 = vi.fn(() => ({ maybeSingle }));
    const selectEq1 = vi.fn(() => ({ eq: selectEq2 }));
    const select = vi.fn(() => ({ eq: selectEq1 }));
    const updateEq3 = vi
      .fn()
      .mockResolvedValueOnce({ error: opts.updateError ?? null })
      .mockResolvedValueOnce({ error: opts.updateErrorSecond ?? null });
    const updateEq2 = vi.fn(() => ({ eq: updateEq3 }));
    const updateEq1 = vi.fn(() => ({ eq: updateEq2 }));
    const update = vi.fn(() => ({ eq: updateEq1 }));
    const rpc = vi.fn().mockResolvedValue(opts.claim);
    const from = vi.fn(() => ({ select, update }));
    return { client: { from, rpc }, rpc, update, updateEq2 };
  }

  it("claims, saves, and reads through the service client", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54321";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-test";
    const db = dbMock({
      read: { data: null, error: null },
      claim: { data: true, error: null }
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db.client as never);
    const page = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "conn",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: { useSnapshot: true, now: () => NOW, sleep: async () => undefined, ttlMs: 180_000 },
      fetch: async () => ({ events: [event()], failed: false, overflowed: false })
    });
    expect(page.events).toHaveLength(1);
    expect(db.rpc).toHaveBeenCalledWith(
      "claim_calendar_event_snapshot",
      expect.objectContaining({
        p_business_id: BIZ,
        p_ttl_seconds: 180,
        p_lease_seconds: 20,
        p_check_window: true
      })
    );
    expect(db.update).toHaveBeenCalled();
  });

  it("serves a stored row and treats client errors as a live read", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54321";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-test";
    const fresh = dbMock({
      read: {
        data: {
          payload: { events: [event({ id: "stored" })], overflowed: false },
          window_start: START,
          window_end: "2026-11-20T12:00:00.000Z",
          fetched_at: "2026-10-31T11:59:00.000Z",
          failed: false,
          refresh_until: null
        },
        error: null
      },
      claim: { data: false, error: null }
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValueOnce(fresh.client as never);
    const page = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "stored",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: { useSnapshot: true, now: () => NOW, ttlMs: 180_000 },
      fetch: vi.fn()
    });
    expect(page.events[0]?.id).toBe("stored");
    expect(fresh.rpc).not.toHaveBeenCalled();

    const denied = dbMock({
      read: { data: null, error: { message: "denied" } },
      claim: { data: false, error: { message: "rpc denied" } }
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValueOnce(denied.client as never);
    const live = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "denied",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: { useSnapshot: true, now: () => NOW, sleep: async () => undefined, ttlMs: 180_000, waitMs: 0, pollMs: 100 },
      fetch: async () => ({ events: [event({ id: "live" })], failed: false, overflowed: false })
    });
    expect(live.events[0]?.id).toBe("live");

    const badRow = dbMock({
      read: { data: "nope", error: null },
      claim: { data: "yes", error: null }
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValueOnce(badRow.client as never);
    await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "bad-row",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: { useSnapshot: true, now: () => NOW, sleep: async () => undefined, ttlMs: 180_000, waitMs: 0, pollMs: 100 },
      fetch: async () => ({ events: [], failed: false, overflowed: false })
    });

    const saveDenied = dbMock({
      read: { data: null, error: null },
      claim: { data: true, error: null },
      updateError: { message: "update denied" },
      updateErrorSecond: { message: "release denied" }
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValueOnce(saveDenied.client as never);
    const kept = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "save-denied",
      calendarId: null,
      timeMin: START,
      timeMax: END,
      deps: { useSnapshot: true, now: () => NOW, ttlMs: 180_000 },
      fetch: async () => ({ events: [event({ id: "kept" })], failed: false, overflowed: false })
    });
    expect(kept.events[0]?.id).toBe("kept");
    expect(logger.warn).toHaveBeenCalledWith(
      "calendar snapshot: save failed",
      expect.objectContaining({ error: "update denied" })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "calendar snapshot: release failed",
      expect.objectContaining({ error: "release denied" })
    );

    vi.mocked(createSupabaseServiceClient).mockRejectedValueOnce(new Error("factory down"));
    const fallback = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "factory",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: { useSnapshot: true, now: () => NOW, ttlMs: 180_000 },
      fetch: async () => ({ events: [event({ id: "fallback" })], failed: false, overflowed: false })
    });
    expect(fallback.events[0]?.id).toBe("fallback");
    expect(logger.warn).toHaveBeenCalledWith(
      "calendar snapshot: store unavailable, reading the provider",
      expect.objectContaining({ error: "factory down" })
    );

    const nullPayload = dbMock({
      read: { data: null, error: null },
      claim: { data: true, error: null }
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValueOnce(nullPayload.client as never);
    const negative = await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "null-payload",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: { useSnapshot: true, now: () => NOW, ttlMs: 180_000 },
      fetch: async () => {
        throw new Error("empty");
      }
    });
    expect(negative.failed).toBe(true);
    expect(nullPayload.update).toHaveBeenCalledWith(expect.objectContaining({ payload: {}, failed: true }));

    const missingPayload = dbMock({
      read: {
        data: {
          window_start: "",
          window_end: START,
          fetched_at: "2026-10-31T11:59:00.000Z",
          failed: false
        },
        error: null
      },
      claim: { data: true, error: null }
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValueOnce(missingPayload.client as never);
    await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "missing-payload",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: { useSnapshot: true, now: () => NOW, ttlMs: 180_000 },
      fetch: async () => ({ events: [], failed: false, overflowed: false })
    });

    const releaseOk = dbMock({
      read: { data: null, error: null },
      claim: { data: true, error: null },
      updateError: { message: "update denied" }
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValueOnce(releaseOk.client as never);
    await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "release-ok",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: { useSnapshot: true, now: () => NOW, ttlMs: 180_000 },
      fetch: async () => ({ events: [event()], failed: false, overflowed: false })
    });

    vi.mocked(createSupabaseServiceClient).mockRejectedValueOnce("factory string");
    await loadEventPageSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "factory-string",
      calendarId: "primary",
      timeMin: START,
      timeMax: END,
      deps: { useSnapshot: true, now: () => NOW, ttlMs: 180_000 },
      fetch: async () => ({ events: [], failed: false, overflowed: false })
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "calendar snapshot: store unavailable, reading the provider",
      expect.objectContaining({ error: "factory string" })
    );
  });

  it("claims with the caller's clock when the needed window is a list", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54321";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-test";
    const db = dbMock({
      read: { data: null, error: null },
      claim: { data: true, error: null }
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db.client as never);
    await loadListSnapshot({
      businessId: BIZ,
      provider: "google",
      connectionId: "list-db",
      deps: { useSnapshot: true, now: () => NOW, ttlMs: 180_000 },
      fetch: async () => ({ kind: "primary", incomplete: false })
    });
    expect(db.rpc).toHaveBeenCalledWith(
      "claim_calendar_event_snapshot",
      expect.objectContaining({
        p_check_window: false,
        p_needed_start: NOW.toISOString(),
        p_needed_end: NOW.toISOString()
      })
    );
  });
});

describe("search uses the snapshot and booking does not", () => {
  it("reads each calendar once for two runs and still searches only that calendar", async () => {
    vi.mocked(workspaceProxyStatusForBusiness).mockResolvedValue({
      status: 200,
      data: {
        items: [
          { id: "cal-a", summary: "A", accessRole: "owner" },
          { id: "cal-b", summary: "B", accessRole: "owner" }
        ]
      }
    });
    vi.mocked(workspaceProxyForBusiness).mockImplementation(async (_biz, _link, config) => {
      const id = String(config.endpoint).includes("cal-b") ? "ev-b" : "ev-a";
      return {
        data: {
          items: [
            {
              id,
              status: "confirmed",
              summary: "Intro",
              attendees: [{ email: "lead@example.com" }],
              start: { dateTime: "2026-11-02T17:00:00Z" },
              end: { dateTime: "2026-11-02T17:30:00Z" }
            }
          ]
        }
      } as never;
    });
    let stored = new Map<string, SnapshotRow>();
    const store: Store = {
      async read(_businessId, calendarKey) {
        return stored.get(calendarKey) ?? null;
      },
      async claim(input) {
        if (stored.has(input.calendarKey)) return false;
        stored.set(input.calendarKey, row({ fetchedAt: null, payload: {} }));
        return true;
      },
      async save(input) {
        stored.set(input.calendarKey, {
          payload: input.payload,
          windowStart: input.windowStart,
          windowEnd: input.windowEnd,
          fetchedAt: input.fetchedAt,
          failed: input.failed,
          refreshUntil: null
        });
      },
      async release(_businessId, calendarKey) {
        const current = stored.get(calendarKey);
        if (current) stored.set(calendarKey, { ...current, refreshUntil: null });
      }
    };
    const connection = {
      ref: "workspace:conn",
      provider: "google" as const,
      connectionId: "conn",
      providerConfigKey: "google",
      label: "Google: owner@example.com",
      needsReauth: false
    };
    const query = { email: "lead@example.com", now: NOW, days: 14 };
    const first = await searchOneReadConnection(BIZ, connection, query, deps(store));
    const callsAfterFirst = vi.mocked(workspaceProxyForBusiness).mock.calls.length;
    expect(callsAfterFirst).toBe(2);
    expect(first.events.map((hit) => hit.id).sort()).toEqual(["ev-a", "ev-b"]);
    const second = await searchOneReadConnection(BIZ, connection, query, deps(store));
    expect(vi.mocked(workspaceProxyForBusiness).mock.calls.length).toBe(callsAfterFirst);
    expect(vi.mocked(workspaceProxyStatusForBusiness).mock.calls.length).toBe(1);
    expect(second.events.map((hit) => hit.id).sort()).toEqual(["ev-a", "ev-b"]);
    expect(stored.has("events:google:conn:cal-a")).toBe(true);
    expect(stored.has("events:google:conn:cal-b")).toBe(true);
    expect(stored.get("events:google:conn:cal-a")?.payload).not.toEqual(
      stored.get("events:google:conn:cal-b")?.payload
    );
  });

  it("does not cache a search that did not opt in, even when the service role is configured", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54321";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-test";
    vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("snapshot store must not be built"));
    vi.mocked(workspaceProxyStatusForBusiness).mockResolvedValue({
      status: 200,
      data: { items: [{ id: "cal-a", summary: "A", accessRole: "owner" }] }
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { items: [] } } as never);
    await searchOneReadConnection(
      BIZ,
      {
        ref: "workspace:conn",
        provider: "google",
        connectionId: "conn",
        providerConfigKey: "google",
        label: "Google: owner@example.com",
        needsReauth: false
      },
      { email: "lead@example.com", now: NOW, days: 14 }
    );
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
    expect(workspaceProxyForBusiness).toHaveBeenCalled();
  });

  it("marks a truncated CalDAV snapshot incomplete and still readable", async () => {
    const hits = Array.from({ length: 100 }, (_, i) => ({
      id: `h-${i}`,
      title: "Busy",
      start: "2026-11-02T17:00:00.000Z",
      end: "2026-11-02T18:00:00.000Z",
      allDay: false,
      description: "",
      location: "",
      attendees: [] as { name: string | null; email: string | null }[],
      calendar: { provider: "caldav" as const, label: "Home", ref: "caldav:c" }
    }));
    const { store } = scriptStore({
      reads: [row({ payload: { hits, overflowed: true } })]
    });
    const found = await searchOneReadConnection(
      BIZ,
      {
        ref: "caldav:c",
        provider: "caldav",
        connectionId: "c",
        providerConfigKey: "caldav",
        label: "Home",
        needsReauth: false
      },
      { email: "nobody@example.com", now: NOW, days: 14 },
      deps(store)
    );
    expect(found.incomplete).toBe(true);
    expect(found.unreadable).toBe(false);
    expect(fetchCaldavEvents).not.toHaveBeenCalled();
  });

  it("keeps slot confirmation on the live provider", () => {
    const root = join(__dirname, "..");
    const handlers = readFileSync(join(root, "src/lib/calendar-tools/handlers.ts"), "utf8");
    const guard = readFileSync(join(root, "src/lib/calendar-tools/availability-guard.ts"), "utf8");
    expect(handlers.includes("event-snapshot")).toBe(false);
    expect(handlers.includes("loadEventPageSnapshot")).toBe(false);
    expect(guard.includes("event-snapshot")).toBe(false);
    expect(handlers.includes("getWorkspaceBusyBlocks")).toBe(true);
  });
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
