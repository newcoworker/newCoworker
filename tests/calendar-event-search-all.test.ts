/**
 * The coworker event-search tool: workspace calendars plus scheduling books.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/calendar-tools/event-search", () => ({
  searchWorkspaceCalendars: vi.fn(async () => ({ events: [], incomplete: false }))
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
import { searchCalendarEventsTool } from "@/lib/calendar-tools/event-search-all";

async function search(query: { email?: string; name?: string; days?: number }) {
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
  vi.mocked(searchWorkspaceCalendars).mockResolvedValue({ events: [], incomplete: false });
  vi.mocked(readBookingSearchHorizonDays).mockResolvedValue(14);
});

describe("searchCalendarEventsTool", () => {
  it("requires an email or a name", async () => {
    const missing = await searchCalendarEventsTool(BIZ, {});
    expect(missing.ok).toBe(false);
    expect(missing.detail).toBe("email_or_name_required");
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
      incomplete: false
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
    await search({ email: "not-an-email" });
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
    vi.mocked(searchWorkspaceCalendars).mockResolvedValue({ events: [], incomplete: true });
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
});
