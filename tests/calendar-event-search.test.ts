/**
 * Event details across the calendars a business reads.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/workspace/proxy", () => ({
  workspaceProxyForBusiness: vi.fn(),
  workspaceProxyStatusForBusiness: vi.fn()
}));
vi.mock("@/lib/db/caldav-connections", () => ({ getActiveCaldavConnection: vi.fn() }));
vi.mock("@/lib/caldav/client", () => ({ fetchCaldavEvents: vi.fn() }));
vi.mock("@/lib/calendar-tools/busy-source-store", () => ({
  listEventReadConnections: vi.fn()
}));

import * as calendarPoll from "@/lib/ai-flows/calendar-poll";
import { workspaceProxyForBusiness, workspaceProxyStatusForBusiness } from "@/lib/workspace/proxy";
import { logger } from "@/lib/logger";
import { getActiveCaldavConnection } from "@/lib/db/caldav-connections";
import { fetchCaldavEvents } from "@/lib/caldav/client";
import { listEventReadConnections } from "@/lib/calendar-tools/busy-source-store";
import {
  CALENDAR_PROVIDER_CALL_TIMEOUT_MS,
  CALENDAR_SEARCH_CONCURRENCY,
  searchOneReadConnection,
  searchWorkspaceCalendars
} from "@/lib/calendar-tools/event-search";
import type { EventReadConnection as StoreConnection } from "@/lib/calendar-tools/busy-source-store";

const BIZ = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2026-10-13T15:00:00.000Z");

function connection(over: Partial<StoreConnection> = {}): StoreConnection {
  return {
    ref: "workspace:22222222-2222-4222-8222-222222222222",
    provider: "google",
    connectionId: "conn-1",
    providerConfigKey: "google",
    label: "Google: owner@example.com",
    needsReauth: false,
    ...over
  };
}

function googleEvent(over: Record<string, unknown> = {}) {
  return {
    id: "ev-1",
    status: "confirmed",
    summary: "Intro call",
    organizer: { email: "owner@example.com" },
    attendees: [{ email: "lead@example.com", displayName: "Lead Person" }],
    start: { dateTime: "2026-10-16T17:00:00Z" },
    end: { dateTime: "2026-10-16T17:30:00Z" },
    ...over
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(workspaceProxyStatusForBusiness).mockImplementation(async (_biz, _link, config) => {
    const endpoint = config.endpoint;
    if (endpoint.includes("calendarList")) {
      return {
        status: 200,
        data: { items: [{ id: "primary", summary: "Primary", accessRole: "owner" }] }
      };
    }
    return { status: 200, data: { value: [{ id: "cal-1", name: "Calendar" }] } };
  });
});

describe("searchOneReadConnection", () => {
  it("returns nothing when neither email nor name is given", async () => {
    const found = await searchOneReadConnection(BIZ, connection(), { now: NOW });
    expect(found).toEqual({ events: [], incomplete: false, unreadable: false });
    expect(workspaceProxyForBusiness).not.toHaveBeenCalled();
  });

  it("marks a needs-reauth calendar incomplete without calling it", async () => {
    const found = await searchOneReadConnection(BIZ, connection({ needsReauth: true }), {
      email: "lead@example.com",
      now: NOW
    });
    expect(found).toEqual({ events: [], incomplete: true, unreadable: false });
    expect(workspaceProxyForBusiness).not.toHaveBeenCalled();
  });

  it("matches a Google attendee email or a name in the title", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: {
        items: [
          googleEvent(),
          googleEvent({
            id: "ev-old",
            start: { dateTime: "2026-10-01T17:00:00Z" },
            end: { dateTime: "2026-10-01T17:30:00Z" }
          }),
          googleEvent({ id: "ev-cancel", status: "cancelled", summary: "Lead Person later" }),
          { status: "confirmed" }
        ]
      }
    } as never);
    const byEmail = await searchOneReadConnection(BIZ, connection(), {
      email: "Lead@Example.com",
      now: NOW
    });
    expect(byEmail.events.map((event) => event.id)).toEqual(["ev-1"]);
    expect(byEmail.events[0].attendees).toEqual(
      expect.arrayContaining([
        { name: "Lead Person", email: "lead@example.com" },
        { name: null, email: "owner@example.com" }
      ])
    );
    expect(byEmail.incomplete).toBe(false);

    const byName = await searchOneReadConnection(BIZ, connection(), { name: "intro", now: NOW });
    expect(byName.events.map((event) => event.id)).toEqual(["ev-1"]);
  });

  it("treats a null Google response, a throw, and a full page as incomplete", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce(null as never);
    const missing = await searchOneReadConnection(BIZ, connection(), {
      email: "lead@example.com",
      now: NOW
    });
    expect(missing).toEqual({ events: [], incomplete: true, unreadable: true });

    vi.mocked(workspaceProxyForBusiness).mockRejectedValueOnce(new Error("down"));
    const thrown = await searchOneReadConnection(BIZ, connection(), {
      email: "lead@example.com",
      now: NOW
    });
    expect(thrown.incomplete).toBe(true);
    expect(thrown.unreadable).toBe(true);

    vi.mocked(workspaceProxyForBusiness).mockRejectedValueOnce("string down");
    const stringThrown = await searchOneReadConnection(BIZ, connection(), {
      email: "lead@example.com",
      now: NOW
    });
    expect(stringThrown.incomplete).toBe(true);
    expect(stringThrown.unreadable).toBe(true);

    const full = Array.from({ length: 100 }, (_, i) => googleEvent({ id: `ev-${i}` }));
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({ data: { items: full } } as never);
    const overflow = await searchOneReadConnection(BIZ, connection(), {
      email: "lead@example.com",
      now: NOW,
      days: 30
    });
    expect(overflow.incomplete).toBe(true);
    expect(overflow.unreadable).toBe(false);
    expect(overflow.events.length).toBeGreaterThan(0);
  });

  it("reads a Microsoft calendar and a CalDAV calendar", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: {
        value: [
          {
            id: "ms-1",
            subject: "Consult",
            isCancelled: false,
            isAllDay: false,
            organizer: { emailAddress: { address: "owner@example.com" } },
            attendees: [{ emailAddress: { name: "Lead Person", address: "lead@example.com" } }],
            start: { dateTime: "2026-10-16T17:00:00", timeZone: "UTC" },
            end: { dateTime: "2026-10-16T17:30:00", timeZone: "UTC" }
          },
          {
            id: "ms-declined",
            subject: "No",
            isCancelled: false,
            organizer: { emailAddress: { address: "owner@example.com" } },
            attendees: [
              {
                status: { response: "declined" },
                emailAddress: { name: "Lead Person", address: "lead@example.com" }
              }
            ],
            start: { dateTime: "2026-10-16T18:00:00", timeZone: "UTC" },
            end: { dateTime: "2026-10-16T18:30:00", timeZone: "UTC" }
          },
          {
            id: "ms-no-guests",
            subject: "Solo",
            organizer: { emailAddress: { address: "owner@example.com" } },
            start: { dateTime: "2026-10-16T19:00:00", timeZone: "UTC" },
            end: { dateTime: "2026-10-16T19:30:00", timeZone: "UTC" }
          }
        ]
      }
    } as never);
    const microsoft = await searchOneReadConnection(
      BIZ,
      connection({ provider: "microsoft", providerConfigKey: "outlook", label: "Outlook" }),
      { email: "lead@example.com", now: NOW }
    );
    expect(microsoft.events.map((event) => event.id)).toEqual(["ms-1"]);
    expect(microsoft.events[0]).toMatchObject({
      id: "ms-1",
      calendar: { provider: "microsoft" }
    });

    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce(null as never);
    const microsoftMissing = await searchOneReadConnection(
      BIZ,
      connection({ provider: "microsoft" }),
      { name: "consult", now: NOW }
    );
    expect(microsoftMissing.incomplete).toBe(true);

    vi.mocked(getActiveCaldavConnection).mockResolvedValue({
      id: "caldav-1",
      calendar_url: "https://cal.example/dav/",
      server_url: "https://cal.example",
      username: "owner",
      password: "secret"
    } as never);
    vi.mocked(fetchCaldavEvents).mockResolvedValue([
      {
        uid: "cd-1",
        summary: "Lead Person",
        description: "",
        start: new Date("2026-10-16T17:00:00Z"),
        end: new Date("2026-10-16T17:30:00Z"),
        allDay: false,
        cancelled: false,
        attendees: [{ name: "Lead Person", email: "lead@example.com" }]
      },
      {
        uid: null,
        summary: "No id",
        description: "",
        start: new Date("2026-10-16T18:00:00Z"),
        end: null,
        allDay: false,
        cancelled: false,
        attendees: []
      },
      {
        uid: "cd-cancel",
        summary: "Cancelled",
        description: "",
        start: new Date("2026-10-16T19:00:00Z"),
        end: new Date("2026-10-16T19:30:00Z"),
        allDay: false,
        cancelled: true,
        attendees: [{ name: null, email: "lead@example.com" }]
      },
      {
        uid: "cd-no-end",
        summary: "Lead Person",
        description: "",
        start: new Date("2026-10-16T20:00:00Z"),
        end: null,
        allDay: false,
        cancelled: false,
        attendees: [{ name: "Lead Person", email: "lead@example.com" }]
      },
      {
        uid: "cd-no-start",
        summary: "Lead Person",
        description: "",
        start: null,
        end: new Date("2026-10-16T21:00:00Z"),
        allDay: false,
        cancelled: false,
        attendees: [{ name: "Lead Person", email: "lead@example.com" }]
      }
    ]);
    const caldav = await searchOneReadConnection(
      BIZ,
      connection({
        provider: "caldav",
        connectionId: "caldav-1",
        providerConfigKey: "caldav-direct",
        ref: "caldav:caldav-1",
        label: "CalDAV"
      }),
      { name: "lead person", now: NOW }
    );
    expect(caldav.events.map((event) => event.id)).toEqual(["cd-1", "cd-no-end"]);

    vi.mocked(getActiveCaldavConnection).mockResolvedValue(null);
    const missingCaldav = await searchOneReadConnection(
      BIZ,
      connection({ provider: "caldav", connectionId: "caldav-1" }),
      { email: "lead@example.com", now: NOW }
    );
    expect(missingCaldav.incomplete).toBe(true);

    vi.mocked(getActiveCaldavConnection).mockRejectedValue(new Error("caldav down"));
    const thrownCaldav = await searchOneReadConnection(
      BIZ,
      connection({ provider: "caldav", connectionId: "caldav-1" }),
      { email: "lead@example.com", now: NOW }
    );
    expect(thrownCaldav.incomplete).toBe(true);

    vi.mocked(getActiveCaldavConnection).mockResolvedValue({
      id: "other-id",
      calendar_url: "https://cal.example/dav/",
      server_url: "https://cal.example",
      username: "owner",
      password: "secret"
    } as never);
    const mismatched = await searchOneReadConnection(
      BIZ,
      connection({ provider: "caldav", connectionId: "caldav-1" }),
      { email: "lead@example.com", now: NOW }
    );
    expect(mismatched.incomplete).toBe(true);

    vi.mocked(getActiveCaldavConnection).mockResolvedValue({
      id: "caldav-1",
      calendar_url: "",
      server_url: "https://cal.example",
      username: "owner",
      password: "secret"
    } as never);
    const noUrl = await searchOneReadConnection(
      BIZ,
      connection({ provider: "caldav", connectionId: "caldav-1" }),
      { email: "lead@example.com", now: NOW }
    );
    expect(noUrl.incomplete).toBe(true);

    vi.mocked(getActiveCaldavConnection).mockRejectedValueOnce("caldav string");
    const stringCaldav = await searchOneReadConnection(
      BIZ,
      connection({ provider: "caldav", connectionId: "caldav-1" }),
      { email: "lead@example.com", now: NOW }
    );
    expect(stringCaldav.incomplete).toBe(true);
  });

  it("keeps in-window events and drops the rest, including free and all-day rows", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: {
        items: [
          googleEvent({
            id: "soon",
            summary: "Other",
            end: undefined,
            attendees: [{ displayName: "Lead Person", email: "lead@example.com" }]
          }),
          googleEvent({
            id: "declined",
            summary: "Declined",
            attendees: [
              { email: "lead@example.com", displayName: "Lead Person", responseStatus: "declined" }
            ]
          }),
          googleEvent({
            id: "tentative",
            summary: "Maybe",
            attendees: [{ email: "lead@example.com", responseStatus: "tentative" }]
          }),
          googleEvent({
            id: "far",
            start: { dateTime: "2026-12-01T17:00:00Z" },
            end: { dateTime: "2026-12-01T17:30:00Z" },
            attendees: [{ email: "other@example.com" }]
          }),
          googleEvent({
            id: "bad-start",
            start: { dateTime: "not-a-date" },
            end: { dateTime: "2026-10-16T17:30:00Z" }
          }),
          googleEvent({ id: "no-start", start: undefined, end: undefined }),
          googleEvent({
            id: "bad-end",
            summary: "Nick chat",
            end: { dateTime: "nope" },
            attendees: [{ displayName: "Nick", email: "not-an-email" }]
          }),
          googleEvent({
            id: "all-day",
            summary: "Away",
            start: { date: "2026-10-16" },
            end: { date: "2026-10-17" },
            attendees: [{ email: "lead@example.com" }],
            transparency: "transparent"
          }),
          googleEvent({
            id: "organizer-only",
            summary: "Quiet",
            attendees: undefined,
            organizer: { email: "lead@example.com" }
          }),
          googleEvent({
            id: "no-organizer",
            summary: "No organizer",
            organizer: undefined,
            attendees: [{ email: "lead@example.com" }]
          }),
          googleEvent({
            id: "same-person",
            summary: "Same person",
            organizer: { email: "lead@example.com" },
            attendees: [{ email: "lead@example.com", displayName: "Lead Person" }]
          }),
          googleEvent({
            id: "angled-blank",
            summary: "Blank name",
            attendees: [{ displayName: " ", email: "lead@example.com" }]
          }),
          googleEvent({
            id: "bare-name",
            summary: "Other",
            attendees: [{ email: "Lead Person" }]
          }),
          googleEvent({
            id: "spaces",
            summary: "Spaces",
            attendees: [{ email: "   " }]
          })
        ]
      }
    } as never);
    const byEmail = await searchOneReadConnection(BIZ, connection(), {
      email: "lead@example.com",
      now: NOW,
      days: 99
    });
    expect(byEmail.events.map((event) => event.id).sort()).toEqual(
      ["all-day", "angled-blank", "no-organizer", "organizer-only", "same-person", "soon", "tentative"].sort()
    );
    expect(byEmail.events.find((event) => event.id === "all-day")?.allDay).toBe(true);
    expect(byEmail.events.find((event) => event.id === "angled-blank")?.attendees).toEqual(
      expect.arrayContaining([{ name: null, email: "lead@example.com" }])
    );

    const byBare = await searchOneReadConnection(BIZ, connection(), { name: "lead person", now: NOW });
    expect(byBare.events.find((event) => event.id === "bare-name")?.attendees).toEqual(
      expect.arrayContaining([{ name: "Lead Person", email: null }])
    );
    const spaces = await searchOneReadConnection(BIZ, connection(), { name: "spaces", now: NOW });
    expect(spaces.events[0]?.attendees).toEqual(
      expect.arrayContaining([{ name: null, email: null }])
    );

    const byName = await searchOneReadConnection(BIZ, connection(), { name: "nick", now: NOW });
    expect(byName.events.map((event) => event.id)).toEqual(["bad-end"]);
    expect(byName.events[0].attendees).toEqual(
      expect.arrayContaining([{ name: "Nick", email: null }])
    );

    const missed = await searchOneReadConnection(BIZ, connection(), { name: "zzzz", now: NOW });
    expect(missed.events).toEqual([]);
    expect(missed.incomplete).toBe(false);

    const notEmail = await searchOneReadConnection(BIZ, connection(), {
      email: "not-an-email",
      now: NOW
    });
    expect(notEmail).toEqual({ events: [], incomplete: false, unreadable: false });

    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({ data: null } as never);
    const emptyPage = await searchOneReadConnection(
      BIZ,
      connection({ provider: "microsoft" }),
      { email: "lead@example.com", now: NOW }
    );
    expect(emptyPage).toEqual({ events: [], incomplete: false, unreadable: false });

    vi.mocked(workspaceProxyForBusiness).mockRejectedValueOnce(new Error("graph down"));
    const graphDown = await searchOneReadConnection(
      BIZ,
      connection({ provider: "microsoft" }),
      { email: "lead@example.com", now: NOW }
    );
    expect(graphDown.incomplete).toBe(true);

    vi.mocked(workspaceProxyForBusiness).mockRejectedValueOnce("graph string");
    const graphString = await searchOneReadConnection(
      BIZ,
      connection({ provider: "microsoft" }),
      { name: "consult", now: NOW }
    );
    expect(graphString.incomplete).toBe(true);
  });

  it("reads an empty Google page, and an event whose attendee list was omitted", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({ data: null } as never);
    const googleNull = await searchOneReadConnection(BIZ, connection(), {
      email: "lead@example.com",
      now: NOW
    });
    expect(googleNull).toEqual({ events: [], incomplete: false, unreadable: false });

    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({ data: {} } as never);
    const googleEmpty = await searchOneReadConnection(BIZ, connection(), {
      email: "lead@example.com"
    });
    expect(googleEmpty).toEqual({ events: [], incomplete: false, unreadable: false });

    const real = calendarPoll.normalizeGoogleEvent;
    const spy = vi.spyOn(calendarPoll, "normalizeGoogleEvent").mockImplementation((raw, calendar) => {
      const event = real(raw, calendar);
      if (!event) return event;
      return { ...event, attendees: undefined };
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({
      data: {
        items: [
          googleEvent({
            id: "omitted-list",
            summary: "Intro call",
            organizer: { email: "lead@example.com" }
          })
        ]
      }
    } as never);
    const omitted = await searchOneReadConnection(BIZ, connection(), {
      name: "intro",
      now: NOW
    });
    spy.mockRestore();
    expect(omitted.events.map((event) => event.id)).toEqual(["omitted-list"]);
    expect(omitted.events[0]?.attendees).toEqual([{ name: null, email: "lead@example.com" }]);
  });
});

describe("searchWorkspaceCalendars", () => {
  it("merges included calendars, drops duplicates, and caps the result", async () => {
    const many = Array.from({ length: 27 }, (_, i) =>
      connection({
        ref: `workspace:${i.toString(16).padStart(8, "0")}-2222-4222-8222-222222222222`,
        connectionId: `c-${i}`
      })
    );
    vi.mocked(listEventReadConnections).mockResolvedValue({
      booking: null,
      connections: [many[0], many[0]],
      policy: { readExclusions: [], writeExtras: [], legacyIncludes: [] }
    });
    vi.mocked(workspaceProxyForBusiness).mockImplementation(async (_biz, link) => {
      const id = (link as { connectionId: string }).connectionId;
      return {
        data: {
          items: [googleEvent({ id: id === "c-0" ? "same" : id })]
        }
      } as never;
    });
    const found = await searchWorkspaceCalendars(BIZ, { email: "lead@example.com", now: NOW });
    expect(found.events).toHaveLength(1);

    vi.mocked(listEventReadConnections).mockResolvedValue({
      booking: null,
      connections: many,
      policy: { readExclusions: [], writeExtras: [], legacyIncludes: [] }
    });
    const capped = await searchWorkspaceCalendars(BIZ, { name: "intro", now: NOW });
    expect(capped.events).toHaveLength(25);
    expect(capped.incomplete).toBe(true);
    expect(capped.unreadable).toBe(false);
  });

  it("sorts soonest first and keeps going when one calendar fails", async () => {
    const early = connection({ ref: "workspace:early", connectionId: "early" });
    const late = connection({ ref: "workspace:late", connectionId: "late" });
    const dead = connection({ ref: "workspace:dead", connectionId: "dead" });
    vi.mocked(listEventReadConnections).mockResolvedValue({
      booking: null,
      connections: [late, dead, early],
      policy: { readExclusions: [], writeExtras: [], legacyIncludes: [] }
    });
    vi.mocked(workspaceProxyForBusiness).mockImplementation(async (_biz, link) => {
      const id = (link as { connectionId: string }).connectionId;
      if (id === "dead") throw new Error("down");
      const start = id === "early" ? "2026-10-14T17:00:00Z" : "2026-10-20T17:00:00Z";
      return { data: { items: [googleEvent({ id, start: { dateTime: start } })] } } as never;
    });
    const found = await searchWorkspaceCalendars(BIZ, { email: "lead@example.com", now: NOW });
    expect(found.incomplete).toBe(true);
    expect(found.unreadable).toBe(true);
    expect(found.events.map((event) => event.id)).toEqual(["early", "late"]);
  });

  it("returns an empty list when nothing is connected", async () => {
    vi.mocked(listEventReadConnections).mockResolvedValue({
      booking: null,
      connections: [],
      policy: { readExclusions: [], writeExtras: [], legacyIncludes: [] }
    });
    const found = await searchWorkspaceCalendars(BIZ, { email: "lead@example.com", now: NOW });
    expect(found).toEqual({ events: [], incomplete: false, unreadable: false });
  });

  it("returns nothing without a query", async () => {
    const found = await searchWorkspaceCalendars(BIZ, { now: NOW });
    expect(found).toEqual({ events: [], incomplete: false, unreadable: false });
    expect(listEventReadConnections).not.toHaveBeenCalled();
  });

  it("keeps the same event on two calendars because the label is part of the key", async () => {
    vi.mocked(workspaceProxyStatusForBusiness).mockResolvedValue({
      status: 200,
      data: {
        items: [
          { id: "team", summary: "Team", accessRole: "owner" },
          { id: "personal", summary: "Personal", accessRole: "writer" }
        ]
      }
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: { items: [googleEvent({ id: "shared-event" })] }
    } as never);
    vi.mocked(listEventReadConnections).mockResolvedValue({
      booking: null,
      connections: [connection()],
      policy: { readExclusions: [], writeExtras: [], legacyIncludes: [] }
    });
    const found = await searchWorkspaceCalendars(BIZ, { email: "lead@example.com", now: NOW });
    expect(found.events).toHaveLength(2);
    expect(found.events.map((event) => event.calendar.label).sort()).toEqual([
      "Google: owner@example.com (Personal)",
      "Google: owner@example.com (Team)"
    ]);
  });
});

describe("calendar list", () => {
  function eventEndpoints(): string[] {
    return vi
      .mocked(workspaceProxyForBusiness)
      .mock.calls.map((call) => (call[2] as { endpoint: string }).endpoint);
  }

  it("matches a name as whole words, not as a substring of a longer word", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: {
        items: [
          googleEvent({ id: "annual", summary: "Annual review", attendees: [] }),
          googleEvent({ id: "dance", summary: "Dance class", attendees: [] }),
          googleEvent({ id: "samsung", summary: "Samsung demo", attendees: [] }),
          googleEvent({
            id: "ann",
            summary: "Ann Smith consult",
            attendees: [
              { displayName: "Ann Smith", email: "ann@example.com" },
              { displayName: "Owner", email: "owner@example.com" }
            ]
          }),
          googleEvent({ id: "split", summary: "Jane met Doe", attendees: [] }),
          googleEvent({ id: "later", summary: "Owner Jane Doe", attendees: [] }),
          googleEvent({
            id: "hyphen",
            summary: "Visit",
            attendees: [{ displayName: "Mary-Ann Lee", email: "mary@example.com" }]
          }),
          googleEvent({ id: "obrien", summary: "O'Brien consult", attendees: [] }),
          googleEvent({ id: "cjk", summary: "李伟 consult", attendees: [] }),
          googleEvent({
            id: "jose",
            summary: "Jose Garcia consult",
            attendees: [{ displayName: "Иван Петров", email: "ivan@example.com" }]
          }),
          googleEvent({ id: "zoe", summary: "Zoë meeting", attendees: [] }),
          googleEvent({ id: "ann-poss", summary: "Ann's consult", attendees: [] }),
          googleEvent({ id: "ann-curly", summary: "Ann\u2019s follow-up", attendees: [] }),
          googleEvent({ id: "jane-poss", summary: "Jane Doe's visit", attendees: [] }),
          googleEvent({ id: "james", summary: "James' review", attendees: [] }),
          googleEvent({ id: "osullivan", summary: "O'Sullivan consult", attendees: [] })
        ]
      }
    } as never);

    const ann = await searchOneReadConnection(BIZ, connection(), { name: "Ann", now: NOW });
    expect(ann.events.map((event) => event.id)).toEqual(["ann", "hyphen", "ann-poss", "ann-curly"]);
    const dan = await searchOneReadConnection(BIZ, connection(), { name: "Dan", now: NOW });
    expect(dan.events).toEqual([]);
    const sam = await searchOneReadConnection(BIZ, connection(), { name: "Sam", now: NOW });
    expect(sam.events).toEqual([]);
    const jane = await searchOneReadConnection(BIZ, connection(), { name: "Jane Doe", now: NOW });
    expect(jane.events.map((event) => event.id)).toEqual(["later", "jane-poss"]);
    const mary = await searchOneReadConnection(BIZ, connection(), { name: "Mary Ann", now: NOW });
    expect(mary.events.map((event) => event.id)).toEqual(["hyphen"]);
    const obrien = await searchOneReadConnection(BIZ, connection(), { name: "O'Brien", now: NOW });
    expect(obrien.events.map((event) => event.id)).toEqual(["obrien"]);
    const tooMany = await searchOneReadConnection(BIZ, connection(), {
      name: "Ann Smith Extra Person",
      now: NOW
    });
    expect(tooMany.events).toEqual([]);
    const cjk = await searchOneReadConnection(BIZ, connection(), { name: "李伟", now: NOW });
    expect(cjk.events.map((event) => event.id)).toEqual(["cjk"]);
    const jose = await searchOneReadConnection(BIZ, connection(), { name: "José", now: NOW });
    expect(jose.events.map((event) => event.id)).toEqual(["jose"]);
    const ivan = await searchOneReadConnection(BIZ, connection(), { name: "Иван", now: NOW });
    expect(ivan.events.map((event) => event.id)).toEqual(["jose"]);
    const zoe = await searchOneReadConnection(BIZ, connection(), { name: "Zoe", now: NOW });
    expect(zoe.events.map((event) => event.id)).toEqual(["zoe"]);
    const james = await searchOneReadConnection(BIZ, connection(), { name: "James", now: NOW });
    expect(james.events.map((event) => event.id)).toEqual(["james"]);
    const osullivan = await searchOneReadConnection(BIZ, connection(), {
      name: "O'Sullivan",
      now: NOW
    });
    expect(osullivan.events.map((event) => event.id)).toEqual(["osullivan"]);
  });

  it("reads every Google calendar, skips free-busy and deleted rows, and labels a nameless calendar by id", async () => {
    vi.mocked(workspaceProxyStatusForBusiness).mockResolvedValue({
      status: 200,
      data: {
        items: [
          null,
          "nope",
          { id: 4 },
          { id: "" },
          { id: "gone", deleted: true, summary: "Gone" },
          { id: "busy", accessRole: "freeBusyReader", summary: "Busy" },
          { id: "team", summary: "  Team  ", accessRole: "owner" },
          { id: "bare-id", summary: "   ", accessRole: "reader" },
          { id: "nosum", accessRole: "owner" }
        ],
        nextPageToken: ""
      }
    });
    vi.mocked(workspaceProxyForBusiness).mockImplementation(async (_biz, _link, config) => {
      const id = decodeURIComponent(config.endpoint.split("/calendars/")[1]?.split("/events")[0] ?? "");
      return {
        data: {
          items: [
            googleEvent({
              id,
              summary: id === "team" ? "Jane Doe consult" : "Other",
              description: id === "team" ? "Call (480) 555-0100 tomorrow" : undefined,
              location: id === "bare-id" ? "Ping +61 415 972 868" : undefined,
              attendees:
                id === "team"
                  ? [{ displayName: "Nick  Rivera", email: "nick@example.com" }]
                  : []
            })
          ]
        }
      } as never;
    });
    const byName = await searchOneReadConnection(BIZ, connection(), {
      name: "  jane   doe ",
      now: NOW
    });
    expect(byName.events.map((event) => event.id)).toEqual(["team"]);
    expect(byName.events[0]?.calendar.label).toBe("Google: owner@example.com (Team)");
    expect(byName.incomplete).toBe(false);

    const byAttendee = await searchOneReadConnection(BIZ, connection(), {
      name: "nick rivera",
      now: NOW
    });
    expect(byAttendee.events.map((event) => event.id)).toEqual(["team"]);

    const byPhone = await searchOneReadConnection(BIZ, connection(), {
      phone: ["+1 (480) 555-0100", "+14805550100", "nope", 12 as never],
      now: NOW
    });
    expect(byPhone.events.map((event) => event.id)).toEqual(["team"]);

    const byIntl = await searchOneReadConnection(BIZ, connection(), {
      phone: "+61 415 972 868",
      now: NOW
    });
    expect(byIntl.events.map((event) => event.id)).toEqual(["bare-id"]);
    expect(byIntl.events[0]?.calendar.label).toBe("Google: owner@example.com (bare-id)");

    const missed = await searchOneReadConnection(BIZ, connection(), {
      email: "nope@example.com",
      name: "zzzz",
      phone: "+14805550999",
      now: NOW
    });
    expect(missed.events).toEqual([]);
  });

  it("falls back to the primary calendar when the list is empty or the scope is missing", async () => {
    vi.mocked(workspaceProxyStatusForBusiness).mockResolvedValueOnce({
      status: 403,
      data: { error: "insufficient" }
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: { items: [googleEvent()] }
    } as never);
    const scoped = await searchOneReadConnection(BIZ, connection(), {
      email: "lead@example.com",
      now: NOW
    });
    expect(scoped.incomplete).toBe(false);
    expect(scoped.events[0]?.calendar.label).toBe("Google: owner@example.com");
    expect(eventEndpoints()[0]).toContain("/calendars/primary/events");
    expect(logger.warn).toHaveBeenCalledWith(
      "calendar event search: calendar list needs a broader scope, searching the primary calendar only",
      expect.objectContaining({ status: 403, provider: "google" })
    );

    vi.mocked(workspaceProxyStatusForBusiness).mockResolvedValueOnce(null);
    const missing = await searchOneReadConnection(BIZ, connection(), {
      email: "lead@example.com",
      now: NOW
    });
    expect(missing.incomplete).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      "calendar event search: calendar list unavailable, searching the primary calendar only",
      expect.objectContaining({ provider: "google" })
    );

    vi.mocked(workspaceProxyStatusForBusiness).mockResolvedValueOnce({ status: 500, data: {} });
    const failed = await searchOneReadConnection(BIZ, connection(), {
      email: "lead@example.com",
      now: NOW
    });
    expect(failed.incomplete).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      "calendar event search: calendar list failed, searching the primary calendar only",
      expect.objectContaining({ status: 500 })
    );

    vi.mocked(workspaceProxyStatusForBusiness).mockResolvedValueOnce({
      status: 200,
      data: { items: [{ id: "busy", accessRole: "freeBusyReader" }] }
    });
    const filtered = await searchOneReadConnection(BIZ, connection(), {
      email: "lead@example.com",
      now: NOW
    });
    expect(filtered.incomplete).toBe(false);
    expect(eventEndpoints().at(-1)).toContain("/calendars/primary/events");

    vi.mocked(workspaceProxyStatusForBusiness).mockResolvedValueOnce({ status: 200, data: null });
    const nullBody = await searchOneReadConnection(BIZ, connection(), {
      email: "lead@example.com",
      now: NOW
    });
    expect(nullBody.incomplete).toBe(false);
  });

  it("logs a thrown calendar list and still searches primary", async () => {
    vi.mocked(workspaceProxyStatusForBusiness).mockRejectedValueOnce(new Error("list down"));
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { items: [] } } as never);
    const thrown = await searchOneReadConnection(BIZ, connection(), {
      email: "lead@example.com",
      now: NOW
    });
    expect(thrown.incomplete).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      "calendar event search: calendar list failed, searching the primary calendar only",
      expect.objectContaining({ error: "list down" })
    );

    vi.mocked(workspaceProxyStatusForBusiness).mockRejectedValueOnce("list string");
    const stringThrown = await searchOneReadConnection(BIZ, connection(), {
      email: "lead@example.com",
      now: NOW
    });
    expect(stringThrown.incomplete).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      "calendar event search: calendar list failed, searching the primary calendar only",
      expect.objectContaining({ error: "list string" })
    );
  });

  it("stops after five Google calendar-list pages and marks the search incomplete", async () => {
    vi.mocked(workspaceProxyStatusForBusiness).mockImplementation(async (_biz, _link, config) => {
      const token = new URL(`https://calendar.google.com${config.endpoint}`).searchParams.get(
        "pageToken"
      );
      const n = token ? Number(token) : 1;
      return {
        status: 200,
        data: {
          items: [{ id: `cal-${n}`, summary: `Cal ${n}`, accessRole: "owner" }],
          nextPageToken: String(n + 1)
        }
      };
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: { items: [googleEvent()] }
    } as never);
    const found = await searchOneReadConnection(BIZ, connection(), {
      email: "lead@example.com",
      now: NOW
    });
    expect(workspaceProxyStatusForBusiness).toHaveBeenCalledTimes(5);
    expect(workspaceProxyForBusiness).toHaveBeenCalledTimes(5);
    expect(found.incomplete).toBe(true);
    expect(found.events).toHaveLength(5);
  });

  it("reads each Outlook calendar, follows nextLink, and falls back when listing is forbidden", async () => {
    let listCalls = 0;
    vi.mocked(workspaceProxyStatusForBusiness).mockImplementation(async () => {
      listCalls += 1;
      if (listCalls === 1) {
        return {
          status: 200,
          data: {
            value: [
              { id: "team-cal", name: "Team" },
              { id: "" },
              null,
              "nope"
            ],
            "@odata.nextLink":
              "https://graph.microsoft.com/v1.0/me/calendars?$top=100&$skiptoken=abc"
          }
        };
      }
      return {
        status: 200,
        data: { value: [{ id: "second", name: "Second" }], "@odata.nextLink": "" }
      };
    });
    vi.mocked(workspaceProxyForBusiness).mockImplementation(async (_biz, _link, config) => {
      const endpoint = config.endpoint;
      if (endpoint.includes("/calendars/team-cal/")) throw new Error("team down");
      return {
        data: {
          value: [
            {
              id: "ms-phone",
              subject: "Consult",
              bodyPreview: "",
              location: { displayName: "Call (480) 555-0100" },
              isCancelled: false,
              organizer: { emailAddress: { address: "owner@example.com" } },
              attendees: [{ emailAddress: { name: "Lead Person", address: "lead@example.com" } }],
              start: { dateTime: "2026-10-16T17:00:00", timeZone: "UTC" },
              end: { dateTime: "2026-10-16T17:30:00", timeZone: "UTC" }
            }
          ]
        }
      } as never;
    });
    const outlook = connection({ provider: "microsoft", providerConfigKey: "outlook", label: "Outlook" });
    const found = await searchOneReadConnection(BIZ, outlook, {
      phone: "+14805550100",
      now: NOW
    });
    expect(found.incomplete).toBe(true);
    expect(found.events.map((event) => event.id)).toEqual(["ms-phone"]);
    expect(found.events[0]?.calendar.label).toBe("Outlook (Second)");
    const endpoints = eventEndpoints();
    expect(endpoints.some((endpoint) => endpoint.includes("/me/calendars/team-cal/calendarView"))).toBe(
      true
    );
    expect(endpoints.some((endpoint) => endpoint.includes("/me/calendars/second/calendarView"))).toBe(
      true
    );
    expect(workspaceProxyForBusiness).toHaveBeenCalledWith(
      BIZ,
      expect.anything(),
      expect.objectContaining({ headers: { Prefer: 'outlook.timezone="UTC"' } })
    );

    vi.mocked(workspaceProxyStatusForBusiness).mockResolvedValueOnce({ status: 403, data: {} });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({
      data: { value: [] }
    } as never);
    const forbidden = await searchOneReadConnection(BIZ, outlook, {
      email: "lead@example.com",
      now: NOW
    });
    expect(forbidden.incomplete).toBe(false);
    expect(eventEndpoints().at(-1)).toContain("/v1.0/me/calendarView?");
    expect(eventEndpoints().at(-1)).not.toContain("/me/calendars/");

    vi.mocked(workspaceProxyStatusForBusiness).mockResolvedValueOnce({
      status: 200,
      data: {
        value: [{ id: "only", name: "Only" }],
        "@odata.nextLink": "not a url"
      }
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({ data: { value: [] } } as never);
    const badLink = await searchOneReadConnection(BIZ, outlook, {
      name: "consult",
      now: NOW
    });
    expect(badLink.incomplete).toBe(true);

    vi.mocked(workspaceProxyStatusForBusiness).mockResolvedValueOnce({
      status: 200,
      data: null
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({ data: { value: [] } } as never);
    const nullBody = await searchOneReadConnection(BIZ, outlook, {
      email: "lead@example.com",
      now: NOW
    });
    expect(nullBody.incomplete).toBe(false);

    vi.mocked(workspaceProxyStatusForBusiness).mockResolvedValueOnce({
      status: 200,
      data: "nope"
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({ data: { value: [] } } as never);
    const badBody = await searchOneReadConnection(BIZ, outlook, {
      email: "lead@example.com",
      now: NOW
    });
    expect(badBody.incomplete).toBe(false);

    vi.mocked(workspaceProxyStatusForBusiness).mockResolvedValueOnce({
      status: 200,
      data: { value: "nope" }
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({ data: { value: [] } } as never);
    const badValue = await searchOneReadConnection(BIZ, outlook, {
      email: "lead@example.com",
      now: NOW
    });
    expect(badValue.incomplete).toBe(false);
    expect(eventEndpoints().at(-1)).toContain("/v1.0/me/calendarView?");
  });

  it("matches a CalDAV phone in the description or location and ignores an unreadable phone", async () => {
    const unread = await searchOneReadConnection(BIZ, connection(), { phone: "nope", now: NOW });
    expect(unread).toEqual({ events: [], incomplete: false, unreadable: false });
    expect(workspaceProxyForBusiness).not.toHaveBeenCalled();
    expect(workspaceProxyStatusForBusiness).not.toHaveBeenCalled();

    vi.mocked(getActiveCaldavConnection).mockResolvedValue({
      id: "caldav-1",
      calendar_url: "https://cal.example/dav/",
      server_url: "https://cal.example",
      username: "owner",
      password: "secret"
    } as never);
    vi.mocked(fetchCaldavEvents).mockResolvedValue([
      {
        uid: "cd-phone",
        summary: "Session",
        description: "reach (480) 555-0199",
        location: "",
        start: new Date("2026-10-16T17:00:00Z"),
        end: new Date("2026-10-16T17:30:00Z"),
        allDay: false,
        cancelled: false,
        attendees: []
      },
      {
        uid: "cd-where",
        summary: "Other",
        description: "",
        location: "Call +61 415 972 868",
        start: new Date("2026-10-16T18:00:00Z"),
        end: new Date("2026-10-16T18:30:00Z"),
        allDay: false,
        cancelled: false,
        attendees: [{ name: "Owner", email: "owner@example.com" }]
      }
    ]);
    const caldav = connection({
      provider: "caldav",
      connectionId: "caldav-1",
      providerConfigKey: "caldav-direct",
      ref: "caldav:caldav-1",
      label: "CalDAV"
    });
    const byDesc = await searchOneReadConnection(BIZ, caldav, { phone: "+14805550199", now: NOW });
    expect(byDesc.events.map((event) => event.id)).toEqual(["cd-phone"]);
    const byLoc = await searchOneReadConnection(BIZ, caldav, { phone: "+61415972868", now: NOW });
    expect(byLoc.events.map((event) => event.id)).toEqual(["cd-where"]);
  });
});

describe("calendar search concurrency and timeout", () => {
  function calendars(ids: string[]) {
    vi.mocked(workspaceProxyStatusForBusiness).mockResolvedValue({
      status: 200,
      data: {
        items: ids.map((id) => ({ id, summary: id, accessRole: "owner" }))
      }
    });
  }

  it("keeps at most the default number of event reads in flight", async () => {
    const ids = ["a", "b", "c", "d", "e"];
    calendars(ids);
    let inFlight = 0;
    let maxInFlight = 0;
    vi.mocked(workspaceProxyForBusiness).mockImplementation(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 40));
      inFlight -= 1;
      return { status: 200, data: { items: [] } };
    });
    const stats = { providerCalls: 0 };
    await searchOneReadConnection(
      BIZ,
      connection(),
      { email: "lead@example.com", now: NOW },
      { stats }
    );
    expect(maxInFlight).toBe(CALENDAR_SEARCH_CONCURRENCY);
    expect(stats.providerCalls).toBe(1 + ids.length);
    expect(workspaceProxyForBusiness).toHaveBeenCalledWith(
      BIZ,
      expect.anything(),
      expect.objectContaining({ timeoutMs: CALENDAR_PROVIDER_CALL_TIMEOUT_MS })
    );
    expect(workspaceProxyStatusForBusiness).toHaveBeenCalledWith(
      BIZ,
      expect.anything(),
      expect.objectContaining({ timeoutMs: CALENDAR_PROVIDER_CALL_TIMEOUT_MS })
    );
  });

  it("honors a lower concurrency cap across calendars on one account", async () => {
    calendars(["a", "b", "c"]);
    let inFlight = 0;
    let maxInFlight = 0;
    vi.mocked(workspaceProxyForBusiness).mockImplementation(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 40));
      inFlight -= 1;
      return { status: 200, data: { items: [] } };
    });
    await searchOneReadConnection(
      BIZ,
      connection(),
      { email: "lead@example.com", now: NOW },
      { callConcurrency: 2, providerCallTimeoutMs: 80 }
    );
    expect(maxInFlight).toBe(2);
    expect(workspaceProxyForBusiness).toHaveBeenCalledWith(
      BIZ,
      expect.anything(),
      expect.objectContaining({ timeoutMs: 80 })
    );
  });

  it("reads two accounts at the same time", async () => {
    vi.mocked(listEventReadConnections).mockResolvedValue({
      booking: null,
      connections: [
        connection({ connectionId: "c-1", ref: "workspace:c-1" }),
        connection({ connectionId: "c-2", ref: "workspace:c-2" })
      ],
      policy: { readExclusions: [], writeExtras: [], legacyIncludes: [] }
    });
    let inFlight = 0;
    let maxInFlight = 0;
    vi.mocked(workspaceProxyForBusiness).mockImplementation(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 40));
      inFlight -= 1;
      return { status: 200, data: { items: [] } };
    });
    await searchWorkspaceCalendars(
      BIZ,
      { email: "lead@example.com", now: NOW },
      { callConcurrency: 2 }
    );
    expect(maxInFlight).toBe(2);
  });

  it("counts a thrown provider call and marks that calendar unread", async () => {
    const stats = { providerCalls: 0 };
    vi.mocked(workspaceProxyForBusiness).mockRejectedValue(
      Object.assign(new Error("Provider request timed out"), { name: "TimeoutError" })
    );
    const found = await searchOneReadConnection(
      BIZ,
      connection(),
      { email: "lead@example.com", now: NOW },
      { stats, providerCallTimeoutMs: 25 }
    );
    expect(found.unreadable).toBe(true);
    expect(found.events).toEqual([]);
    expect(stats.providerCalls).toBe(2);
  });

  it("releases the slot when the whole provider attempt, not only the socket, hangs", async () => {
    let release: (value: { status: number; data: unknown }) => void = () => undefined;
    const hung = new Promise<{ status: number; data: unknown }>((resolve) => {
      release = resolve;
    });
    vi.mocked(workspaceProxyForBusiness).mockImplementation(() => hung);
    const started = Date.now();
    const found = await searchOneReadConnection(
      BIZ,
      connection(),
      { email: "lead@example.com", now: NOW },
      { providerCallTimeoutMs: 40 }
    );
    expect(Date.now() - started).toBeLessThan(1000);
    expect(found.unreadable).toBe(true);
    release({ status: 200, data: { items: [] } });
    await hung;
  });
});
