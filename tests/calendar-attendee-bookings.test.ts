/**
 * Shared attendee-bookings module (src/lib/calendar-tools/attendee-bookings.ts):
 *
 *  - the provider REGISTRY PARITY guard, every provider key
 *    `resolveCalendarConnection` can return must be registered as an
 *    adapter, parsed from the connections module's source so
 *    a new provider without a booking-visibility decision fails CI;
 *  - `findUpcomingBookingsForAttendee` (ledger + adapter merge, dedupe,
 *    ordering, fail-open);
 *  - the adapter branches the consumer suites (booking-precheck,
 *    contact-booking-context) don't reach.
 */
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));
vi.mock("@/lib/supabase/server", () => ({ createSupabaseServiceClient: vi.fn() }));
vi.mock("@/lib/workspace/proxy", () => ({ workspaceProxyForBusiness: vi.fn() }));
vi.mock("@/lib/voice-tools/connections", () => ({
  resolveCalendarConnection: vi.fn(),
  isWorkspaceCalendarProvider: (p: string) => p === "google" || p === "microsoft",
  CALENDLY_DIRECT_KEY: "calendly-direct"
}));
vi.mock("@/lib/calendar-tools/calendly", () => ({ calendlyRequest: vi.fn() }));
vi.mock("@/lib/db/calendly-connections", () => ({
  getCalendlyConnectionUserUriById: vi.fn(),
  setCalendlyConnectionUserUri: vi.fn()
}));
vi.mock("@/lib/db/vagaro-connections", () => ({ getActiveVagaroConnection: vi.fn() }));
vi.mock("@/lib/vagaro/client", () => ({ listVagaroAppointments: vi.fn() }));
vi.mock("@/lib/calendar-tools/acuity", () => ({ listAcuityUpcomingForAttendee: vi.fn() }));
vi.mock("@/lib/calendar-tools/cal", () => ({ listCalUpcomingForAttendee: vi.fn() }));
vi.mock("@/lib/calendar-tools/event-search", () => ({
  searchWorkspaceCalendars: vi.fn(async () => ({ events: [], incomplete: false, unreadable: false })),
  searchOneReadConnection: vi.fn(async () => ({ events: [], incomplete: false, unreadable: false })),
  WORKSPACE_ATTENDEE_SEARCH_DAYS: 30
}));
vi.mock("@/lib/calendar-tools/booking-dedupe", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  findUpcomingBookingClaim: vi.fn(),
  findUpcomingBookingClaimByPhone: vi.fn()
}));

import {
  ATTENDEE_ADAPTER_PROVIDERS,
  ATTENDEE_BOOKING_LOOKUPS,
  ATTENDEE_BOOKING_EVENT_SCAN,
  calendlyInviteeMatchesAttendee,
  findUpcomingBookingsForAttendee,
  hasAttendeeBookingAdapter,
  lookupProviderBookingsForAttendee,
  vagaroAppointmentMatchesAttendee,
  type AttendeeBookingDeps
} from "@/lib/calendar-tools/attendee-bookings";
import {
  findUpcomingBookingClaim,
  findUpcomingBookingClaimByPhone
} from "@/lib/calendar-tools/booking-dedupe";
import { resolveCalendarConnection } from "@/lib/voice-tools/connections";
import { getActiveVagaroConnection, } from "@/lib/db/vagaro-connections";
import { listVagaroAppointments } from "@/lib/vagaro/client";
import { listAcuityUpcomingForAttendee } from "@/lib/calendar-tools/acuity";
import { listCalUpcomingForAttendee } from "@/lib/calendar-tools/cal";
import {
  searchOneReadConnection,
  searchWorkspaceCalendars
} from "@/lib/calendar-tools/event-search";
import { logger } from "@/lib/logger";

const BIZ = "11111111-1111-4111-8111-111111111111";
const CALENDLY_CONN = {
  provider: "calendly" as const,
  providerConfigKey: "calendly-direct",
  connectionId: "cx-1"
};
const VAGARO_CONN = {
  provider: "vagaro" as const,
  providerConfigKey: "vagaro",
  connectionId: "vg-1"
};
const ACUITY_CONN = {
  provider: "acuity" as const,
  providerConfigKey: "acuity",
  connectionId: "ac-1"
};
const MICROSOFT_CONN = {
  provider: "microsoft" as const,
  providerConfigKey: "outlook",
  connectionId: "ms-1"
};
const USER_URI = "https://api.calendly.com/users/U1";
const FUTURE = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
const LATER = new Date(Date.now() + 48 * 60 * 60_000).toISOString();

function deps(overrides: Partial<AttendeeBookingDeps> = {}): AttendeeBookingDeps {
  return {
    request: vi.fn().mockResolvedValue(null),
    resolveConnection: vi.fn().mockResolvedValue(CALENDLY_CONN),
    getCachedUserUri: vi.fn().mockResolvedValue(USER_URI),
    persistUserUri: vi.fn().mockResolvedValue(undefined),
    findLedgerClaim: vi.fn().mockResolvedValue(null),
    findLedgerClaimByPhone: vi.fn().mockResolvedValue(null),
    ...overrides
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("provider registry parity (the future-integration guard)", () => {
  it("every provider resolveCalendarConnection can return is registered as an adapter", () => {
    // Parse the provider union straight out of the connections module's
    // source (same spirit as the agent-tool seed parity test): a new
    // provider added to ResolvedVoiceConnection without a registry decision
    // must fail here, not silently ship invisible bookings.
    const source = fs.readFileSync(
      path.resolve(__dirname, "../src/lib/voice-tools/connections.ts"),
      "utf8"
    );
    const unionMatch = source.match(
      /export type ResolvedVoiceConnection = \{[^}]*?provider:\s*([^;]+);/s
    );
    expect(unionMatch, "ResolvedVoiceConnection.provider union not found").toBeTruthy();
    const declared = [...unionMatch![1].matchAll(/"([a-z0-9_-]+)"/g)].map((m) => m[1]).sort();
    expect(declared.length).toBeGreaterThanOrEqual(5);
    expect(Object.keys(ATTENDEE_BOOKING_LOOKUPS).sort()).toEqual(declared);
  });

  it("every provider has an adapter, including Google, Microsoft, and CalDAV", () => {
    expect(ATTENDEE_BOOKING_LOOKUPS.google.kind).toBe("adapter");
    expect(ATTENDEE_BOOKING_LOOKUPS.microsoft.kind).toBe("adapter");
    expect(ATTENDEE_BOOKING_LOOKUPS.caldav.kind).toBe("adapter");
    expect(ATTENDEE_BOOKING_LOOKUPS.calendly.kind).toBe("adapter");
    expect(ATTENDEE_BOOKING_LOOKUPS.vagaro.kind).toBe("adapter");
    expect(ATTENDEE_BOOKING_LOOKUPS.acuity.kind).toBe("adapter");
    expect(ATTENDEE_BOOKING_LOOKUPS.cal.kind).toBe("adapter");
  });

  it("Setmore is ledger-only and returns no off-platform bookings", async () => {
    expect(ATTENDEE_BOOKING_LOOKUPS.setmore.kind).toBe("ledger");
    expect(hasAttendeeBookingAdapter("setmore")).toBe(false);
    await expect(
      lookupProviderBookingsForAttendee(
        BIZ,
        { provider: "setmore", providerConfigKey: "setmore", connectionId: "s" },
        { phones: ["+15551234567"], email: "sam@example.org" }
      )
    ).resolves.toEqual({ ok: true, bookings: [] });
  });

  it("ATTENDEE_ADAPTER_PROVIDERS and the narrowing predicate mirror the registry's adapter entries", () => {
    // The booking-intelligence consumers (precheck, contact booking context)
    // gate on this predicate, so the const array must track the registry: a
    // provider registered as an adapter but missing here would silently fall
    // through both gates, which is exactly the Acuity gap this pins against.
    const adapterKeys = Object.entries(ATTENDEE_BOOKING_LOOKUPS)
      .filter(([, lookup]) => lookup.kind === "adapter")
      .map(([provider]) => provider)
      .sort();
    expect([...ATTENDEE_ADAPTER_PROVIDERS].sort()).toEqual(adapterKeys);
    for (const provider of ATTENDEE_ADAPTER_PROVIDERS) {
      expect(hasAttendeeBookingAdapter(provider)).toBe(true);
    }
    for (const provider of ["google", "microsoft", "caldav"] as const) {
      expect(hasAttendeeBookingAdapter(provider)).toBe(true);
    }
  });
});

describe("acuity adapter", () => {
  it("maps upcoming Acuity appointments into the shared booking shape", async () => {
    const listAcuityUpcoming = vi.fn().mockResolvedValue({
      ok: true,
      bookings: [
        {
          eventId: "500",
          startIso: FUTURE,
          name: "Consult",
          customerEmail: "sam@example.org",
          customerPhone: null
        }
      ]
    });
    const res = await lookupProviderBookingsForAttendee(
      BIZ,
      ACUITY_CONN,
      { phones: ["+15551234567"], email: "sam@example.org" },
      deps({ listAcuityUpcoming } as never)
    );
    expect(listAcuityUpcoming).toHaveBeenCalledWith(BIZ, {
      phones: ["+15551234567"],
      email: "sam@example.org"
    });
    expect(res).toEqual({
      ok: true,
      bookings: [
        {
          provider: "acuity",
          source: "external",
          eventId: "500",
          startIso: FUTURE,
          name: "Consult",
          rescheduled: false
        }
      ]
    });
  });

  it("drops rows that do not actually belong to this attendee", async () => {
    // Acuity's own filters narrow the listing, but they are the first line
    // and not the only one. A row wrongly attributed here does not just show
    // up in a summary: it makes the duplicate guard REFUSE a real booking
    // with attendee_already_booked.
    const listAcuityUpcoming = vi.fn().mockResolvedValue({
      ok: true,
      bookings: [
        {
          eventId: "mine",
          startIso: FUTURE,
          name: "Consult",
          customerEmail: null,
          customerPhone: "+1 (555) 123-4567"
        },
        {
          eventId: "someone-else",
          startIso: FUTURE,
          name: "Consult",
          customerEmail: "other@example.org",
          customerPhone: "+15559999999"
        }
      ]
    });
    const res = await lookupProviderBookingsForAttendee(
      BIZ,
      ACUITY_CONN,
      { phones: ["15551234567"], email: null },
      deps({ listAcuityUpcoming } as never)
    );
    // Matched country-code-tolerantly on digits, exactly like Vagaro.
    expect(res).toMatchObject({ ok: true, bookings: [{ eventId: "mine" }] });
  });

  it("falls back to the real lookup when no transport is injected", async () => {
    vi.mocked(listAcuityUpcomingForAttendee).mockResolvedValue({
      ok: true,
      bookings: []
    } as never);
    const res = await lookupProviderBookingsForAttendee(
      BIZ,
      ACUITY_CONN,
      { phones: [], email: null },
      deps()
    );
    expect(vi.mocked(listAcuityUpcomingForAttendee)).toHaveBeenCalled();
    expect(res).toEqual({ ok: true, bookings: [] });
  });

  it("passes a not_connected refusal straight through", async () => {
    const listAcuityUpcoming = vi.fn().mockResolvedValue({
      ok: false,
      reason: "not_connected"
    });
    const res = await lookupProviderBookingsForAttendee(
      BIZ,
      ACUITY_CONN,
      { phones: [], email: null },
      deps({ listAcuityUpcoming } as never)
    );
    expect(res).toEqual({ ok: false, reason: "not_connected" });
  });
});

describe("lookupProviderBookingsForAttendee", () => {
  it("returns no bookings for a workspace calendar when the lead has no email", async () => {
    const d = deps();
    const res = await lookupProviderBookingsForAttendee(
      BIZ,
      MICROSOFT_CONN,
      { phones: ["+16136067906"], email: null },
      d
    );
    expect(res).toEqual({ ok: true, bookings: [] });
    expect(d.request).not.toHaveBeenCalled();
  });

  it("existence email-only lookup with no hit skips the phone path and answers empty", async () => {
    const request = vi.fn(
      async (_b: string, _c: unknown, config: { endpoint: string; params?: Record<string, string> }) => {
        expect(config.params?.invitee_email).toBe("tim@x.com");
        return { data: { collection: [] } };
      }
    );
    const res = await lookupProviderBookingsForAttendee(
      BIZ,
      CALENDLY_CONN,
      { phones: [], email: "tim@x.com" },
      deps({ request: request as never }),
      { mode: "existence" }
    );
    expect(res).toEqual({ ok: true, bookings: [] });
    // One email-narrowed listing only, no full phone-path listing.
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("existence email hit carries the listed event's name, uuid, and start", async () => {
    const request = vi.fn().mockResolvedValue({
      data: {
        collection: [
          {
            uri: "https://api.calendly.com/scheduled_events/EV9",
            name: "Intro Call",
            start_time: FUTURE
          }
        ]
      }
    });
    const res = await lookupProviderBookingsForAttendee(
      BIZ,
      CALENDLY_CONN,
      { phones: [], email: "tim@x.com" },
      deps({ request }),
      { mode: "existence" }
    );
    expect(res).toEqual({
      ok: true,
      bookings: [
        {
          provider: "calendly",
          source: "external",
          eventId: "EV9",
          startIso: FUTURE,
          name: "Intro Call",
          rescheduled: false
        }
      ]
    });
  });

  it("a caller-resolved calendlyUserUri skips the adapter's own resolution", async () => {
    const request = vi.fn(
      async (_b: string, _c: unknown, config: { endpoint: string; params?: Record<string, string> }) => {
        expect(config.endpoint).not.toBe("/users/me");
        expect(config.params?.user).toBe("https://api.calendly.com/users/HINTED");
        return { data: { collection: [] } };
      }
    );
    const d = deps({ request: request as never, getCachedUserUri: vi.fn() });
    const res = await lookupProviderBookingsForAttendee(
      BIZ,
      CALENDLY_CONN,
      { phones: [], email: "tim@x.com" },
      d,
      { mode: "existence", calendlyUserUri: "https://api.calendly.com/users/HINTED" }
    );
    expect(res.ok).toBe(true);
    expect(d.getCachedUserUri).not.toHaveBeenCalled();
  });

  it("binds the production transport and caches when no deps are injected", async () => {
    // Module-level mocks: the cached-URI read answers null and the
    // production transport (mocked) refuses /users/me → refused, having
    // exercised every default-dep binding.
    const { calendlyRequest } = await import("@/lib/calendar-tools/calendly");
    const { getCalendlyConnectionUserUriById } = await import("@/lib/db/calendly-connections");
    vi.mocked(calendlyRequest).mockResolvedValue(null);
    vi.mocked(getCalendlyConnectionUserUriById).mockResolvedValue(null);
    const res = await lookupProviderBookingsForAttendee(
      BIZ,
      CALENDLY_CONN,
      { phones: ["+16136067906"], email: null },
      {}
    );
    expect(res).toEqual({ ok: false, reason: "refused" });
    expect(calendlyRequest).toHaveBeenCalledWith(
      BIZ,
      CALENDLY_CONN,
      expect.objectContaining({ endpoint: "/users/me" })
    );
  });

  it("detail mode refuses when the listing transport refuses", async () => {
    const res = await lookupProviderBookingsForAttendee(
      BIZ,
      CALENDLY_CONN,
      { phones: ["+16136067906"], email: null },
      deps({
        request: vi.fn(async (_b: string, _c: unknown, config: { endpoint: string }) =>
          config.endpoint === "/scheduled_events" ? null : { data: {} }
        ) as never
      }),
      { mode: "detail" }
    );
    expect(res).toEqual({ ok: false, reason: "refused" });
  });

  it("detail mode lists with the full scan count and reports lineage from old_invitee", async () => {
    const request = vi.fn(
      async (_b: string, _c: unknown, config: { endpoint: string; params?: Record<string, string> }) => {
        if (config.endpoint === "/scheduled_events") {
          expect(config.params?.count).toBe(String(ATTENDEE_BOOKING_EVENT_SCAN));
          return {
            data: {
              collection: [
                { uri: "https://api.calendly.com/scheduled_events/EVA", start_time: FUTURE }
              ]
            }
          };
        }
        return {
          data: {
            collection: [
              {
                status: "active",
                text_reminder_number: "613-606-7906",
                old_invitee: "https://api.calendly.com/scheduled_events/OLD/invitees/I1",
                reschedule_url: "https://calendly.com/reschedulings/abc"
              }
            ]
          }
        };
      }
    );
    const res = await lookupProviderBookingsForAttendee(
      BIZ,
      CALENDLY_CONN,
      { phones: ["+16136067906"], email: null },
      deps({ request: request as never }),
      { mode: "detail" }
    );
    expect(res.ok && res.bookings[0]).toMatchObject({
      eventId: "EVA",
      name: "Appointment",
      rescheduled: true,
      rescheduleUrl: "https://calendly.com/reschedulings/abc"
    });
  });

  it("vagaro: a blank appointment id reads as a null eventId", async () => {
    vi.mocked(getActiveVagaroConnection).mockResolvedValue({ id: "vg" } as never);
    vi.mocked(listVagaroAppointments).mockResolvedValue([
      {
        id: "later",
        startIso: LATER,
        endIso: null,
        createdIso: null,
        updatedIso: null,
        status: "confirmed",
        cancelled: false,
        serviceId: null,
        serviceName: "Later cut",
        customerName: null,
        customerPhone: "+16136067906",
        customerEmail: null
      } as never,
      {
        id: "",
        startIso: FUTURE,
        endIso: null,
        createdIso: null,
        updatedIso: null,
        status: "confirmed",
        cancelled: false,
        serviceId: null,
        serviceName: null,
        customerName: null,
        customerPhone: "+16136067906",
        customerEmail: null
      } as never
    ]);
    const res = await lookupProviderBookingsForAttendee(
      BIZ,
      VAGARO_CONN,
      { phones: ["+16136067906"], email: null },
      {}
    );
    expect(res.ok && res.bookings.map((booking) => booking.eventId)).toEqual([null, "later"]);
    expect(res.ok && res.bookings[0]).toMatchObject({
      provider: "vagaro",
      eventId: null,
      name: null
    });
  });

  it("detail mode treats a listing with no collection as no bookings", async () => {
    const res = await lookupProviderBookingsForAttendee(
      BIZ,
      CALENDLY_CONN,
      { phones: ["+16136067906"], email: null },
      deps({ request: vi.fn(async () => ({ data: null })) as never }),
      { mode: "detail" }
    );
    expect(res).toEqual({ ok: true, bookings: [] });
  });

  it("detail mode falls back to a phone scan when the booking sits under a different email (Dougie Mckay)", async () => {
    // Dougie Mckay, KYP: the run knew his phone and his current email, the
    // Calendly booking carried another address. The email-narrowed listing
    // is empty, so the phone must be the key that finds it.
    const listings: Array<Record<string, string> | undefined> = [];
    const request = vi.fn(
      async (_b: string, _c: unknown, config: { endpoint: string; params?: Record<string, string> }) => {
        if (config.endpoint === "/scheduled_events") {
          listings.push(config.params);
          if (config.params?.invitee_email) return { data: { collection: [] } };
          return {
            data: {
              collection: [
                { uri: "https://api.calendly.com/scheduled_events/EVD", name: "KYP Ads | Free Strategy Call", start_time: FUTURE }
              ]
            }
          };
        }
        return {
          data: {
            collection: [
              {
                status: "active",
                email: "dougie-other@example.com",
                text_reminder_number: "+17782540414"
              }
            ]
          }
        };
      }
    );
    const res = await lookupProviderBookingsForAttendee(
      BIZ,
      CALENDLY_CONN,
      { phones: ["+17782540414"], email: "dougie-current@example.com" },
      deps({ request: request as never }),
      { mode: "detail" }
    );
    expect(res.ok && res.bookings[0]).toMatchObject({ eventId: "EVD", rescheduled: false });
    // One email-narrowed listing, then exactly one un-narrowed listing.
    expect(listings).toHaveLength(2);
    expect(listings[0]?.invitee_email).toBe("dougie-current@example.com");
    expect(listings[1]?.invitee_email).toBeUndefined();
    expect(listings[1]?.count).toBe(String(ATTENDEE_BOOKING_EVENT_SCAN));
  });

  it("detail mode email hit never runs the phone fallback listing", async () => {
    const listings: Array<Record<string, string> | undefined> = [];
    const request = vi.fn(
      async (_b: string, _c: unknown, config: { endpoint: string; params?: Record<string, string> }) => {
        if (config.endpoint === "/scheduled_events") {
          listings.push(config.params);
          return {
            data: {
              collection: [
                { uri: "https://api.calendly.com/scheduled_events/EVA", name: "Call", start_time: FUTURE }
              ]
            }
          };
        }
        return {
          data: {
            collection: [{ status: "active", email: "lead@example.com" }]
          }
        };
      }
    );
    const res = await lookupProviderBookingsForAttendee(
      BIZ,
      CALENDLY_CONN,
      { phones: ["+16136067906"], email: "lead@example.com" },
      deps({ request: request as never }),
      { mode: "detail" }
    );
    expect(res.ok && res.bookings[0]).toMatchObject({ eventId: "EVA" });
    expect(listings).toHaveLength(1);
  });

  it("detail mode phone fallback refuses when the un-narrowed listing refuses", async () => {
    const request = vi.fn(
      async (_b: string, _c: unknown, config: { endpoint: string; params?: Record<string, string> }) => {
        if (config.endpoint === "/scheduled_events") {
          if (config.params?.invitee_email) return { data: { collection: [] } };
          return null;
        }
        return { data: { collection: [] } };
      }
    );
    const res = await lookupProviderBookingsForAttendee(
      BIZ,
      CALENDLY_CONN,
      { phones: ["+17782540414"], email: "dougie-current@example.com" },
      deps({ request: request as never }),
      { mode: "detail" }
    );
    expect(res).toEqual({ ok: false, reason: "refused" });
  });

  it("detail mode skips the phone fallback when no phone is known", async () => {
    const listings: Array<Record<string, string> | undefined> = [];
    const request = vi.fn(
      async (_b: string, _c: unknown, config: { endpoint: string; params?: Record<string, string> }) => {
        if (config.endpoint === "/scheduled_events") {
          listings.push(config.params);
          return { data: { collection: [] } };
        }
        return { data: { collection: [] } };
      }
    );
    const res = await lookupProviderBookingsForAttendee(
      BIZ,
      CALENDLY_CONN,
      { phones: [], email: "lead@example.com" },
      deps({ request: request as never }),
      { mode: "detail" }
    );
    expect(res).toEqual({ ok: true, bookings: [] });
    expect(listings).toHaveLength(1);
  });
});

describe("findUpcomingBookingsForAttendee", () => {
  const LEDGER_CLAIM = {
    id: "claim-1",
    eventId: "AAMk-ledger",
    startAt: "2026-07-22 13:00:00+00",
    zoomMeetingId: null
  };

  it("reports the ledger's soonest upcoming claim (exact attendee key first)", async () => {
    const d = deps({ findLedgerClaim: vi.fn().mockResolvedValue(LEDGER_CLAIM) });
    const out = await findUpcomingBookingsForAttendee(
      BIZ,
      { phones: ["+16136067906"], email: null, name: "shabir" },
      d
    );
    expect(out).toEqual([
      {
        provider: "ledger",
        source: "platform",
        eventId: "AAMk-ledger",
        startIso: "2026-07-22T13:00:00.000Z",
        name: null,
        rescheduled: false
      }
    ]);
    expect(d.findLedgerClaim).toHaveBeenCalledWith(BIZ, "phone:+16136067906");
    expect(d.findLedgerClaimByPhone).not.toHaveBeenCalled();
  });

  it("falls back to the phone-tolerant ledger lookup when the exact key misses", async () => {
    const d = deps({ findLedgerClaimByPhone: vi.fn().mockResolvedValue(LEDGER_CLAIM) });
    const out = await findUpcomingBookingsForAttendee(BIZ, { phones: ["+16136067906"], email: null }, d);
    expect(out).toHaveLength(1);
    expect(d.findLedgerClaimByPhone).toHaveBeenCalledWith(BIZ, "+16136067906");
  });

  it("skips the phone-tolerant fallback for a phoneless attendee", async () => {
    const d = deps({ resolveConnection: vi.fn().mockResolvedValue(null) });
    const out = await findUpcomingBookingsForAttendee(BIZ, { phones: [], email: "a@b.c" }, d);
    expect(out).toEqual([]);
    expect(d.findLedgerClaimByPhone).not.toHaveBeenCalled();
  });

  it("merges provider bookings after the ledger, de-duplicated by event id, sorted soonest-first", async () => {
    const request = vi.fn().mockResolvedValue({
      data: {
        collection: [
          // Same event the ledger already holds → deduped.
          { uri: "https://api.calendly.com/scheduled_events/AAMk-ledger", start_time: FUTURE },
          { uri: "https://api.calendly.com/scheduled_events/EV-other", start_time: LATER }
        ]
      }
    });
    const d = deps({
      findLedgerClaim: vi.fn().mockResolvedValue({ ...LEDGER_CLAIM, startAt: LATER }),
      request
    });
    const out = await findUpcomingBookingsForAttendee(BIZ, { phones: [], email: "a@b.c" }, d, {
      mode: "detail"
    });
    // Detail mode returns at most one booking; the email-narrowed listing's
    // first event shares the ledger claim's id, so only the ledger row and
    // no duplicate survive. (The detail invitee fetch is refused → the
    // match scan answers empty; existence mode below exercises the merge.)
    expect(out.map((b) => b.eventId)).toEqual(["AAMk-ledger"]);

    const existenceOut = await findUpcomingBookingsForAttendee(
      BIZ,
      { phones: [], email: "a@b.c" },
      deps({
        findLedgerClaim: vi.fn().mockResolvedValue({ ...LEDGER_CLAIM, startAt: LATER }),
        request: vi.fn().mockResolvedValue({
          data: {
            collection: [
              { uri: "https://api.calendly.com/scheduled_events/EV-soon", start_time: FUTURE }
            ]
          }
        })
      }),
      { mode: "existence" }
    );
    expect(existenceOut.map((b) => [b.eventId, b.provider])).toEqual([
      ["EV-soon", "calendly"],
      ["AAMk-ledger", "ledger"]
    ]);
  });

  it("dedupes an existence-mode provider hit that matches the ledger claim's event", async () => {
    const d = deps({
      findLedgerClaim: vi.fn().mockResolvedValue({ ...LEDGER_CLAIM, eventId: "EV9" }),
      request: vi.fn().mockResolvedValue({
        data: { collection: [{ uri: "https://api.calendly.com/scheduled_events/EV9" }] }
      })
    });
    const out = await findUpcomingBookingsForAttendee(BIZ, { phones: [], email: "a@b.c" }, d);
    expect(out).toHaveLength(1);
    expect(out[0].provider).toBe("ledger");
  });

  it("sorts a provider hit without a start after known-time bookings", async () => {
    // The existence email fast path can answer without a start_time; that
    // booking must sort AFTER the ledger's known-time claim.
    const d = deps({
      findLedgerClaim: vi.fn().mockResolvedValue(LEDGER_CLAIM),
      request: vi.fn().mockResolvedValue({ data: { collection: [{ uri: "EV-nostart" }] } })
    });
    const out = await findUpcomingBookingsForAttendee(BIZ, { phones: [], email: "a@b.c" }, d);
    expect(out.map((b) => b.eventId)).toEqual(["AAMk-ledger", "EV-nostart"]);
    expect(out[1].startIso).toBe("");
  });

  it("keeps the ledger answer when the provider lookup refuses", async () => {
    const d = deps({
      findLedgerClaim: vi.fn().mockResolvedValue(LEDGER_CLAIM),
      getCachedUserUri: vi.fn().mockResolvedValue(null),
      request: vi.fn().mockResolvedValue(null) // /users/me refused
    });
    const out = await findUpcomingBookingsForAttendee(BIZ, { phones: ["+16136067906"], email: null }, d);
    expect(out.map((b) => b.provider)).toEqual(["ledger"]);
  });

  it("fails open (with a warning) when the provider lookup throws, Error and string shapes", async () => {
    const d = deps({
      findLedgerClaim: vi.fn().mockResolvedValue(LEDGER_CLAIM),
      resolveConnection: vi.fn().mockResolvedValue(VAGARO_CONN),
      getVagaroConnection: vi.fn().mockResolvedValue({ id: "vg" } as never),
      listAppointments: vi.fn().mockRejectedValue(new Error("vagaro down"))
    });
    const out = await findUpcomingBookingsForAttendee(BIZ, { phones: ["+16136067906"], email: null }, d);
    expect(out.map((b) => b.provider)).toEqual(["ledger"]);
    expect(logger.warn).toHaveBeenCalledWith(
      "attendee bookings: provider lookup failed (fail-open)",
      expect.objectContaining({ businessId: BIZ, error: "vagaro down" })
    );

    const d2 = deps({
      resolveConnection: vi.fn().mockRejectedValue("resolve string sad")
    });
    expect(await findUpcomingBookingsForAttendee(BIZ, { phones: [], email: "a@b.c" }, d2)).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      "attendee bookings: provider lookup failed (fail-open)",
      expect.objectContaining({ error: "resolve string sad" })
    );
  });

  it("uses the production ledger reads and connection resolver when none are injected", async () => {
    vi.mocked(findUpcomingBookingClaim).mockResolvedValue(null);
    vi.mocked(findUpcomingBookingClaimByPhone).mockResolvedValue(null);
    vi.mocked(resolveCalendarConnection).mockResolvedValue(null);
    const out = await findUpcomingBookingsForAttendee(BIZ, { phones: ["+16136067906"], email: null });
    expect(out).toEqual([]);
    expect(findUpcomingBookingClaim).toHaveBeenCalledWith(BIZ, "phone:+16136067906");
    expect(findUpcomingBookingClaimByPhone).toHaveBeenCalledWith(BIZ, "+16136067906");
    expect(resolveCalendarConnection).toHaveBeenCalledWith(BIZ);
  });
});

describe("Cal.com adapter", () => {
  const CAL = { provider: "cal" as const, providerConfigKey: "cal", connectionId: "c1" };
  const booking = {
    eventId: "bk_1",
    startIso: "2027-06-01T15:00:00.000Z",
    name: "Intro" as string | null,
    customerEmail: "a@b.co",
    customerPhone: null as string | null
  };

  it("keeps the attendee's row and maps a refused lookup", async () => {
    const list = vi.fn().mockResolvedValue({
      ok: true,
      bookings: [{ ...booking, eventId: "other", customerEmail: "nope@b.co", name: null }, booking]
    });
    const kept = await lookupProviderBookingsForAttendee(
      BIZ,
      CAL,
      { phones: [], email: "a@b.co" },
      { listCalUpcoming: list }
    );
    expect(kept).toEqual({
      ok: true,
      bookings: [expect.objectContaining({ provider: "cal", eventId: "bk_1", source: "external", rescheduled: false })]
    });
    await expect(
      lookupProviderBookingsForAttendee(
        BIZ,
        CAL,
        { phones: [], email: "a@b.co" },
        { listCalUpcoming: vi.fn().mockResolvedValue({ ok: false, reason: "not_connected" }) }
      )
    ).resolves.toEqual({ ok: false, reason: "not_connected" });
    await expect(
      lookupProviderBookingsForAttendee(
        BIZ,
        CAL,
        { phones: [], email: "a@b.co" },
        { listCalUpcoming: vi.fn().mockResolvedValue({ ok: false, reason: "refused" }) }
      )
    ).resolves.toEqual({ ok: false, reason: "refused" });
    vi.mocked(listCalUpcomingForAttendee).mockResolvedValue({ ok: true, bookings: [] });
    await expect(
      lookupProviderBookingsForAttendee(BIZ, CAL, { phones: [], email: "a@b.co" })
    ).resolves.toEqual({ ok: true, bookings: [] });
    expect(listCalUpcomingForAttendee).toHaveBeenCalled();
  });
});

describe("matchers", () => {
  const ids = { phones: ["+16136067906"], email: "shabir@x.com" };

  it("calendlyInviteeMatchesAttendee: canceled invitees never match; email and tolerant phone do", () => {
    expect(
      calendlyInviteeMatchesAttendee(
        { status: "canceled", text_reminder_number: "+16136067906" },
        ids
      )
    ).toBe(false);
    expect(calendlyInviteeMatchesAttendee({ email: "SHABIR@x.com" }, ids)).toBe(true);
    expect(calendlyInviteeMatchesAttendee({ text_reminder_number: "613-606-7906" }, ids)).toBe(true);
    expect(calendlyInviteeMatchesAttendee({}, ids)).toBe(false);
    expect(
      calendlyInviteeMatchesAttendee(
        { text_reminder_number: "613-606-7906" },
        { phones: ["+"], email: null }
      )
    ).toBe(false);
  });

  it("vagaroAppointmentMatchesAttendee mirrors the invitee matcher", () => {
    expect(
      vagaroAppointmentMatchesAttendee({ customerEmail: "shabir@x.com", customerPhone: null }, ids)
    ).toBe(true);
    expect(
      vagaroAppointmentMatchesAttendee({ customerEmail: null, customerPhone: "6136067906" }, ids)
    ).toBe(true);
    expect(vagaroAppointmentMatchesAttendee({}, ids)).toBe(false);
  });
});

describe("workspace attendee adapters", () => {
  const hit = {
    id: "g-1",
    title: "Intro",
    start: "2026-10-16T17:00:00.000Z",
    end: "2026-10-16T17:30:00.000Z",
    allDay: false,
    attendees: [{ name: "Lead", email: "lead@example.com" }],
    calendar: { provider: "google" as const, label: "Google", ref: "workspace:g" }
  };

  it("maps Google, Microsoft, and CalDAV events, and refuses an empty failed read", async () => {
    await expect(
      lookupProviderBookingsForAttendee(BIZ, {
        provider: "google",
        providerConfigKey: "google",
        connectionId: "g-1"
      }, { phones: [], email: null })
    ).resolves.toEqual({ ok: true, bookings: [] });

    vi.mocked(searchOneReadConnection).mockResolvedValueOnce({
      events: [hit, { ...hit, id: "g-2", title: "" }],
      incomplete: true, unreadable: false
    });
    const google = await lookupProviderBookingsForAttendee(
      BIZ,
      { provider: "google", providerConfigKey: "google", connectionId: "g-1" },
      { phones: [], email: "Lead@Example.com" }
    );
    expect(google).toEqual({
      ok: true,
      bookings: [
        {
          provider: "google",
          source: "external",
          eventId: "g-1",
          startIso: hit.start,
          name: "Intro",
          rescheduled: false
        },
        {
          provider: "google",
          source: "external",
          eventId: "g-2",
          startIso: hit.start,
          name: null,
          rescheduled: false
        }
      ]
    });

    vi.mocked(searchOneReadConnection).mockResolvedValueOnce({ events: [], incomplete: true, unreadable: false });
    await expect(
      lookupProviderBookingsForAttendee(
        BIZ,
        { provider: "microsoft", providerConfigKey: "outlook", connectionId: "m-1" },
        { phones: [], email: "lead@example.com" }
      )
    ).resolves.toEqual({ ok: false, reason: "refused" });

    vi.mocked(searchOneReadConnection).mockResolvedValueOnce({
      events: [{ ...hit, id: "g-nostart", start: null, title: "Open" }],
      incomplete: false, unreadable: false
    });
    const noStart = await lookupProviderBookingsForAttendee(
      BIZ,
      { provider: "google", providerConfigKey: "google", connectionId: "g-1" },
      { phones: [], email: "lead@example.com" }
    );
    expect(noStart.ok && noStart.bookings[0]).toMatchObject({
      eventId: "g-nostart",
      startIso: "",
      name: "Open"
    });

    vi.mocked(searchOneReadConnection).mockResolvedValueOnce({
      events: [{ ...hit, calendar: { ...hit.calendar, provider: "caldav" } }],
      incomplete: false, unreadable: false
    });
    const caldav = await lookupProviderBookingsForAttendee(
      BIZ,
      { provider: "caldav", providerConfigKey: "caldav-direct", connectionId: "c-1" },
      { phones: ["+15551230000"], email: "lead@example.com" }
    );
    expect(caldav.ok).toBe(true);
    if (caldav.ok) expect(caldav.bookings[0].provider).toBe("caldav");
  });

  it("merges a workspace hit into the duplicate guard and fails open when the search throws", async () => {
    const searchReadCalendars = vi.fn(async () => ({
      events: [
        hit,
        { ...hit, id: "evt-existing", title: "Dup" }
      ],
      incomplete: false, unreadable: false
    }));
    const out = await findUpcomingBookingsForAttendee(
      BIZ,
      { phones: [], email: "lead@example.com" },
      {
        findLedgerClaim: vi.fn(async () => ({
          id: "claim-1",
          eventId: "evt-existing",
          startAt: "2026-10-20 15:00:00+00",
          zoomMeetingId: null
        })),
        findLedgerClaimByPhone: vi.fn(async () => null),
        resolveConnection: vi.fn(async () => null),
        searchReadCalendars
      }
    );
    expect(out.map((row) => row.eventId)).toEqual(["g-1", "evt-existing"]);

    const throwing = vi.fn(async () => {
      throw new Error("search down");
    });
    await expect(
      findUpcomingBookingsForAttendee(
        BIZ,
        { phones: [], email: "lead@example.com" },
        {
          findLedgerClaim: vi.fn(async () => null),
          findLedgerClaimByPhone: vi.fn(async () => null),
          resolveConnection: vi.fn(async () => null),
          searchReadCalendars: throwing
        }
      )
    ).resolves.toEqual([]);

    const stringThrow = vi.fn(async () => {
      throw "search string";
    });
    await expect(
      findUpcomingBookingsForAttendee(
        BIZ,
        { phones: [], email: "lead@example.com" },
        {
          findLedgerClaim: vi.fn(async () => null),
          findLedgerClaimByPhone: vi.fn(async () => null),
          resolveConnection: vi.fn(async () => null),
          searchReadCalendars: stringThrow
        }
      )
    ).resolves.toEqual([]);
  });

  it("finds a phone-only texter's calendar-origin booking in the workspace search", async () => {
    // Tony Buzinski, Nov 3 2026: SMS texter, no email on file, appointment
    // created on the calendar (no ledger row). The workspace search is the
    // only layer that can see it, matched on the phone digits in the event.
    const tonyHit = {
      id: "91c2df52-4d39-4024-91dd-733c4f4a3225",
      title: "Intro call with Tony Buzinski",
      start: "2026-11-03T16:30:00.000Z",
      end: "2026-11-03T17:00:00.000Z",
      allDay: false,
      attendees: [{ name: "Tony Buzinski", email: null }],
      description: "Call Tony at +15555550142",
      location: "",
      calendar: { provider: "google" as const, label: "Google", ref: "workspace:g" }
    };
    const searchReadCalendars = vi.fn(async () => ({
      events: [tonyHit],
      incomplete: false,
      unreadable: false
    }));
    const out = await findUpcomingBookingsForAttendee(
      BIZ,
      { phones: ["+15555550142"], email: null },
      {
        findLedgerClaim: vi.fn(async () => null),
        findLedgerClaimByPhone: vi.fn(async () => null),
        resolveConnection: vi.fn(async () => null),
        searchReadCalendars
      }
    );
    expect(searchReadCalendars).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ phone: ["+15555550142"], days: 30 })
    );
    expect(out).toEqual([
      expect.objectContaining({
        provider: "google",
        source: "external",
        eventId: "91c2df52-4d39-4024-91dd-733c4f4a3225",
        startIso: "2026-11-03T16:30:00.000Z"
      })
    ]);
  });

  it("does not pass a display name to the workspace search", async () => {
    // cursor/bugbot workspace-search-matches-on-display-name: the step-3
    // search used to receive the lead's display name, so an unrelated
    // event titled with that name counted as the lead's booking.
    // AttendeeIdentifiers.name is a ledger fallback key only and must
    // never match provider data; phone digits and email identify the
    // caller here. The Tony hit above still matches on the phone digits
    // in the event text.
    const searchReadCalendars = vi.fn(async () => ({
      events: [],
      incomplete: false,
      unreadable: false
    }));
    await findUpcomingBookingsForAttendee(
      BIZ,
      { phones: ["+15555550142"], email: null, name: "Tony Buzinski" },
      {
        findLedgerClaim: vi.fn(async () => null),
        findLedgerClaimByPhone: vi.fn(async () => null),
        resolveConnection: vi.fn(async () => null),
        searchReadCalendars
      }
    );
    expect(searchReadCalendars).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ email: null, phone: ["+15555550142"], days: 30 })
    );
    const calls = searchReadCalendars.mock.calls as unknown as Array<
      [string, Record<string, unknown>]
    >;
    expect("name" in calls[0][1]).toBe(false);
  });

  it("skips the workspace search entirely when no email or phone identifies the caller", async () => {
    const searchReadCalendars = vi.fn(async () => ({
      events: [],
      incomplete: false,
      unreadable: false
    }));
    const out = await findUpcomingBookingsForAttendee(
      BIZ,
      { phones: [], email: null },
      {
        findLedgerClaim: vi.fn(async () => null),
        findLedgerClaimByPhone: vi.fn(async () => null),
        resolveConnection: vi.fn(async () => null),
        searchReadCalendars
      }
    );
    expect(out).toEqual([]);
    expect(searchReadCalendars).not.toHaveBeenCalled();
  });
});
