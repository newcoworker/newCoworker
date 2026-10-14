/**
 * Event details across the calendars a business reads.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/workspace/proxy", () => ({ workspaceProxyForBusiness: vi.fn() }));
vi.mock("@/lib/db/caldav-connections", () => ({ getActiveCaldavConnection: vi.fn() }));
vi.mock("@/lib/caldav/client", () => ({ fetchCaldavEvents: vi.fn() }));
vi.mock("@/lib/calendar-tools/busy-source-store", () => ({
  listEventReadConnections: vi.fn()
}));

import * as calendarPoll from "@/lib/ai-flows/calendar-poll";
import { workspaceProxyForBusiness } from "@/lib/workspace/proxy";
import { getActiveCaldavConnection } from "@/lib/db/caldav-connections";
import { fetchCaldavEvents } from "@/lib/caldav/client";
import { listEventReadConnections } from "@/lib/calendar-tools/busy-source-store";
import {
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
});

describe("searchOneReadConnection", () => {
  it("returns nothing when neither email nor name is given", async () => {
    const found = await searchOneReadConnection(BIZ, connection(), { now: NOW });
    expect(found).toEqual({ events: [], incomplete: false });
    expect(workspaceProxyForBusiness).not.toHaveBeenCalled();
  });

  it("marks a needs-reauth calendar incomplete without calling it", async () => {
    const found = await searchOneReadConnection(BIZ, connection({ needsReauth: true }), {
      email: "lead@example.com",
      now: NOW
    });
    expect(found).toEqual({ events: [], incomplete: true });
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
    expect(missing).toEqual({ events: [], incomplete: true });

    vi.mocked(workspaceProxyForBusiness).mockRejectedValueOnce(new Error("down"));
    const thrown = await searchOneReadConnection(BIZ, connection(), {
      email: "lead@example.com",
      now: NOW
    });
    expect(thrown.incomplete).toBe(true);

    vi.mocked(workspaceProxyForBusiness).mockRejectedValueOnce("string down");
    const stringThrown = await searchOneReadConnection(BIZ, connection(), {
      email: "lead@example.com",
      now: NOW
    });
    expect(stringThrown.incomplete).toBe(true);

    const full = Array.from({ length: 100 }, (_, i) => googleEvent({ id: `ev-${i}` }));
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({ data: { items: full } } as never);
    const overflow = await searchOneReadConnection(BIZ, connection(), {
      email: "lead@example.com",
      now: NOW,
      days: 30
    });
    expect(overflow.incomplete).toBe(true);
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
    expect(notEmail).toEqual({ events: [], incomplete: false });

    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({ data: null } as never);
    const emptyPage = await searchOneReadConnection(
      BIZ,
      connection({ provider: "microsoft" }),
      { email: "lead@example.com", now: NOW }
    );
    expect(emptyPage).toEqual({ events: [], incomplete: false });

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
    expect(googleNull).toEqual({ events: [], incomplete: false });

    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({ data: {} } as never);
    const googleEmpty = await searchOneReadConnection(BIZ, connection(), {
      email: "lead@example.com"
    });
    expect(googleEmpty).toEqual({ events: [], incomplete: false });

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
    expect(found.events.map((event) => event.id)).toEqual(["early", "late"]);
  });

  it("returns an empty list when nothing is connected", async () => {
    vi.mocked(listEventReadConnections).mockResolvedValue({
      booking: null,
      connections: [],
      policy: { readExclusions: [], writeExtras: [], legacyIncludes: [] }
    });
    const found = await searchWorkspaceCalendars(BIZ, { email: "lead@example.com", now: NOW });
    expect(found).toEqual({ events: [], incomplete: false });
  });

  it("returns nothing without a query", async () => {
    const found = await searchWorkspaceCalendars(BIZ, { now: NOW });
    expect(found).toEqual({ events: [], incomplete: false });
    expect(listEventReadConnections).not.toHaveBeenCalled();
  });
});
