/**
 * The coworker event-search tool: workspace calendars plus scheduling books.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/calendar-tools/event-search", () => ({
  searchWorkspaceCalendars: vi.fn(async () => ({ events: [], incomplete: false, unreadable: false }))
}));
vi.mock("@/lib/calendar-tools/busy-source-store", () => ({
  ensureCalendarAccess: vi.fn(async () => ({
    readExclusions: [],
    writeExtras: [],
    legacyIncludes: []
  }))
}));
vi.mock("@/lib/voice-tools/connections", () => ({
  resolveCalendarConnection: vi.fn(async () => null),
  listCalendlyCalendarConnections: vi.fn(async () => [])
}));
vi.mock("@/lib/calendar-tools/cal", () => ({ listCalUpcomingForAttendee: vi.fn() }));
vi.mock("@/lib/calendar-tools/acuity", () => ({ listAcuityUpcomingForAttendee: vi.fn() }));
vi.mock("@/lib/calendar-tools/attendee-bookings", () => ({
  lookupProviderBookingsForAttendee: vi.fn()
}));
vi.mock("@/lib/booking-page/search-horizon", () => ({
  readBookingSearchHorizonDays: vi.fn(async () => 14)
}));
vi.mock("@/lib/calendar-tools/scheduling-access", () => ({
  listSchedulingCalendarChoices: vi.fn(async () => [])
}));

import { searchWorkspaceCalendars } from "@/lib/calendar-tools/event-search";
import { ensureCalendarAccess } from "@/lib/calendar-tools/busy-source-store";
import {
  listCalendlyCalendarConnections,
  resolveCalendarConnection
} from "@/lib/voice-tools/connections";
import { listCalUpcomingForAttendee } from "@/lib/calendar-tools/cal";
import { listAcuityUpcomingForAttendee } from "@/lib/calendar-tools/acuity";
import { lookupProviderBookingsForAttendee } from "@/lib/calendar-tools/attendee-bookings";
import { readBookingSearchHorizonDays } from "@/lib/booking-page/search-horizon";
import { listSchedulingCalendarChoices } from "@/lib/calendar-tools/scheduling-access";
import { searchCalendarEventsTool } from "@/lib/calendar-tools/event-search-all";

async function search(query: { email?: string; name?: string; phone?: string; days?: number }) {
  const result = await searchCalendarEventsTool(BIZ, query);
  expect(result.ok).toBe(true);
  return result.data as {
    events: Array<{
      title: string;
      attendees?: Array<{ name: string | null; email: string | null }>;
      calendar: { ref: string };
    }>;
    incomplete: boolean;
    days: number;
  };
}

const BIZ = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(resolveCalendarConnection).mockResolvedValue(null);
  vi.mocked(listCalendlyCalendarConnections).mockResolvedValue([]);
  vi.mocked(ensureCalendarAccess).mockResolvedValue({
    readExclusions: [],
    writeExtras: [],
    legacyIncludes: []
  });
  vi.mocked(searchWorkspaceCalendars).mockResolvedValue({ events: [], incomplete: false, unreadable: false });
  vi.mocked(readBookingSearchHorizonDays).mockResolvedValue(14);
  vi.mocked(listSchedulingCalendarChoices).mockResolvedValue([]);
});

describe("searchCalendarEventsTool", () => {
  it("requires an email, a phone, or a name", async () => {
    const missing = await searchCalendarEventsTool(BIZ, {});
    expect(missing.ok).toBe(false);
    expect(missing.detail).toBe("email_phone_or_name_required");
    expect(missing.message).toMatch(/phone number/);

    const customer = await searchCalendarEventsTool(BIZ, { name: "   " }, { audience: "customer" });
    expect(customer).toMatchObject({
      ok: false,
      detail: "email_phone_or_name_required"
    });
    expect(customer.message).toMatch(/person you are helping/);

    const unreadable = await searchCalendarEventsTool(BIZ, { phone: "nope" });
    expect(unreadable).toMatchObject({ ok: false, detail: "phone_unreadable" });
    expect(searchWorkspaceCalendars).not.toHaveBeenCalled();
  });

  it("returns workspace hits and a Cal.com booking for the same email", async () => {
    vi.mocked(searchWorkspaceCalendars).mockResolvedValue({
      events: [
        {
          id: "g-1",
          title: "Intro",
          start: "2026-10-16T17:00:00.000Z",
          end: "2026-10-16T17:30:00.000Z",
          allDay: false,
          attendees: [{ name: "Lead", email: "lead@example.com" }],
          calendar: { provider: "google", label: "Google", ref: "workspace:a" }
        }
      ],
      incomplete: false, unreadable: false
    });
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "cal",
      connectionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      providerConfigKey: "cal"
    } as never);
    vi.mocked(listCalUpcomingForAttendee).mockResolvedValue({
      ok: true,
      bookings: [
        {
          eventId: "cal-1",
          startIso: "2026-10-17T15:00:00.000Z",
          name: "Cal intro",
          customerEmail: "lead@example.com",
          customerPhone: null
        }
      ]
    });
    const result = await search({ email: "lead@example.com", days: 14 });
    expect(result.days).toBe(14);
    expect(result.events.map((event) => event.title)).toEqual(["Intro", "Cal intro"]);

    vi.mocked(listCalUpcomingForAttendee).mockResolvedValue({
      ok: false,
      reason: "not_connected"
    });
    const refusedCal = await search({ email: "lead@example.com" });
    expect(refusedCal.days).toBe(14);
    expect(refusedCal.incomplete).toBe(true);

    vi.mocked(listCalUpcomingForAttendee).mockResolvedValue({
      ok: true,
      bookings: [
        {
          eventId: "cal-2",
          startIso: "",
          name: null,
          customerEmail: null,
          customerPhone: null
        }
      ]
    });
    const blankCal = await search({ email: "lead@example.com" });
    expect(blankCal.events.at(-1)).toMatchObject({
      title: "",
      attendees: [{ name: null, email: "lead@example.com" }]
    });
  });

  it("skips an excluded Calendly account and records a refused Acuity lookup", async () => {
    const calendlyId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "acuity",
      connectionId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
      providerConfigKey: "acuity"
    } as never);
    vi.mocked(ensureCalendarAccess).mockResolvedValue({
      readExclusions: [`calendly:${calendlyId}`],
      writeExtras: [],
      legacyIncludes: []
    });
    vi.mocked(listAcuityUpcomingForAttendee).mockResolvedValue({ ok: false, reason: "not_connected" });
    vi.mocked(listCalendlyCalendarConnections).mockResolvedValue([
      { provider: "calendly", connectionId: calendlyId, providerConfigKey: "calendly-direct" }
    ] as never);
    const found = await search({ email: "lead@example.com" });
    expect(found.incomplete).toBe(true);
    expect(lookupProviderBookingsForAttendee).not.toHaveBeenCalled();

    vi.mocked(listAcuityUpcomingForAttendee).mockResolvedValue({
      ok: true,
      bookings: [
        {
          eventId: "a-1",
          startIso: "2026-10-18T15:00:00.000Z",
          name: null,
          customerEmail: null,
          customerPhone: null
        },
        {
          eventId: "a-2",
          startIso: "",
          name: "Blank start",
          customerEmail: "lead@example.com",
          customerPhone: null
        }
      ]
    });
    const acuity = await search({ email: "lead@example.com" });
    expect(acuity.incomplete).toBe(false);
    expect(acuity.events.map((event) => event.title)).toEqual(["", "Blank start"]);
    expect(acuity.events[1]?.attendees).toEqual([{ name: null, email: "lead@example.com" }]);
  });

  it("skips a scheduling calendar the owner excluded when it is not the booking calendar", async () => {
    const calId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    vi.mocked(resolveCalendarConnection)
      .mockResolvedValueOnce({
        provider: "google",
        connectionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        providerConfigKey: "google"
      } as never)
      .mockResolvedValueOnce({
        provider: "cal",
        connectionId: calId,
        providerConfigKey: "cal"
      } as never);
    vi.mocked(ensureCalendarAccess).mockResolvedValue({
      readExclusions: [`cal:${calId}`],
      writeExtras: [],
      legacyIncludes: []
    });
    const found = await search({ email: "lead@example.com" });
    expect(found.events).toEqual([]);
    expect(listCalUpcomingForAttendee).not.toHaveBeenCalled();
  });

  it("asks Vagaro and a second Calendly account, and survives a throw", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "vagaro",
      connectionId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
      providerConfigKey: "vagaro"
    } as never);
    vi.mocked(lookupProviderBookingsForAttendee).mockResolvedValueOnce({
      ok: true,
      bookings: [
        {
          provider: "vagaro",
          source: "external",
          eventId: "v-1",
          startIso: "",
          name: null,
          rescheduled: false
        },
        {
          provider: "vagaro",
          source: "external",
          eventId: "v-2",
          startIso: "2026-10-19T15:00:00.000Z",
          name: "Cut",
          rescheduled: false
        }
      ]
    });
    vi.mocked(listCalendlyCalendarConnections).mockResolvedValue([
      {
        provider: "calendly",
        connectionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        providerConfigKey: "calendly-direct"
      }
    ] as never);
    vi.mocked(lookupProviderBookingsForAttendee).mockRejectedValueOnce(new Error("calendly down"));
    const found = await search({ email: "lead@example.com", name: "Lead" });
    expect(found.events.map((event) => event.title)).toEqual(["", "Cut"]);
    expect(found.incomplete).toBe(true);

    vi.mocked(lookupProviderBookingsForAttendee).mockRejectedValueOnce("string down");
    vi.mocked(listCalendlyCalendarConnections).mockResolvedValue([]);
    const stringThrown = await search({ email: "lead@example.com" });
    expect(stringThrown.incomplete).toBe(true);

    vi.mocked(lookupProviderBookingsForAttendee).mockResolvedValueOnce({
      ok: false,
      reason: "refused"
    });
    const refusedVagaro = await search({ email: "lead@example.com" });
    expect(refusedVagaro.incomplete).toBe(true);
  });

  it("does not ask scheduling platforms for a name-only search", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "cal",
      connectionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      providerConfigKey: "cal"
    } as never);
    await search({ name: "Lead" });
    expect(listCalUpcomingForAttendee).not.toHaveBeenCalled();
    const junk = await searchCalendarEventsTool(BIZ, { email: "not-an-email" });
    expect(junk.ok).toBe(false);
    expect(junk.detail).toBe("email_phone_or_name_required");
    expect(listCalUpcomingForAttendee).not.toHaveBeenCalled();
  });

  it("still reads the booking calendar when its ref is in the exclusion list", async () => {
    const calId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "cal",
      connectionId: calId,
      providerConfigKey: "cal"
    } as never);
    vi.mocked(ensureCalendarAccess).mockResolvedValue({
      readExclusions: [`cal:${calId}`],
      writeExtras: [],
      legacyIncludes: []
    });
    vi.mocked(listCalUpcomingForAttendee).mockResolvedValue({ ok: true, bookings: [] });
    await search({ email: "lead@example.com" });
    expect(listCalUpcomingForAttendee).toHaveBeenCalled();
  });

  it("skips a Calendly account already returned as the booking calendar", async () => {
    const calId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "calendly",
      connectionId: calId,
      providerConfigKey: "calendly-direct"
    } as never);
    vi.mocked(lookupProviderBookingsForAttendee).mockResolvedValue({
      ok: true,
      bookings: []
    });
    vi.mocked(listCalendlyCalendarConnections).mockResolvedValue([
      { provider: "calendly", connectionId: calId, providerConfigKey: "calendly-direct" },
      {
        provider: "calendly",
        connectionId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
        providerConfigKey: "calendly-direct"
      }
    ] as never);
    await search({ email: "lead@example.com" });
    expect(lookupProviderBookingsForAttendee).toHaveBeenCalledTimes(2);
  });

  it("asks Calendly when the booking account is Google, and reports a partial workspace read", async () => {
    vi.mocked(searchWorkspaceCalendars).mockResolvedValue({ events: [], incomplete: true, unreadable: false });
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "google",
      connectionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      providerConfigKey: "google"
    } as never);
    vi.mocked(listCalendlyCalendarConnections).mockResolvedValue([
      {
        provider: "calendly",
        connectionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        providerConfigKey: "calendly-direct"
      }
    ] as never);
    vi.mocked(lookupProviderBookingsForAttendee).mockResolvedValue({ ok: true, bookings: [] });
    const found = await search({ email: "  lead@example.com  " });
    expect(found.incomplete).toBe(true);
    expect(lookupProviderBookingsForAttendee).toHaveBeenCalled();
  });

  it("defaults the window to Book up to and will not search past it", async () => {
    vi.mocked(readBookingSearchHorizonDays).mockResolvedValue(60);
    const wide = await search({ email: "lead@example.com" });
    expect(wide.days).toBe(60);
    expect(searchWorkspaceCalendars).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ days: 60 })
    );

    vi.mocked(readBookingSearchHorizonDays).mockResolvedValue(7);
    const capped = await search({ email: "lead@example.com", days: 30 });
    expect(capped.days).toBe(7);
    expect(searchWorkspaceCalendars).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ days: 7 })
    );

    vi.mocked(readBookingSearchHorizonDays).mockResolvedValue(14);
    const fallback = await search({ name: "Lead" });
    expect(fallback.days).toBe(14);
  });

  it("drops a scheduling booking past the window and keeps one with no usable start", async () => {
    const now = new Date("2026-10-14T12:00:00.000Z");
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "cal",
      connectionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      providerConfigKey: "cal"
    } as never);
    vi.mocked(listCalUpcomingForAttendee).mockResolvedValue({
      ok: true,
      bookings: [
        {
          eventId: "soon",
          startIso: "2026-10-20T15:00:00.000Z",
          name: "Soon",
          customerEmail: "lead@example.com",
          customerPhone: null
        },
        {
          eventId: "later",
          startIso: "2026-12-01T15:00:00.000Z",
          name: "Later",
          customerEmail: "lead@example.com",
          customerPhone: null
        },
        {
          eventId: "bad",
          startIso: "not-a-date",
          name: "Undated",
          customerEmail: "lead@example.com",
          customerPhone: null
        },
        {
          eventId: "blank",
          startIso: "",
          name: "Blank",
          customerEmail: "lead@example.com",
          customerPhone: null
        }
      ]
    });
    const found = await searchCalendarEventsTool(
      BIZ,
      { email: "lead@example.com", days: 14 },
      { now }
    );
    expect(found.ok).toBe(true);
    const titles = (found.data as { events: Array<{ title: string }> }).events.map(
      (event) => event.title
    );
    expect(titles).toEqual(["Soon", "Undated", "Blank"]);
  });

  it("reads a connected scheduling account that is not the precedence winner", async () => {
    const acuityId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "google",
      connectionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      providerConfigKey: "google"
    } as never);
    vi.mocked(listSchedulingCalendarChoices).mockResolvedValue([
      {
        ref: `acuity:${acuityId}`,
        provider: "acuity",
        label: "Acuity",
        email: null,
        needsReauth: false,
        alwaysIncluded: false
      }
    ]);
    vi.mocked(listAcuityUpcomingForAttendee).mockResolvedValue({
      ok: true,
      bookings: [
        {
          eventId: "a-1",
          startIso: "2026-10-18T15:00:00.000Z",
          name: "Acuity visit",
          customerEmail: "lead@example.com",
          customerPhone: null
        }
      ]
    });
    const found = await searchCalendarEventsTool(
      BIZ,
      { email: "lead@example.com" },
      { now: new Date("2026-10-14T12:00:00.000Z") }
    );
    expect(found.ok).toBe(true);
    expect(
      (found.data as { events: Array<{ title: string }> }).events.map((event) => event.title)
    ).toEqual(["Acuity visit"]);
    expect(listAcuityUpcomingForAttendee).toHaveBeenCalledTimes(1);

    vi.mocked(ensureCalendarAccess).mockResolvedValue({
      readExclusions: [`acuity:${acuityId}`],
      writeExtras: [],
      legacyIncludes: []
    });
    vi.mocked(listAcuityUpcomingForAttendee).mockClear();
    await search({ email: "lead@example.com" });
    expect(listAcuityUpcomingForAttendee).not.toHaveBeenCalled();

    vi.mocked(ensureCalendarAccess).mockResolvedValue({
      readExclusions: [],
      writeExtras: [],
      legacyIncludes: []
    });
    vi.mocked(listSchedulingCalendarChoices).mockResolvedValue([
      {
        ref: `acuity:${acuityId}`,
        provider: "acuity",
        label: "Acuity",
        email: null,
        needsReauth: true,
        alwaysIncluded: false
      }
    ]);
    await search({ email: "lead@example.com" });
    expect(listAcuityUpcomingForAttendee).not.toHaveBeenCalled();
  });

  it("does not query a scheduling account the winner path already read", async () => {
    const calId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "cal",
      connectionId: calId,
      providerConfigKey: "cal"
    } as never);
    vi.mocked(listSchedulingCalendarChoices).mockResolvedValue([
      {
        ref: `cal:${calId}`,
        provider: "cal",
        label: "Cal.com",
        email: null,
        needsReauth: false,
        alwaysIncluded: true
      }
    ]);
    vi.mocked(listCalUpcomingForAttendee).mockResolvedValue({ ok: true, bookings: [] });
    await search({ email: "lead@example.com" });
    expect(listCalUpcomingForAttendee).toHaveBeenCalledTimes(1);
  });

  it("keeps the workspace hits when the scheduling account list fails", async () => {
    vi.mocked(searchWorkspaceCalendars).mockResolvedValue({
      events: [
        {
          id: "g-1",
          title: "Intro",
          start: "2026-10-16T17:00:00.000Z",
          end: null,
          allDay: false,
          attendees: [{ name: "Lead", email: "lead@example.com" }],
          calendar: { provider: "google", label: "Google", ref: "workspace:a" }
        }
      ],
      incomplete: false, unreadable: false
    });
    vi.mocked(listSchedulingCalendarChoices).mockRejectedValueOnce(new Error("db down"));
    const failed = await search({ email: "lead@example.com" });
    expect(failed.incomplete).toBe(true);
    expect(failed.events.map((event) => event.title)).toEqual(["Intro"]);

    vi.mocked(listSchedulingCalendarChoices).mockRejectedValueOnce("string down");
    const stringFailed = await search({ email: "lead@example.com" });
    expect(stringFailed.incomplete).toBe(true);
  });

  it("on a customer channel accepts a name or a phone and hides other people", async () => {
    vi.mocked(searchWorkspaceCalendars).mockResolvedValue({
      events: [
        {
          id: "theirs",
          title: "Other people",
          start: "2026-10-16T17:00:00.000Z",
          end: null,
          allDay: false,
          attendees: [{ name: "Someone", email: "other@example.com" }],
          calendar: { provider: "google", label: "Google: owner@example.com", ref: "workspace:a" }
        },
        {
          id: "ours",
          title: "Intro",
          start: "2026-10-16T18:00:00.000Z",
          end: null,
          allDay: false,
          attendees: [
            { name: "Lead", email: "lead@example.com" },
            { name: "Owner", email: "owner@example.com" }
          ],
          calendar: { provider: "google", label: "Google: owner@example.com", ref: "workspace:a" }
        },
        {
          id: "cased",
          title: "Cased",
          start: "2026-10-16T19:00:00.000Z",
          end: null,
          allDay: false,
          attendees: [{ name: "Lead", email: "  Lead@Example.com" }],
          calendar: { provider: "cal", label: "Cal.com: owner@example.com", ref: "cal:1" }
        } as never,
        {
          id: "odd",
          title: "Odd",
          start: null,
          end: null,
          allDay: false,
          attendees: [{ name: "Lead", email: "lead@example.com" }],
          calendar: {
            provider: "custom",
            label: "Custom: secret@example.com",
            ref: "workspace:b"
          }
        } as never
      ],
      incomplete: false, unreadable: false
    });
    const found = await searchCalendarEventsTool(
      BIZ,
      { email: "lead@example.com", name: "Lead" },
      { audience: "customer" }
    );
    expect(found.ok).toBe(true);
    expect(searchWorkspaceCalendars).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ email: "lead@example.com", name: "lead" })
    );
    expect(found.data).toMatchObject({
      events: [
        {
          title: "Intro",
          attendees: [{ name: "Lead", email: "lead@example.com" }],
          calendar: { provider: "google", label: "Google", ref: "workspace:a" }
        },
        {
          title: "Cased",
          attendees: [{ name: "Lead", email: "lead@example.com" }],
          calendar: { provider: "cal", label: "Cal.com", ref: "cal:1" }
        },
        {
          title: "Odd",
          attendees: [{ name: "Lead", email: "lead@example.com" }],
          calendar: { provider: "custom", label: "custom", ref: "workspace:b" }
        }
      ]
    });
  });

  it("returns a phone or title match and leaves other guests off", async () => {
    vi.mocked(searchWorkspaceCalendars).mockResolvedValue({
      events: [
        {
          id: "phone",
          title: "Session (480) 555-0100",
          start: "2026-10-16T17:00:00.000Z",
          end: null,
          allDay: false,
          attendees: [
            { name: "Owner", email: "owner@example.com" },
            { name: null, email: "other@example.com" }
          ],
          calendar: { provider: "google", label: "Google: secret@example.com", ref: "workspace:a" }
        },
        {
          id: "title",
          title: "Jane Doe consult",
          description: "",
          location: "office",
          start: "2026-10-16T18:00:00.000Z",
          end: null,
          allDay: false,
          attendees: [
            { name: "Jane Doe", email: null },
            { name: null, email: "room@example.com" },
            { name: "Owner", email: "owner@example.com" }
          ],
          calendar: { provider: "microsoft", label: "Outlook: secret", ref: "workspace:b" }
        },
        {
          id: "nope",
          title: "Staff meeting",
          description: "no numbers",
          location: "office",
          start: "2026-10-16T19:00:00.000Z",
          end: null,
          allDay: false,
          attendees: [{ name: "Owner", email: "owner@example.com" }],
          calendar: { provider: "google", label: "Google", ref: "workspace:a" }
        }
      ],
      incomplete: false, unreadable: false
    });
    const byPhone = await searchCalendarEventsTool(
      BIZ,
      { phone: "(480) 555-0100" },
      { audience: "customer" }
    );
    expect(byPhone.ok).toBe(true);
    expect(searchWorkspaceCalendars).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ phone: "+14805550100", email: null, name: null })
    );
    expect(resolveCalendarConnection).not.toHaveBeenCalled();
    expect(byPhone.data).toMatchObject({
      events: [
        {
          title: "Session (480) 555-0100",
          attendees: [],
          calendar: { label: "Google", ref: "workspace:a" }
        }
      ]
    });
    expect(JSON.stringify(byPhone.data)).not.toContain("secret@example.com");

    const byName = await searchCalendarEventsTool(
      BIZ,
      { name: "Jane Doe" },
      { audience: "customer" }
    );
    expect(byName.data).toMatchObject({
      events: [
        {
          title: "Jane Doe consult",
          attendees: [{ name: "Jane Doe", email: null }],
          calendar: { provider: "microsoft", label: "Microsoft 365" }
        }
      ]
    });
  });

  it("refuses a customer name that is too short or only a common word", async () => {
    const tooShort = await searchCalendarEventsTool(BIZ, { name: "a" }, { audience: "customer" });
    expect(tooShort).toMatchObject({ ok: false, detail: "name_too_short" });
    const twoLetters = await searchCalendarEventsTool(BIZ, { name: "Jo" }, { audience: "customer" });
    expect(twoLetters).toMatchObject({ ok: false, detail: "name_too_short" });
    const commonWord = await searchCalendarEventsTool(BIZ, { name: "the" }, { audience: "customer" });
    expect(commonWord).toMatchObject({ ok: false, detail: "name_too_short" });
    const andFor = await searchCalendarEventsTool(BIZ, { name: "and for" }, { audience: "customer" });
    expect(andFor).toMatchObject({ ok: false, detail: "name_too_short" });
    const punctuation = await searchCalendarEventsTool(BIZ, { name: "..." }, { audience: "customer" });
    expect(punctuation).toMatchObject({ ok: false, detail: "email_phone_or_name_required" });
    expect(searchWorkspaceCalendars).not.toHaveBeenCalled();

    const withEmail = await searchCalendarEventsTool(
      BIZ,
      { email: "lead@example.com", name: "A Smith" },
      { audience: "customer" }
    );
    expect(withEmail.ok).toBe(true);
    expect(searchWorkspaceCalendars).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ email: "lead@example.com", name: null })
    );

    vi.mocked(searchWorkspaceCalendars).mockClear();
    const ownerShort = await searchCalendarEventsTool(BIZ, { name: "Al" });
    expect(ownerShort.ok).toBe(true);
    expect(searchWorkspaceCalendars).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ name: "Al" })
    );

    const liWei = await searchCalendarEventsTool(BIZ, { name: "Li Wei" }, { audience: "customer" });
    expect(liWei.ok).toBe(true);
    expect(searchWorkspaceCalendars).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ name: "li wei" })
    );

    const cjk = await searchCalendarEventsTool(BIZ, { name: "李伟" }, { audience: "customer" });
    expect(cjk.ok).toBe(true);
    expect(searchWorkspaceCalendars).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ name: "李伟" })
    );
    const zoe = await searchCalendarEventsTool(BIZ, { name: "Zoë" }, { audience: "customer" });
    expect(zoe.ok).toBe(true);
    expect(searchWorkspaceCalendars).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ name: "zoe" })
    );
    const oneHan = await searchCalendarEventsTool(BIZ, { name: "李" }, { audience: "customer" });
    expect(oneHan).toMatchObject({ ok: false, detail: "name_too_short" });
  });
});
