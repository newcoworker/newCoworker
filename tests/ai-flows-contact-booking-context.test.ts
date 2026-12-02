/**
 * Contact booking context (src/lib/ai-flows/contact-booking-context.ts): the
 * SMS agent's "booking status" line, connection gating, contact-identifier
 * resolution, the active/canceled Calendly scans (email-narrowed, capped,
 * fail-open), the Vagaro and Acuity arms, the rescheduled/canceled
 * classification, and line wording.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));
vi.mock("@/lib/supabase/server", () => ({ createSupabaseServiceClient: vi.fn() }));
vi.mock("@/lib/workspace/proxy", () => ({ workspaceProxyForBusiness: vi.fn() }));
vi.mock("@/lib/voice-tools/connections", () => ({
  resolveCalendarConnection: vi.fn(),
  // Empty by default. Callers that still need a Calendly account pass
  // listConnections in deps: a rejected primary is not reused.
  listCalendlyCalendarConnections: vi.fn(async () => []),
  isWorkspaceCalendarProvider: (p: string) => p === "google" || p === "microsoft",
  CALENDLY_DIRECT_KEY: "calendly-direct"
}));
vi.mock("@/lib/calendar-tools/calendly", () => ({ calendlyRequest: vi.fn() }));
vi.mock("@/lib/db/calendly-connections", () => ({
  getCalendlyConnectionUserUriById: vi.fn(),
  setCalendlyConnectionUserUri: vi.fn()
}));
vi.mock("@/lib/db/system-logs", () => ({ recordSystemLog: vi.fn() }));
vi.mock("@/lib/db/contact-emails", () => ({ findContactsByEmails: vi.fn() }));
vi.mock("@/lib/calendly/webhook-subscriptions", () => ({
  ensureCalendlyWebhookSubscription: vi.fn()
}));
vi.mock("@/lib/ai-flows/db", () => ({ enqueueAiFlowRun: vi.fn() }));
vi.mock("@/lib/calendar-tools/shared-calendar", () => ({ getSharedCalendar: vi.fn() }));
vi.mock("@/lib/db/vagaro-connections", () => ({ getActiveVagaroConnection: vi.fn() }));
vi.mock("@/lib/vagaro/client", () => ({ listVagaroAppointments: vi.fn() }));
vi.mock("@/lib/db/acuity-connections", () => ({ getActiveAcuityConnection: vi.fn() }));

import {
  BOOKING_CONTEXT_INVITEE_FETCH_CAP,
  acuityAppointmentMatchesContact,
  bookingContextLine,
  contactBookingContextForPhone,
  contactIdentifiers,
  inviteeMatchesContact,
  vagaroAppointmentMatchesContact,
  type ContactBookingContextDeps
} from "@/lib/ai-flows/contact-booking-context";
import { resolveCalendarConnection } from "@/lib/voice-tools/connections";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logger";

const BIZ = "11111111-1111-4111-8111-111111111111";
const PHONE = "+17808039935";
const CONN = {
  provider: "calendly" as const,
  providerConfigKey: "calendly-direct",
  connectionId: "cx-1"
};
const USER_URI = "https://api.calendly.com/users/U1";
const FUTURE = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
const PAST = new Date(Date.now() - 60 * 60_000).toISOString();

type QueuedResult = { data?: unknown; error?: { message: string } | null };

/** Minimal chainable contacts fake (same shape as the precheck suite's). */
function fakeDb(rows: QueuedResult[], opts: { throwOn?: boolean } = {}) {
  return {
    from() {
      const chain: Record<string, (...args: unknown[]) => unknown> = {};
      for (const m of ["select", "eq", "or", "limit"]) chain[m] = () => chain;
      chain.maybeSingle = () => {
        // Thrown as a bare string so the String(err) logging arm is covered.
        if (opts.throwOn) throw "contacts exploded";
        const r = rows.shift() ?? { data: null, error: null };
        return Promise.resolve({ data: r.data ?? null, error: r.error ?? null });
      };
      return chain;
    }
  } as never;
}

const CONTACT_ROW = {
  data: {
    customer_e164: PHONE,
    alias_e164s: ["+15145550000"],
    email: " Tim@TrustYourTalent.CA "
  }
};

function deps(overrides: Partial<ContactBookingContextDeps> = {}): ContactBookingContextDeps {
  return {
    request: vi.fn().mockResolvedValue(null),
    resolveConnection: vi.fn().mockResolvedValue(CONN),
    listConnections: vi.fn().mockResolvedValue([CONN]),
    getCachedUserUri: vi.fn().mockResolvedValue(USER_URI),
    persistUserUri: vi.fn().mockResolvedValue(undefined),
    ...overrides
  };
}

type Cfg = { endpoint: string; params?: Record<string, string> };

/**
 * A Calendly transport answering the events listing per status and each
 * event's invitees. `events` maps status → listing collection; `invitees`
 * maps event uuid → invitee collection (undefined = refuse that fetch).
 */
function calendlyFake(
  events: Partial<Record<"active" | "canceled", unknown[]>>,
  invitees: Record<string, unknown[] | undefined> = {}
) {
  return vi.fn(async (_b: string, _c: unknown, config: Cfg) => {
    if (config.endpoint === "/scheduled_events") {
      const status = config.params?.status as "active" | "canceled";
      return { data: { collection: events[status] ?? [] } };
    }
    const m = config.endpoint.match(/^\/scheduled_events\/(.+)\/invitees$/);
    if (m) {
      const list = invitees[decodeURIComponent(m[1])];
      if (list === undefined) return null; // refused fetch → fail open
      return { data: { collection: list } };
    }
    throw new Error(`unexpected endpoint ${config.endpoint}`);
  });
}

const event = (uuid: string, startIso: string, name?: string) => ({
  uri: `https://api.calendly.com/scheduled_events/${uuid}`,
  start_time: startIso,
  ...(name !== undefined ? { name } : {})
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("contactIdentifiers", () => {
  it("unions the seed phone with the contact row's numbers and lowercases the email", async () => {
    const out = await contactIdentifiers(fakeDb([CONTACT_ROW]), BIZ, PHONE);
    expect(out.phoneDigits).toEqual(["17808039935", "15145550000"]);
    expect(out.email).toBe("tim@trustyourtalent.ca");
  });

  it("degrades to phone-only on a contacts read error (and on a thrown read)", async () => {
    const errored = await contactIdentifiers(
      fakeDb([{ error: { message: "boom" } }]),
      BIZ,
      PHONE
    );
    expect(errored).toEqual({ phoneDigits: ["17808039935"], email: null });
    const thrown = await contactIdentifiers(fakeDb([], { throwOn: true }), BIZ, PHONE);
    expect(thrown).toEqual({ phoneDigits: ["17808039935"], email: null });
    expect(vi.mocked(logger.warn)).toHaveBeenCalledTimes(2);
  });

  it("ignores a contact email without an @ and blank alias numbers", async () => {
    const out = await contactIdentifiers(
      fakeDb([{ data: { customer_e164: "", alias_e164s: [""], email: "none" } }]),
      BIZ,
      PHONE
    );
    expect(out).toEqual({ phoneDigits: ["17808039935"], email: null });
  });
});

describe("inviteeMatchesContact", () => {
  const ids = { phoneDigits: ["17808039935"], email: "tim@trustyourtalent.ca" };

  it("matches by email case-insensitively", () => {
    expect(inviteeMatchesContact({ email: "TIM@trustyourtalent.ca" }, ids)).toBe(true);
  });

  it("matches the SMS-reminder phone country-code-tolerantly", () => {
    expect(inviteeMatchesContact({ text_reminder_number: "(780) 803-9935" }, ids)).toBe(true);
  });

  it("no identifiers on the invitee → no match", () => {
    expect(inviteeMatchesContact({}, ids)).toBe(false);
    expect(inviteeMatchesContact({ email: "other@x.com" }, ids)).toBe(false);
  });
});

describe("bookingContextLine", () => {
  const ev = { name: "Free Strategy Call", startIso: "2026-07-23T18:00:00Z" };

  it("renders the start business-local WITH a named timezone, never a raw UTC ISO (KYP/Ayanna Jul 20 2026)", () => {
    // A raw "2026-07-23T18:00:00Z" invites the model to misconvert silently;
    // timezone-less times are the defect class that no-showed Ayanna.
    expect(bookingContextLine("booked", ev, { timezone: "America/Toronto" })).toBe(
      'This contact has an upcoming booking: "Free Strategy Call" starting Thu, Jul 23, 2026, 2:00 PM EDT.'
    );
    // No timezone on file → honest UTC labeling, still never a bare ISO.
    expect(bookingContextLine("booked", ev)).toBe(
      'This contact has an upcoming booking: "Free Strategy Call" starting Thu, Jul 23, 2026, 6:00 PM UTC.'
    );
    expect(bookingContextLine("booked", ev, { timezone: "  " })).toContain("6:00 PM UTC");
    // An unrecognized timezone string falls back to the raw ISO rather than throwing.
    expect(bookingContextLine("booked", ev, { timezone: "Mars/Olympus" })).toContain(ev.startIso);
  });

  it("booked / rescheduled / canceled / rescheduled-away wordings", () => {
    expect(bookingContextLine("rescheduled", ev, { timezone: "America/Toronto" })).toContain(
      "they RESCHEDULED it"
    );
    expect(bookingContextLine("canceled", ev)).toContain("CANCELED");
    expect(bookingContextLine("canceled", ev)).toContain("has not rebooked");
    expect(bookingContextLine("canceled", ev, { rescheduledAway: true })).toContain(
      "rescheduled their"
    );
  });

  it("appends the booking reschedule link on an active booking and not on a cancel", () => {
    const url = "https://calendly.com/reschedulings/1d896eae-e5a9-4f53-a1a6-e50bfa4bb98d";
    expect(bookingContextLine("booked", ev, { rescheduleUrl: url })).toContain(
      `Reschedule link for this booking: ${url}`
    );
    expect(bookingContextLine("rescheduled", ev, { rescheduleUrl: `  ${url}  ` })).toContain(url);
    expect(bookingContextLine("canceled", ev, { rescheduleUrl: url })).not.toContain(url);
    expect(bookingContextLine("booked", ev, { rescheduleUrl: "   " })).not.toContain("Reschedule link");
  });
});

describe("contactBookingContextForPhone", () => {
  it("answers unknown for an absent connection, default deps path", async () => {
    // Brief 5: a tenant with no calendar connection at all cannot be
    // determined, so the guard must fail open instead of reading "none"
    // as a known no-booking and refusing the reply.
    vi.mocked(resolveCalendarConnection).mockResolvedValue(null);
    expect(await contactBookingContextForPhone(BIZ, PHONE)).toEqual({
      status: "unknown",
      line: null
    });
  });

  it.each(["google", "microsoft", "caldav"] as const)(
    "answers unsupported for a %s connection: the lookup never runs, so no booking state is known",
    async (provider) => {
      // Brief 4, fix 1: a workspace-provider tenant's booking state is
      // unknowable to this lookup (its bookings are platform-created and
      // reachable through the calendar tools, not this scan), so the
      // status must not read as "no booking". The guard maps
      // "unsupported" to undefined and fails open.
      vi.mocked(resolveCalendarConnection).mockResolvedValue({
        provider,
        providerConfigKey: provider,
        connectionId: `cx-${provider}`
      } as never);
      expect(await contactBookingContextForPhone(BIZ, PHONE)).toEqual({
        status: "unsupported",
        line: null
      });
    }
  );

  it("answers unknown when the texter yields no identifiers at all", async () => {
    // Brief 5: with no phone digits and no email the lookup cannot run,
    // so the state is undetermined, not a known no-booking.
    const d = deps();
    const out = await contactBookingContextForPhone(BIZ, "+", d, fakeDb([{ data: null }]));
    expect(out.status).toBe("unknown");
    expect(d.request).not.toHaveBeenCalled();
  });

  it("answers unknown when the user URI cannot be resolved", async () => {
    // Brief 5: the Calendly scan never runs for this account, so nothing
    // is known about its bookings.
    const d = deps({ getCachedUserUri: vi.fn().mockResolvedValue(null) });
    const out = await contactBookingContextForPhone(BIZ, PHONE, d, fakeDb([CONTACT_ROW]));
    expect(out.status).toBe("unknown");
  });

  it("does not fall back to the rejected primary when the active Calendly list is empty", async () => {
    // Brief 5: an empty list means no Calendly scan ran this turn, so the
    // state is unknown, not a known no-booking.
    const d = deps({ listConnections: vi.fn().mockResolvedValue([]) });
    const out = await contactBookingContextForPhone(BIZ, PHONE, d, fakeDb([CONTACT_ROW]));
    expect(out.status).toBe("unknown");
    expect(d.request).not.toHaveBeenCalled();
  });

  it("multi-account: an ACTIVE booking on the second account beats a canceled one on the first", async () => {
    const CONN_LIZ = {
      provider: "calendly" as const,
      providerConfigKey: "calendly-direct",
      connectionId: "cx-liz"
    };
    const request = vi.fn(async (_b: string, conn: { connectionId: string }, config: Cfg) => {
      if (config.endpoint === "/scheduled_events") {
        const status = config.params?.status;
        if (conn.connectionId === "cx-liz") {
          // Liz's account holds the live booking.
          return {
            data: {
              collection:
                status === "active" ? [event("EV-LIZ", FUTURE, "VFM Strategy Call")] : []
            }
          };
        }
        // James's account: nothing active, one canceled.
        return {
          data: { collection: status === "canceled" ? [event("EV-OLD", FUTURE, "Old")] : [] }
        };
      }
      const m = config.endpoint.match(/^\/scheduled_events\/(.+)\/invitees$/);
      if (m) {
        return {
          data: {
            collection: [
              decodeURIComponent(m[1]) === "EV-OLD"
                ? { status: "canceled", email: "tim@trustyourtalent.ca" }
                : { status: "active", email: "tim@trustyourtalent.ca" }
            ]
          }
        };
      }
      throw new Error(`unexpected endpoint ${config.endpoint}`);
    });
    const out = await contactBookingContextForPhone(
      BIZ,
      PHONE,
      deps({
        request: request as never,
        listConnections: vi.fn().mockResolvedValue([CONN, CONN_LIZ]),
        getCachedUserUri: vi.fn().mockResolvedValue(USER_URI)
      }),
      fakeDb([CONTACT_ROW]),
      "America/Toronto"
    );
    expect(out.status).toBe("booked");
    expect(out.line).toContain('"VFM Strategy Call"');
  });

  it("multi-account: only the FIRST canceled match is kept (later accounts skip the scan)", async () => {
    const CONN_LIZ = {
      provider: "calendly" as const,
      providerConfigKey: "calendly-direct",
      connectionId: "cx-liz"
    };
    const canceledScans: string[] = [];
    const request = vi.fn(async (_b: string, conn: { connectionId: string }, config: Cfg) => {
      if (config.endpoint === "/scheduled_events") {
        if (config.params?.status === "canceled") {
          canceledScans.push(conn.connectionId);
          return { data: { collection: [event("EV-OLD", FUTURE, "Old Call")] } };
        }
        return { data: { collection: [] } };
      }
      const m = config.endpoint.match(/^\/scheduled_events\/(.+)\/invitees$/);
      if (m) {
        return {
          data: { collection: [{ status: "canceled", email: "tim@trustyourtalent.ca" }] }
        };
      }
      throw new Error(`unexpected endpoint ${config.endpoint}`);
    });
    const out = await contactBookingContextForPhone(
      BIZ,
      PHONE,
      deps({
        request: request as never,
        listConnections: vi.fn().mockResolvedValue([CONN, CONN_LIZ]),
        getCachedUserUri: vi.fn().mockResolvedValue(USER_URI)
      }),
      fakeDb([CONTACT_ROW]),
      "America/Toronto"
    );
    expect(out.status).toBe("canceled");
    // Liz's account never paid a canceled scan: the answer was already held.
    expect(canceledScans).toEqual([CONN.connectionId]);
  });

  it("reports an upcoming active booking as booked (email-narrowed listing, business-local time)", async () => {
    const request = calendlyFake(
      { active: [event("EV1", FUTURE, "Free Strategy Call")] },
      { EV1: [{ status: "active", email: "tim@trustyourtalent.ca" }] }
    );
    const out = await contactBookingContextForPhone(
      BIZ,
      PHONE,
      deps({ request }),
      fakeDb([CONTACT_ROW]),
      "America/Toronto"
    );
    expect(out.status).toBe("booked");
    expect(out.line).toContain('"Free Strategy Call"');
    // Business-local rendering with a named timezone, never the raw ISO.
    expect(out.line).not.toContain(FUTURE);
    expect(out.line).toMatch(
      /starting [A-Z][a-z]{2}, [A-Z][a-z]{2} \d{1,2}, \d{4}, \d{1,2}:\d{2} (AM|PM) E[DS]T\.$/
    );
    // The listing was narrowed by the contact's email, and its window floors
    // at NOW, a past-start active event must never shadow the upcoming slot.
    const listCall = request.mock.calls.find(
      (c) => (c[2] as Cfg).endpoint === "/scheduled_events"
    );
    expect((listCall?.[2] as Cfg).params?.invitee_email).toBe("tim@trustyourtalent.ca");
    const minStart = Date.parse((listCall?.[2] as Cfg).params?.min_start_time ?? "");
    expect(Math.abs(minStart - Date.now())).toBeLessThan(60_000);
  });

  it("carries the invitee's Calendly reschedule url onto the preamble line", async () => {
    const url = "https://calendly.com/reschedulings/1d896eae-e5a9-4f53-a1a6-e50bfa4bb98d";
    const request = calendlyFake(
      { active: [event("EV1", FUTURE, "Free Strategy Call")] },
      { EV1: [{ status: "active", email: "tim@trustyourtalent.ca", reschedule_url: ` ${url} ` }] }
    );
    const out = await contactBookingContextForPhone(
      BIZ,
      PHONE,
      deps({ request }),
      fakeDb([CONTACT_ROW]),
      "America/Toronto"
    );
    expect(out.status).toBe("booked");
    expect(out.rescheduleUrl).toBe(url);
    expect(out.line).toContain(`Reschedule link for this booking: ${url}`);
  });

  it("reports a replacement slot (old_invitee) as rescheduled", async () => {
    const request = calendlyFake(
      { active: [event("EV1", FUTURE)] },
      {
        EV1: [
          {
            status: "active",
            text_reminder_number: "780-803-9935",
            old_invitee: "https://api.calendly.com/scheduled_events/OLD/invitees/I0"
          }
        ]
      }
    );
    const out = await contactBookingContextForPhone(
      BIZ,
      PHONE,
      deps({ request }),
      // No contact row → phone-only matching (also covers the null-row path).
      fakeDb([{ data: null }])
    );
    expect(out.status).toBe("rescheduled");
    // Default event name when Calendly omits one.
    expect(out.line).toContain('"Appointment"');
  });

  it("a matched active booking whose start already passed falls through to the canceled scan", async () => {
    // Defense in depth behind the now-floored listing window: a provider
    // answering boundary/past starts anyway must still not be reported as
    // an upcoming booking.
    const request = calendlyFake(
      {
        active: [event("EV1", PAST, "Strategy Call")],
        canceled: [event("EV2", PAST, "Strategy Call")]
      },
      {
        EV1: [{ status: "active", email: "tim@trustyourtalent.ca" }],
        EV2: [{ status: "canceled", email: "tim@trustyourtalent.ca", rescheduled: false }]
      }
    );
    const out = await contactBookingContextForPhone(
      BIZ,
      PHONE,
      deps({ request }),
      fakeDb([CONTACT_ROW])
    );
    expect(out.status).toBe("canceled");
    expect(out.line).toContain("has not rebooked");
    // The canceled scan's window reaches back for recent cancels, and lists
    // latest-slot-first so the MOST RECENT cancellation is the one reported.
    const cancelCall = request.mock.calls.find(
      (c) => (c[2] as Cfg).endpoint === "/scheduled_events" && (c[2] as Cfg).params?.status === "canceled"
    );
    const minStart = Date.parse((cancelCall?.[2] as Cfg).params?.min_start_time ?? "");
    expect(Date.now() - minStart).toBeGreaterThan(6 * 24 * 60 * 60_000);
    expect((cancelCall?.[2] as Cfg).params?.sort).toBe("start_time:desc");
    // The active scan keeps soonest-upcoming-first.
    const activeCall = request.mock.calls.find(
      (c) => (c[2] as Cfg).endpoint === "/scheduled_events" && (c[2] as Cfg).params?.status === "active"
    );
    expect((activeCall?.[2] as Cfg).params?.sort).toBe("start_time:asc");
  });

  it("a canceled invitee flagged rescheduled reads as rescheduled-away", async () => {
    const request = calendlyFake(
      { active: [], canceled: [event("EV2", PAST, "Strategy Call")] },
      { EV2: [{ status: "canceled", email: "tim@trustyourtalent.ca", rescheduled: true }] }
    );
    const out = await contactBookingContextForPhone(
      BIZ,
      PHONE,
      deps({ request }),
      fakeDb([CONTACT_ROW])
    );
    expect(out.status).toBe("canceled");
    expect(out.line).toContain("their new time was not found");
  });

  it("skips malformed listings, refused invitee fetches, and non-matching invitees", async () => {
    const request = calendlyFake(
      {
        active: [
          { start_time: FUTURE }, // no uri → filtered
          { uri: "https://api.calendly.com/scheduled_events/EV0" }, // no start → filtered
          event("EV1", FUTURE), // invitee fetch refused
          event("EV2", FUTURE), // wrong person
          event("EV3", FUTURE, "Kept Call") // the real match
        ],
        canceled: []
      },
      {
        EV1: undefined,
        EV2: [{ status: "active", email: "someone-else@x.com" }],
        EV3: [{ status: "active", text_reminder_number: "+1 780 803 9935" }]
      }
    );
    const out = await contactBookingContextForPhone(
      BIZ,
      PHONE,
      deps({ request }),
      fakeDb([CONTACT_ROW])
    );
    expect(out.status).toBe("booked");
    expect(out.line).toContain('"Kept Call"');
  });

  it("canceled scan for a phone-only contact: skips a refused invitee fetch, matches by phone", async () => {
    // No contact row → no email → the canceled listing is NOT
    // invitee_email-narrowed, and matching rides the SMS-reminder number.
    const request = calendlyFake(
      { active: [], canceled: [event("EC1", PAST, "Refused"), event("EC2", PAST, "Dropped Call")] },
      { EC1: undefined, EC2: [{ status: "canceled", text_reminder_number: "780-803-9935" }] }
    );
    const out = await contactBookingContextForPhone(
      BIZ,
      PHONE,
      deps({ request }),
      fakeDb([{ data: null }])
    );
    expect(out.status).toBe("canceled");
    expect(out.line).toContain('"Dropped Call"');
    const cancelCall = request.mock.calls.find(
      (c) => (c[2] as Cfg).endpoint === "/scheduled_events" && (c[2] as Cfg).params?.status === "canceled"
    );
    expect((cancelCall?.[2] as Cfg).params?.invitee_email).toBeUndefined();
  });

  it("tolerates a canceled listing without a collection", async () => {
    const request = vi.fn(async (_b: string, _c: unknown, config: Cfg) => {
      if (config.endpoint === "/scheduled_events") {
        return config.params?.status === "active" ? { data: { collection: [] } } : { data: {} };
      }
      throw new Error(`unexpected endpoint ${config.endpoint}`);
    });
    const out = await contactBookingContextForPhone(
      BIZ,
      PHONE,
      deps({ request }),
      fakeDb([CONTACT_ROW])
    );
    expect(out.status).toBe("none");
  });

  it("a refused events listing answers unknown (fail open)", async () => {
    // Brief 5: the active listing was refused, so the lookup never
    // determined whether a booking exists; "none" would let the guard
    // refuse a real in-person appointment as a phantom visit.
    const request = vi.fn().mockResolvedValue(null);
    const out = await contactBookingContextForPhone(
      BIZ,
      PHONE,
      deps({ request }),
      fakeDb([CONTACT_ROW])
    );
    expect(out.status).toBe("unknown");
  });

  it("a refused active listing still runs the canceled scan, but the answer is unknown", async () => {
    // Brief 6: the refused active listing must not skip the canceled scan,
    // but a canceled match found there is NOT a determined state: the
    // upcoming bookings were never listed, so a canceled match cannot
    // prove there is no upcoming visit. The scan still runs (the canceled
    // listing is still requested); the answer is unknown, not canceled.
    const request = vi.fn(async (_b: string, _c: unknown, config: Cfg) => {
      if (config.endpoint === "/scheduled_events") {
        if (config.params?.status === "active") return null; // refused
        return { data: { collection: [event("EC1", PAST)] } };
      }
      const m = config.endpoint.match(/^\/scheduled_events\/(.+)\/invitees$/);
      if (m) {
        return {
          data: { collection: [{ status: "canceled", email: "tim@trustyourtalent.ca" }] }
        };
      }
      throw new Error(`unexpected endpoint ${config.endpoint}`);
    });
    const out = await contactBookingContextForPhone(
      BIZ,
      PHONE,
      deps({ request }),
      fakeDb([CONTACT_ROW])
    );
    expect(out.status).toBe("unknown");
    expect(out.line).toBeNull();
    const cancelCall = request.mock.calls.find(
      (c) =>
        (c[2] as Cfg).endpoint === "/scheduled_events" &&
        (c[2] as Cfg).params?.status === "canceled"
    );
    expect(cancelCall).toBeDefined();
  });

  it("a canceled match with a clean active listing still gives canceled", async () => {
    // Brief 6: only an undetermined active listing demotes a canceled
    // match to unknown; when every active listing was determined, the
    // canceled match still wins.
    const request = calendlyFake(
      { active: [], canceled: [event("EC1", PAST)] },
      { EC1: [{ status: "canceled", email: "tim@trustyourtalent.ca" }] }
    );
    const out = await contactBookingContextForPhone(
      BIZ,
      PHONE,
      deps({ request }),
      fakeDb([CONTACT_ROW])
    );
    expect(out.status).toBe("canceled");
    expect(out.line).toContain("has not rebooked");
  });

  it("answers unknown when one account's user URI cannot be resolved, even if another scans clean", async () => {
    // Brief 5: the unscanned account's bookings are undetermined, so the
    // whole answer is unknown even though the other account ran clean.
    const CONN_2 = {
      provider: "calendly" as const,
      providerConfigKey: "calendly-direct",
      connectionId: "cx-2"
    };
    const d = deps({
      listConnections: vi.fn().mockResolvedValue([CONN, CONN_2]),
      getCachedUserUri: vi.fn(async (connectionId: string) =>
        connectionId === "cx-1" ? null : USER_URI
      )
    });
    const out = await contactBookingContextForPhone(BIZ, PHONE, d, fakeDb([CONTACT_ROW]));
    expect(out.status).toBe("unknown");
  });

  it("tolerates listings and invitee responses without a collection", async () => {
    const request = vi.fn(async (_b: string, _c: unknown, config: Cfg) => {
      if (config.endpoint === "/scheduled_events") {
        return config.params?.status === "active"
          ? { data: {} } // no collection key at all
          : { data: { collection: [event("EC1", PAST)] } };
      }
      return { data: {} }; // invitee response without a collection
    });
    const out = await contactBookingContextForPhone(
      BIZ,
      PHONE,
      deps({ request }),
      fakeDb([CONTACT_ROW])
    );
    expect(out.status).toBe("none");
  });

  it("stops at the invitee-fetch budget across both scans", async () => {
    // More active events than the whole budget, none matching: the canceled
    // scan must get ZERO invitee fetches (its listing still happens).
    const activeEvents = Array.from({ length: BOOKING_CONTEXT_INVITEE_FETCH_CAP + 2 }, (_, i) =>
      event(`EA${i}`, FUTURE)
    );
    const inviteeMap: Record<string, unknown[]> = {};
    for (let i = 0; i < activeEvents.length; i += 1) {
      inviteeMap[`EA${i}`] = [{ status: "active", email: "someone-else@x.com" }];
    }
    inviteeMap.EC0 = [{ status: "canceled", email: "tim@trustyourtalent.ca" }];
    const request = calendlyFake(
      { active: activeEvents, canceled: [event("EC0", PAST)] },
      inviteeMap
    );
    const out = await contactBookingContextForPhone(
      BIZ,
      PHONE,
      deps({ request }),
      fakeDb([CONTACT_ROW])
    );
    expect(out.status).toBe("none");
    const inviteeFetches = request.mock.calls.filter((c) =>
      (c[2] as Cfg).endpoint.includes("/invitees")
    );
    expect(inviteeFetches).toHaveLength(BOOKING_CONTEXT_INVITEE_FETCH_CAP);
  });

  it("builds its own service client when none is injected", async () => {
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(fakeDb([CONTACT_ROW]) as never);
    const request = calendlyFake(
      { active: [event("EV1", FUTURE, "Own-client Call")] },
      { EV1: [{ status: "active", email: "tim@trustyourtalent.ca" }] }
    );
    const out = await contactBookingContextForPhone(BIZ, PHONE, deps({ request }));
    expect(out.status).toBe("booked");
    expect(createSupabaseServiceClient).toHaveBeenCalledTimes(1);
  });

  it("answers unknown (and warns) when the lookup throws, Error and bare-string shapes", async () => {
    const d = deps({ resolveConnection: vi.fn().mockRejectedValue(new Error("nango down")) });
    const out = await contactBookingContextForPhone(BIZ, PHONE, d, fakeDb([]));
    expect(out).toEqual({ status: "unknown", line: null });
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      "contact booking context: lookup failed (answering unknown)",
      expect.objectContaining({ businessId: BIZ, error: "nango down" })
    );
    const d2 = deps({ resolveConnection: vi.fn().mockRejectedValue("nango string") });
    expect(await contactBookingContextForPhone(BIZ, PHONE, d2, fakeDb([]))).toEqual({
      status: "unknown",
      line: null
    });
    expect(vi.mocked(logger.warn)).toHaveBeenLastCalledWith(
      "contact booking context: lookup failed (answering unknown)",
      expect.objectContaining({ error: "nango string" })
    );
  });

  it("finds a booking under a different email through the texter's phone (Dougie Mckay)", async () => {
    // The contact row carries the texter's current email, the Calendly
    // booking another address. The email-narrowed listing is empty, so the
    // phone must be the key that finds it, or the preamble tells the model
    // nothing and it sends the booking link anyway.
    const request = vi.fn(async (_b: string, _c: unknown, config: Cfg) => {
      if (config.endpoint === "/scheduled_events") {
        if (config.params?.status === "canceled") return { data: { collection: [] } };
        if (config.params?.invitee_email) return { data: { collection: [] } };
        return { data: { collection: [event("EV-DOUGIE", FUTURE, "KYP Ads | Free Strategy Call")] } };
      }
      const m = config.endpoint.match(/^\/scheduled_events\/(.+)\/invitees$/);
      if (m) {
        return {
          data: {
            collection: [
              {
                status: "active",
                email: "dougie-other@example.com",
                text_reminder_number: "780-803-9935"
              }
            ]
          }
        };
      }
      throw new Error(`unexpected endpoint ${config.endpoint}`);
    });
    const out = await contactBookingContextForPhone(
      BIZ,
      PHONE,
      deps({ request: request as never }),
      fakeDb([CONTACT_ROW]),
      "America/Toronto"
    );
    expect(out.status).toBe("booked");
    expect(out.line).toContain('"KYP Ads | Free Strategy Call"');
  });
});

describe("contactBookingContextForPhone Vagaro arm", () => {
  const VAGARO_CONN = {
    provider: "vagaro" as const,
    providerConfigKey: "vagaro",
    connectionId: "vg-1"
  };
  const VG_ROW = { id: "vg-1", business_id: BIZ } as never;

  function vgAppt(overrides: Record<string, unknown> = {}) {
    return {
      id: "appt-1",
      startIso: FUTURE,
      endIso: null,
      createdIso: null,
      updatedIso: null,
      status: "confirmed",
      cancelled: false,
      serviceId: null,
      serviceName: "Gel Manicure",
      customerName: null,
      customerPhone: PHONE,
      customerEmail: null,
      ...overrides
    };
  }

  function vagaroDeps(overrides: Partial<ContactBookingContextDeps> = {}) {
    return deps({
      resolveConnection: vi.fn().mockResolvedValue(VAGARO_CONN),
      getVagaroConnection: vi.fn().mockResolvedValue(VG_ROW),
      listAppointments: vi.fn().mockResolvedValue([]),
      ...overrides
    });
  }

  it("reports the soonest upcoming matching appointment as booked", async () => {
    const sooner = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
    const later = new Date(Date.now() + 26 * 60 * 60_000).toISOString();
    const d = vagaroDeps({
      listAppointments: vi.fn().mockResolvedValue([
        vgAppt({ id: "later", startIso: later, serviceName: "Color" }),
        vgAppt({ id: "sooner", startIso: sooner }),
        // Non-matching, canceled, past, and junk-start rows are all skipped.
        vgAppt({ id: "other", customerPhone: "+15550009999" }),
        vgAppt({ id: "gone", cancelled: true }),
        vgAppt({ id: "past", startIso: PAST }),
        vgAppt({ id: "junk", startIso: "junk" })
      ])
    });
    const out = await contactBookingContextForPhone(
      BIZ,
      PHONE,
      d,
      fakeDb([CONTACT_ROW]),
      "America/Phoenix"
    );
    expect(out.status).toBe("booked");
    expect(out.line).toContain('"Gel Manicure"');
    expect(out.line).toContain("upcoming booking");
    // Only the upcoming listing ran, a booked hit skips the canceled scan.
    expect(d.listAppointments).toHaveBeenCalledTimes(1);
  });

  it("matches by contact email and falls back to 'Appointment' without a service name", async () => {
    const d = vagaroDeps({
      listAppointments: vi.fn().mockResolvedValue([
        vgAppt({
          customerPhone: null,
          customerEmail: "tim@trustyourtalent.ca",
          serviceName: null
        })
      ])
    });
    const out = await contactBookingContextForPhone(BIZ, PHONE, d, fakeDb([CONTACT_ROW]));
    expect(out.status).toBe("booked");
    expect(out.line).toContain('"Appointment"');
  });

  it("reports a recent canceled appointment when nothing upcoming matches", async () => {
    const recentCancel = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    const olderCancel = new Date(Date.now() - 30 * 60 * 60_000).toISOString();
    const listAppointments = vi
      .fn()
      // Upcoming scan: nothing.
      .mockResolvedValueOnce([])
      // Canceled scan: most recent start wins; un-cancelled rows (an API
      // that ignored the status filter) are never misreported.
      .mockResolvedValueOnce([
        vgAppt({ id: "old", startIso: olderCancel, cancelled: true, status: "cancelled" }),
        vgAppt({
          id: "recent",
          startIso: recentCancel,
          cancelled: true,
          status: "cancelled",
          serviceName: null
        }),
        vgAppt({ id: "not-actually-canceled", startIso: recentCancel })
      ]);
    const d = vagaroDeps({ listAppointments });
    const out = await contactBookingContextForPhone(BIZ, PHONE, d, fakeDb([CONTACT_ROW]));
    expect(out.status).toBe("canceled");
    expect(out.line).toContain("CANCELED");
    expect(out.line).toContain('"Appointment"');
    // The canceled scan asked Vagaro for cancelled appointments explicitly.
    expect(listAppointments.mock.calls[1][1]).toMatchObject({ status: "cancelled" });
  });

  it("answers none when neither scan matches", async () => {
    const d = vagaroDeps();
    expect(await contactBookingContextForPhone(BIZ, PHONE, d, fakeDb([CONTACT_ROW]))).toEqual({
      status: "none",
      line: null
    });
  });

  it("answers unknown when the connection row is gone (the adapter reports not_connected)", async () => {
    // Brief 5: the upcoming lookup cannot run without the row, so the
    // state is undetermined, not a known no-booking.
    const gone = vagaroDeps({ getVagaroConnection: vi.fn().mockResolvedValue(null) });
    expect(
      await contactBookingContextForPhone(BIZ, PHONE, gone, fakeDb([CONTACT_ROW]))
    ).toEqual({ status: "unknown", line: null });
  });

  it("fails open to unknown when the Vagaro listing throws", async () => {
    const d = vagaroDeps({
      listAppointments: vi.fn().mockRejectedValue(new Error("vagaro down"))
    });
    expect(await contactBookingContextForPhone(BIZ, PHONE, d, fakeDb([CONTACT_ROW]))).toEqual({
      status: "unknown",
      line: null
    });
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      "contact booking context: lookup failed (answering unknown)",
      expect.objectContaining({ businessId: BIZ, error: "vagaro down" })
    );
  });

  it("uses the module-level lookups when none are injected (mocked: no row → unknown)", async () => {
    const d = deps({ resolveConnection: vi.fn().mockResolvedValue(VAGARO_CONN) });
    expect(await contactBookingContextForPhone(BIZ, PHONE, d, fakeDb([CONTACT_ROW]))).toEqual({
      status: "unknown",
      line: null
    });
  });
});

describe("vagaroAppointmentMatchesContact", () => {
  const item = (overrides: Record<string, unknown> = {}) =>
    ({
      id: "a",
      startIso: FUTURE,
      endIso: null,
      createdIso: null,
      updatedIso: null,
      status: "",
      cancelled: false,
      serviceId: null,
      serviceName: null,
      customerName: null,
      customerPhone: null,
      customerEmail: null,
      ...overrides
    }) as never;

  it("matches on email or country-code-tolerant phone, else not", () => {
    const ids = { phoneDigits: ["17808039935"], email: "tim@trustyourtalent.ca" };
    expect(
      vagaroAppointmentMatchesContact(item({ customerEmail: "tim@trustyourtalent.ca" }), ids)
    ).toBe(true);
    expect(vagaroAppointmentMatchesContact(item({ customerPhone: "780-803-9935" }), ids)).toBe(
      true
    );
    expect(vagaroAppointmentMatchesContact(item({ customerPhone: "+15550001111" }), ids)).toBe(
      false
    );
    expect(vagaroAppointmentMatchesContact(item(), ids)).toBe(false);
  });
});

describe("contactBookingContextForPhone Acuity arm", () => {
  const ACUITY_CONN = {
    provider: "acuity" as const,
    providerConfigKey: "acuity",
    connectionId: "aq-1"
  };
  const AQ_ROW = {
    id: "aq-1",
    business_id: BIZ,
    default_calendar_timezone: "America/Phoenix"
  } as never;

  function aqUpcoming(overrides: Record<string, unknown> = {}) {
    return {
      eventId: "appt-1",
      startIso: FUTURE,
      name: "Gel Manicure",
      customerEmail: null,
      customerPhone: PHONE,
      ...overrides
    };
  }

  function aqCanceled(overrides: Record<string, unknown> = {}) {
    return {
      id: "appt-1",
      startIso: FUTURE,
      endIso: null,
      createdIso: null,
      canceled: true,
      appointmentTypeId: null,
      appointmentTypeName: "Gel Manicure",
      calendarId: null,
      calendarName: null,
      durationMinutes: null,
      customerName: null,
      customerEmail: null,
      customerPhone: PHONE,
      notes: null,
      timezone: null,
      ...overrides
    };
  }

  function acuityDeps(overrides: Partial<ContactBookingContextDeps> = {}) {
    return deps({
      resolveConnection: vi.fn().mockResolvedValue(ACUITY_CONN),
      listAcuityUpcoming: vi.fn().mockResolvedValue({ ok: true, bookings: [] }),
      getAcuityConnection: vi.fn().mockResolvedValue(AQ_ROW),
      listAcuityCanceled: vi.fn().mockResolvedValue([]),
      ...overrides
    });
  }

  it("reports the adapter's first (soonest) matching appointment as booked", async () => {
    const d = acuityDeps({
      listAcuityUpcoming: vi.fn().mockResolvedValue({
        ok: true,
        bookings: [
          // The shared adapter re-verifies identity, so a foreign row ahead
          // of the contact's own can never win.
          aqUpcoming({ eventId: "other", customerPhone: "+15550009999" }),
          aqUpcoming({ eventId: "mine" })
        ]
      })
    });
    const out = await contactBookingContextForPhone(
      BIZ,
      PHONE,
      d,
      fakeDb([CONTACT_ROW]),
      "America/Phoenix"
    );
    expect(out.status).toBe("booked");
    expect(out.line).toContain('"Gel Manicure"');
    expect(out.line).toContain("upcoming booking");
    // A booked hit never pays the canceled listing.
    expect(d.listAcuityCanceled).not.toHaveBeenCalled();
  });

  it("matches by contact email and falls back to 'Appointment' without a type name", async () => {
    const d = acuityDeps({
      listAcuityUpcoming: vi.fn().mockResolvedValue({
        ok: true,
        bookings: [
          aqUpcoming({ name: null, customerPhone: null, customerEmail: "tim@trustyourtalent.ca" })
        ]
      })
    });
    const out = await contactBookingContextForPhone(BIZ, PHONE, d, fakeDb([CONTACT_ROW]));
    expect(out.status).toBe("booked");
    expect(out.line).toContain('"Appointment"');
  });

  it("reports a recent canceled appointment when nothing upcoming matches", async () => {
    const recentCancel = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    const olderCancel = new Date(Date.now() - 30 * 60 * 60_000).toISOString();
    const listAcuityCanceled = vi.fn().mockResolvedValue([
      aqCanceled({ id: "old", startIso: olderCancel }),
      aqCanceled({ id: "recent", startIso: recentCancel, appointmentTypeName: null }),
      // Rows the listing failed to stamp canceled, or that belong to someone
      // else, are never misreported.
      aqCanceled({ id: "not-canceled", startIso: recentCancel, canceled: false }),
      aqCanceled({ id: "other", startIso: recentCancel, customerPhone: "+15550009999" })
    ]);
    const d = acuityDeps({ listAcuityCanceled });
    const out = await contactBookingContextForPhone(BIZ, PHONE, d, fakeDb([CONTACT_ROW]));
    expect(out.status).toBe("canceled");
    expect(out.line).toContain("CANCELED");
    expect(out.line).toContain('"Appointment"');
    // The scan asked Acuity for the canceled-only listing, email-narrowed
    // (the contact row carries an email), over local calendar dates.
    const args = listAcuityCanceled.mock.calls[0][1];
    expect(args).toMatchObject({ canceled: true, email: "tim@trustyourtalent.ca" });
    expect(args.phone).toBeUndefined();
    expect(args.minDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(args.maxDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("narrows the canceled listing by phone when the contact has no email", async () => {
    const listAcuityCanceled = vi.fn().mockResolvedValue([]);
    // A connection row with no default timezone also exercises the honest
    // UTC fallback for the local-date window.
    const d = acuityDeps({
      listAcuityCanceled,
      getAcuityConnection: vi
        .fn()
        .mockResolvedValue({ id: "aq-1", business_id: BIZ, default_calendar_timezone: null } as never)
    });
    const noEmailRow = { data: { customer_e164: PHONE, alias_e164s: [], email: null } };
    expect(await contactBookingContextForPhone(BIZ, PHONE, d, fakeDb([noEmailRow]))).toEqual({
      status: "none",
      line: null
    });
    const args = listAcuityCanceled.mock.calls[0][1];
    expect(args.email).toBeUndefined();
    expect(args.phone).toBe("17808039935");
  });

  it("answers unknown when the connection row vanishes before the canceled scan", async () => {
    // Brief 5: the canceled scan cannot run without the row, so the state
    // is undetermined, not a known no-booking.
    const d = acuityDeps({ getAcuityConnection: vi.fn().mockResolvedValue(null) });
    expect(await contactBookingContextForPhone(BIZ, PHONE, d, fakeDb([CONTACT_ROW]))).toEqual({
      status: "unknown",
      line: null
    });
    expect(d.listAcuityCanceled).not.toHaveBeenCalled();
  });

  it("answers unknown when the adapter reports not_connected", async () => {
    const d = acuityDeps({
      listAcuityUpcoming: vi.fn().mockResolvedValue({ ok: false, reason: "not_connected" })
    });
    expect(await contactBookingContextForPhone(BIZ, PHONE, d, fakeDb([CONTACT_ROW]))).toEqual({
      status: "unknown",
      line: null
    });
    expect(d.getAcuityConnection).not.toHaveBeenCalled();
  });

  it("fails open to unknown when the canceled listing throws", async () => {
    const d = acuityDeps({
      listAcuityCanceled: vi.fn().mockRejectedValue(new Error("acuity down"))
    });
    expect(await contactBookingContextForPhone(BIZ, PHONE, d, fakeDb([CONTACT_ROW]))).toEqual({
      status: "unknown",
      line: null
    });
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      "contact booking context: lookup failed (answering unknown)",
      expect.objectContaining({ businessId: BIZ, error: "acuity down" })
    );
  });

  it("uses the module-level lookups when none are injected (mocked: no row → unknown)", async () => {
    const d = deps({ resolveConnection: vi.fn().mockResolvedValue(ACUITY_CONN) });
    expect(await contactBookingContextForPhone(BIZ, PHONE, d, fakeDb([CONTACT_ROW]))).toEqual({
      status: "unknown",
      line: null
    });
  });
});

describe("Cal.com booking context", () => {
  const CAL_CONN = { provider: "cal" as const, providerConfigKey: "cal", connectionId: "cal-1" };

  it("reports an upcoming Cal.com booking, says none when the lookup is empty, and unknown when it is refused", async () => {
    const booked = deps({
      resolveConnection: vi.fn().mockResolvedValue(CAL_CONN),
      listCalUpcoming: vi.fn().mockResolvedValue({
        ok: true,
        bookings: [
          {
            eventId: "bk_1",
            startIso: FUTURE,
            name: "Intro",
            customerEmail: "tim@trustyourtalent.ca",
            customerPhone: null
          }
        ]
      })
    });
    const hit = await contactBookingContextForPhone(BIZ, PHONE, booked, fakeDb([CONTACT_ROW]));
    expect(hit.status).toBe("booked");
    expect(hit.line).toContain("Intro");
    const unnamed = deps({
      resolveConnection: vi.fn().mockResolvedValue(CAL_CONN),
      listCalUpcoming: vi.fn().mockResolvedValue({
        ok: true,
        bookings: [
          {
            eventId: "bk_2",
            startIso: FUTURE,
            name: null,
            customerEmail: "tim@trustyourtalent.ca",
            customerPhone: null
          }
        ]
      })
    });
    const fallback = await contactBookingContextForPhone(
      BIZ,
      PHONE,
      unnamed,
      fakeDb([CONTACT_ROW]),
      "America/New_York"
    );
    expect(fallback.line).toContain("Appointment");
    const empty = deps({
      resolveConnection: vi.fn().mockResolvedValue(CAL_CONN),
      listCalUpcoming: vi.fn().mockResolvedValue({ ok: true, bookings: [] })
    });
    await expect(
      contactBookingContextForPhone(BIZ, PHONE, empty, fakeDb([CONTACT_ROW]))
    ).resolves.toEqual({ status: "none", line: null });
    const refused = deps({
      resolveConnection: vi.fn().mockResolvedValue(CAL_CONN),
      listCalUpcoming: vi.fn().mockResolvedValue({ ok: false, reason: "refused" })
    });
    // Brief 5: a refused Cal lookup cannot determine the booking state,
    // so the guard must fail open instead of reading "none" as a known
    // no-booking and refusing the reply.
    await expect(
      contactBookingContextForPhone(BIZ, PHONE, refused, fakeDb([CONTACT_ROW]))
    ).resolves.toEqual({ status: "unknown", line: null });
  });
});

describe("acuityAppointmentMatchesContact", () => {
  const item = (overrides: Record<string, unknown> = {}) =>
    ({
      id: "a",
      startIso: FUTURE,
      endIso: null,
      createdIso: null,
      canceled: false,
      appointmentTypeId: null,
      appointmentTypeName: null,
      calendarId: null,
      calendarName: null,
      durationMinutes: null,
      customerName: null,
      customerEmail: null,
      customerPhone: null,
      notes: null,
      timezone: null,
      ...overrides
    }) as never;

  it("matches on email or country-code-tolerant phone, else not", () => {
    const ids = { phoneDigits: ["17808039935"], email: "tim@trustyourtalent.ca" };
    expect(
      acuityAppointmentMatchesContact(item({ customerEmail: "tim@trustyourtalent.ca" }), ids)
    ).toBe(true);
    expect(acuityAppointmentMatchesContact(item({ customerPhone: "780-803-9935" }), ids)).toBe(
      true
    );
    expect(acuityAppointmentMatchesContact(item({ customerPhone: "+15550001111" }), ids)).toBe(
      false
    );
    expect(acuityAppointmentMatchesContact(item(), ids)).toBe(false);
  });
});
