/**
 * Pre-send booking check (src/lib/ai-flows/booking-precheck.ts):
 * run/flow/connection gating, lead-identifier extraction, user-URI caching,
 * the Calendly email fast path, the phone-match fallback (country-code
 * tolerant, capped), the Vagaro and Acuity upcoming-appointments arms, goal
 * firing on a hit, and the fail-open reasons.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));
vi.mock("@/lib/db/vagaro-connections", () => ({ getActiveVagaroConnection: vi.fn() }));
vi.mock("@/lib/vagaro/client", () => ({ listVagaroAppointments: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createSupabaseServiceClient: vi.fn() }));
vi.mock("@/lib/workspace/proxy", () => ({ workspaceProxyForBusiness: vi.fn() }));
vi.mock("@/lib/voice-tools/connections", () => ({
  resolveCalendarConnection: vi.fn(),
  // Empty by default. Callers that still need a Calendly account pass
  // listCalendlyConnections in deps: a rejected primary is not reused.
  listCalendlyCalendarConnections: vi.fn(async () => []),
  isWorkspaceCalendarProvider: (p: string) => p === "google" || p === "microsoft",
  CALENDLY_DIRECT_KEY: "calendly-direct"
}));
vi.mock("@/lib/calendar-tools/shared-calendar", () => ({ getSharedCalendar: vi.fn() }));
vi.mock("@/lib/ai-flows/db", () => ({ enqueueAiFlowRun: vi.fn() }));
vi.mock("@/lib/calendar-tools/calendly", () => ({ calendlyRequest: vi.fn() }));
vi.mock("@/lib/db/calendly-connections", () => ({
  getCalendlyConnectionUserUriById: vi.fn(),
  setCalendlyConnectionUserUri: vi.fn()
}));
vi.mock("@/lib/db/system-logs", () => ({ recordSystemLog: vi.fn() }));
vi.mock("@/lib/calendar-tools/event-search", () => ({
  searchWorkspaceCalendars: vi.fn(async () => ({ events: [], incomplete: false, unreadable: false })),
  searchOneReadConnection: vi.fn(async () => ({ events: [], incomplete: false, unreadable: false })),
  WORKSPACE_ATTENDEE_SEARCH_DAYS: 30
}));
vi.mock("@/lib/db/contact-emails", () => ({ findContactsByEmails: vi.fn() }));
vi.mock("@/lib/calendly/webhook-subscriptions", () => ({
  ensureCalendlyWebhookSubscription: vi.fn()
}));

import {
  bookingPrecheckForRun,
  leadIdentifiersFromContext,
  PRECHECK_EVENT_SCAN,
  PRECHECK_INVITEE_FETCH_CAP,
  type BookingPrecheckDeps
} from "@/lib/ai-flows/booking-precheck";
import * as calendarCircuitStore from "@/lib/calendar-tools/calendar-circuit-store";
import { searchWorkspaceCalendars } from "@/lib/calendar-tools/event-search";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { recordSystemLog } from "@/lib/db/system-logs";
import { logger } from "@/lib/logger";

const BIZ = "11111111-1111-4111-8111-111111111111";
const RUN = "22222222-2222-4222-8222-222222222222";
const CONN = {
  provider: "calendly" as const,
  providerConfigKey: "calendly-direct",
  connectionId: "cx-1"
};
const USER_URI = "https://api.calendly.com/users/U1";

const GOAL_DEF = {
  version: 1,
  steps: [
    { id: "s1", type: "send_sms", to: "{{vars.lead_phone}}", body: "hi" },
    { id: "s_goal", type: "goal", events: [{ kind: "appointment_booked" }] }
  ]
};

type QueuedResult = { data?: unknown; error?: { message: string } | null };

/** Minimal chainable fake: from(table) chains consume queued results. */
function fakeDb(queues: Record<string, QueuedResult[]>) {
  return {
    from(table: string) {
      const q = queues[table] ?? [];
      const chain: Record<string, (...args: unknown[]) => unknown> = {};
      for (const m of ["select", "eq", "in", "or", "order", "not", "limit"]) {
        chain[m] = () => chain;
      }
      chain.maybeSingle = () => {
        const r = q.shift() ?? { data: null, error: null };
        return Promise.resolve({ data: r.data ?? null, error: r.error ?? null });
      };
      return chain;
    }
  } as never;
}

function runRow(context: Record<string, unknown> = {}) {
  return {
    id: RUN,
    flow_id: "flow-1",
    context: {
      vars: { lead_phone: "+17808039935", lead_email: "Tim@TrustYourTalent.ca " },
      trigger: { from: "facebook_lead_ads" },
      ...context
    }
  };
}

function stdDb(over: Partial<Record<"run" | "flow", QueuedResult>> = {}) {
  return fakeDb({
    ai_flow_runs: [over.run ?? { data: runRow() }],
    ai_flows: [over.flow ?? { data: { definition: GOAL_DEF, enabled: true } }]
  });
}

function deps(overrides: Partial<BookingPrecheckDeps> = {}): BookingPrecheckDeps {
  return {
    request: vi.fn().mockResolvedValue(null),
    resolveConnection: vi.fn().mockResolvedValue(CONN),
    listCalendlyConnections: vi.fn().mockResolvedValue([CONN]),
    fireGoals: vi.fn().mockResolvedValue({ goalsFired: 1, jumpedRuns: 1 }),
    getCachedUserUri: vi.fn().mockResolvedValue(USER_URI),
    persistUserUri: vi.fn().mockResolvedValue(undefined),
    ...overrides
  };
}

/** request fake answering the email-path listing with `hits` results. */
function emailPathRequest(hits: number) {
  return vi.fn(async (_b: string, _c: unknown, config: { endpoint: string; params?: Record<string, string> }) => {
    expect(config.endpoint).toBe("/scheduled_events");
    expect(config.params?.invitee_email).toBe("tim@trustyourtalent.ca");
    expect(config.params?.status).toBe("active");
    return { data: { collection: Array.from({ length: hits }, (_, i) => ({ uri: `e${i}` })) } };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("leadIdentifiersFromContext", () => {
  it("normalizes lead_phone and an E.164 trigger.from, lowercases the email", () => {
    const out = leadIdentifiersFromContext({
      vars: { lead_phone: "(780) 803-9935", lead_email: " Tim@Example.COM " },
      trigger: { from: "+15555550129" }
    });
    expect(out.phones).toEqual(["+17808039935", "+15555550129"]);
    expect(out.emails).toEqual(["tim@example.com"]);
    expect(out.name).toBeNull();
  });

  it("dedupes identical phone identities and drops junk", () => {
    const out = leadIdentifiersFromContext({
      vars: { lead_phone: "+17808039935", lead_email: "not-an-email" },
      trigger: { from: "+17808039935" }
    });
    expect(out.phones).toEqual(["+17808039935"]);
    expect(out.emails).toEqual([]);
    expect(out.name).toBeNull();
  });

  it("handles a null context and non-string fields", () => {
    expect(leadIdentifiersFromContext(null)).toEqual({ phones: [], emails: [], name: null });
    expect(
      leadIdentifiersFromContext({ vars: { lead_phone: 42, lead_email: 7 }, trigger: { from: null } })
    ).toEqual({ phones: [], emails: [], name: null });
  });

  it("reads subscriber and patient fields, not only lead_*", () => {
    const out = leadIdentifiersFromContext({
      vars: {
        subscriber_phone: "+15555550123",
        subscriber_email: "Sub@Example.com",
        subscriber_name: "there",
        patient_name: "Pat Patient"
      },
      trigger: { from: "campaign_engagement" }
    });
    expect(out.phones).toEqual(["+15555550123"]);
    expect(out.emails).toEqual(["sub@example.com"]);
    expect(out.name).toBe("Pat Patient");
  });

  it("reads a real lead name and skips placeholders", () => {
    expect(
      leadIdentifiersFromContext({
        vars: { lead_name: "none", customer_name: "Jane Doe" }
      }).name
    ).toBe("Jane Doe");
    expect(
      leadIdentifiersFromContext({ vars: { lead_name: "customer", name: "lead" } }).name
    ).toBeNull();
  });
});

describe("bookingPrecheckForRun gating", () => {
  it("run_not_found when the run is missing or errored", async () => {
    const d = deps();
    expect(await bookingPrecheckForRun(BIZ, RUN, d, stdDb({ run: { data: null } }))).toEqual({
      booked: false,
      jumpedRuns: 0,
      reason: "run_not_found",
      calendarUnread: false
    });
    expect(
      await bookingPrecheckForRun(BIZ, RUN, d, stdDb({ run: { error: { message: "down" } } }))
    ).toMatchObject({ reason: "run_not_found" });
    expect(d.resolveConnection).not.toHaveBeenCalled();
  });

  it("flow_without_booking_goal for missing, disabled, or errored flows", async () => {
    const d = deps();
    for (const flow of [
      { data: null },
      { data: { definition: GOAL_DEF, enabled: false } },
      { error: { message: "down" } }
    ]) {
      expect(await bookingPrecheckForRun(BIZ, RUN, d, stdDb({ flow }))).toMatchObject({
        reason: "flow_without_booking_goal"
      });
    }
    expect(d.resolveConnection).not.toHaveBeenCalled();
  });

  it("still checks calendars when the flow has no appointment_booked goal", async () => {
    const searchReadCalendars = vi.fn(async () => ({
      events: [
        {
          id: "g-1",
          title: "Already booked",
          start: "2026-10-16T17:00:00.000Z",
          end: "2026-10-16T17:30:00.000Z",
          allDay: false,
          attendees: [{ name: "Tim", email: "tim@trustyourtalent.ca" }],
          calendar: { provider: "google" as const, label: "Google", ref: "workspace:x" }
        }
      ],
      incomplete: false, unreadable: false
    }));
    const d = deps({
      request: vi.fn().mockResolvedValue({ data: { collection: [] } }),
      searchReadCalendars
    });
    const result = await bookingPrecheckForRun(
      BIZ,
      RUN,
      d,
      stdDb({
        flow: {
          data: {
            definition: { steps: [{ id: "s", type: "send_sms", body: "hi" }] },
            enabled: true
          }
        }
      })
    );
    expect(result.booked).toBe(true);
    expect(result.reason).toBe("booked");
    expect(searchReadCalendars).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({
        email: "tim@trustyourtalent.ca",
        phone: ["+17808039935"],
        name: null,
        days: 14
      })
    );
  });

  it("still reads calendars when a probe already found a provider booking", async () => {
    const searchReadCalendars = vi.fn(async () => ({
      events: [],
      incomplete: false,
      unreadable: false
    }));
    const finish = vi
      .spyOn(calendarCircuitStore, "finishCalendarCircuitProbe")
      .mockResolvedValue(undefined);
    const request = vi.fn(
      async (
        _b: string,
        _c: unknown,
        config: { endpoint: string; params?: Record<string, string> }
      ) => {
        if (config.endpoint === "/scheduled_events" && config.params?.invitee_email) {
          return { data: { collection: [] } };
        }
        if (config.endpoint === "/scheduled_events") {
          return { data: { collection: [{ uri: "https://api.calendly.com/scheduled_events/EV1" }] } };
        }
        return { data: { collection: [{ status: "active", text_reminder_number: "+17808039935" }] } };
      }
    );
    const result = await bookingPrecheckForRun(
      BIZ,
      RUN,
      deps({ request: request as never, searchReadCalendars, forceCalendarRefresh: true }),
      stdDb()
    );
    expect(result.booked).toBe(true);
    expect(searchReadCalendars).toHaveBeenCalled();
    expect(finish).toHaveBeenCalledWith(BIZ);
    finish.mockRestore();
  });

  it("refreshes the calendar snapshot when this run is the circuit probe", async () => {
    const quiet = deps({ resolveConnection: vi.fn().mockResolvedValue(null) });
    await bookingPrecheckForRun(BIZ, RUN, quiet, stdDb());
    expect(searchWorkspaceCalendars).toHaveBeenCalledWith(BIZ, expect.any(Object), {
      useSnapshot: true,
      forceRefresh: false,
      stats: { providerCalls: 0 }
    });
    vi.mocked(searchWorkspaceCalendars).mockClear();
    await bookingPrecheckForRun(
      BIZ,
      RUN,
      deps({ resolveConnection: vi.fn().mockResolvedValue(null), forceCalendarRefresh: true }),
      stdDb()
    );
    expect(searchWorkspaceCalendars).toHaveBeenCalledWith(BIZ, expect.any(Object), {
      useSnapshot: true,
      forceRefresh: true,
      stats: { providerCalls: 0 }
    });
  });

  it("does not close the probe when the refreshed calendar read is unreadable", async () => {
    const finish = vi.spyOn(calendarCircuitStore, "finishCalendarCircuitProbe").mockResolvedValue(undefined);
    vi.mocked(searchWorkspaceCalendars).mockResolvedValueOnce({
      events: [],
      incomplete: true,
      unreadable: true
    });
    await bookingPrecheckForRun(
      BIZ,
      RUN,
      deps({ resolveConnection: vi.fn().mockResolvedValue(null), forceCalendarRefresh: true }),
      stdDb()
    );
    expect(finish).not.toHaveBeenCalled();

    vi.mocked(searchWorkspaceCalendars).mockResolvedValueOnce({
      events: [],
      incomplete: false,
      unreadable: false
    });
    await bookingPrecheckForRun(
      BIZ,
      RUN,
      deps({ resolveConnection: vi.fn().mockResolvedValue(null), forceCalendarRefresh: true }),
      stdDb()
    );
    expect(finish).toHaveBeenCalledWith(BIZ);
    finish.mockRestore();
  });

  it("looks ahead as far as Book up to, and 14 days when the page has no setting", async () => {
    const searchReadCalendars = vi.fn(async () => ({ events: [], incomplete: false, unreadable: false }));
    const d = deps({
      resolveConnection: vi.fn().mockResolvedValue(null),
      searchReadCalendars
    });
    await bookingPrecheckForRun(
      BIZ,
      RUN,
      d,
      fakeDb({
        ai_flow_runs: [{ data: runRow() }],
        ai_flows: [{ data: { definition: GOAL_DEF, enabled: true } }],
        booking_pages: [{ data: { max_advance_days: 60 } }]
      })
    );
    expect(searchReadCalendars).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ days: 60 })
    );

    searchReadCalendars.mockClear();
    await bookingPrecheckForRun(BIZ, RUN, d, stdDb());
    expect(searchReadCalendars).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ days: 14 })
    );

    searchReadCalendars.mockClear();
    await bookingPrecheckForRun(
      BIZ,
      RUN,
      d,
      fakeDb({
        ai_flow_runs: [{ data: runRow() }],
        ai_flows: [{ data: { definition: GOAL_DEF, enabled: true } }],
        booking_pages: [{ data: { max_advance_days: 90 } }]
      })
    );
    expect(searchReadCalendars).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ days: 60 })
    );
  });

  it("treats a Setmore connection as a calendar search, not an unsupported provider", async () => {
    const setmore = {
      provider: "setmore" as const,
      providerConfigKey: "setmore",
      connectionId: "s1"
    };
    const miss = await bookingPrecheckForRun(
      BIZ,
      RUN,
      deps({ resolveConnection: vi.fn().mockResolvedValue(setmore) }),
      stdDb()
    );
    expect(miss).toMatchObject({ reason: "no_booking_found", booked: false });

    const searchReadCalendars = vi.fn(async () => ({
      events: [
        {
          id: "g-1",
          title: "Already",
          start: "2026-10-16T17:00:00.000Z",
          end: "2026-10-16T17:30:00.000Z",
          allDay: false,
          attendees: [],
          calendar: { provider: "google" as const, label: "Google", ref: "workspace:g" }
        }
      ],
      incomplete: false,
      unreadable: false
    }));
    const hit = await bookingPrecheckForRun(
      BIZ,
      RUN,
      deps({
        resolveConnection: vi.fn().mockResolvedValue(setmore),
        searchReadCalendars
      }),
      stdDb()
    );
    expect(hit).toMatchObject({ booked: true, reason: "booked" });
    expect(vi.mocked(recordSystemLog).mock.calls.at(-1)?.[0].message).toContain("calendar");
    expect(vi.mocked(recordSystemLog).mock.calls.at(-1)?.[0].message).not.toContain("Setmore");
  });

  it("provider_unsupported when nothing is connected, and a Google miss is no_booking_found", async () => {
    expect(
      await bookingPrecheckForRun(
        BIZ,
        RUN,
        deps({ resolveConnection: vi.fn().mockResolvedValue(null) }),
        stdDb()
      )
    ).toMatchObject({ reason: "provider_unsupported" });
    expect(
      await bookingPrecheckForRun(
        BIZ,
        RUN,
        deps({
          resolveConnection: vi
            .fn()
            .mockResolvedValue({ provider: "google", providerConfigKey: "g", connectionId: "g1" })
        }),
        stdDb()
      )
    ).toMatchObject({ reason: "no_booking_found", calendarUnread: false });
  });

  it("keeps a provider refusal when the calendar search finds nothing, and a hit overrides it", async () => {
    const { searchOneReadConnection } = await import("@/lib/calendar-tools/event-search");
    vi.mocked(searchOneReadConnection).mockResolvedValue({
      events: [],
      incomplete: true,
      unreadable: false
    });
    const refused = await bookingPrecheckForRun(
      BIZ,
      RUN,
      deps({
        resolveConnection: vi.fn().mockResolvedValue({
          provider: "google",
          providerConfigKey: "google",
          connectionId: "g1"
        })
      }),
      stdDb()
    );
    expect(refused.reason).toBe("google_refused");
    // The workspace search itself completed, so this refusal does not hold the send.
    expect(refused.calendarUnread).toBe(false);

    const searchReadCalendars = vi.fn(async () => ({
      events: [
        {
          id: "g-1",
          title: "Already",
          start: "2026-10-16T17:00:00.000Z",
          end: null,
          allDay: false,
          attendees: [],
          calendar: { provider: "google" as const, label: "Google", ref: "workspace:g" }
        }
      ],
      incomplete: false, unreadable: false
    }));
    const hit = await bookingPrecheckForRun(
      BIZ,
      RUN,
      deps({
        resolveConnection: vi.fn().mockResolvedValue(null),
        searchReadCalendars
      }),
      stdDb()
    );
    expect(hit).toMatchObject({ booked: true, reason: "booked", calendarUnread: false });
    expect(vi.mocked(recordSystemLog).mock.calls.at(-1)?.[0].message).toContain("calendar");

    searchReadCalendars.mockRejectedValueOnce(new Error("search down"));
    const failed = await bookingPrecheckForRun(
      BIZ,
      RUN,
      deps({
        resolveConnection: vi.fn().mockResolvedValue(null),
        searchReadCalendars
      }),
      stdDb()
    );
    expect(failed.reason).toBe("provider_unsupported");
    expect(failed.calendarUnread).toBe(true);
    expect(failed.booked).toBe(false);

    vi.mocked(searchOneReadConnection).mockResolvedValue({ events: [], incomplete: false, unreadable: false });
    searchReadCalendars.mockRejectedValueOnce("search string");
    const stringFailed = await bookingPrecheckForRun(
      BIZ,
      RUN,
      deps({
        resolveConnection: vi.fn().mockResolvedValue({
          provider: "microsoft",
          providerConfigKey: "outlook",
          connectionId: "m1"
        }),
        searchReadCalendars
      }),
      stdDb()
    );
    expect(stringFailed.reason).toBe("no_booking_found");
    expect(stringFailed.calendarUnread).toBe(true);
    expect(stringFailed.booked).toBe(false);
  });

  it("holds an unreadable calendar search with no match, and still books when a match came back", async () => {
    const searchReadCalendars = vi.fn(async () => ({
      events: [],
      incomplete: true,
      unreadable: true
    }));
    const heldDeps = deps({
      resolveConnection: vi.fn().mockResolvedValue(null),
      searchReadCalendars
    });
    const held = await bookingPrecheckForRun(BIZ, RUN, heldDeps, stdDb());
    expect(held).toMatchObject({
      booked: false,
      jumpedRuns: 0,
      reason: "provider_unsupported",
      calendarUnread: true
    });
    expect(heldDeps.fireGoals).not.toHaveBeenCalled();

    const { searchOneReadConnection } = await import("@/lib/calendar-tools/event-search");
    vi.mocked(searchOneReadConnection).mockResolvedValueOnce({
      events: [],
      incomplete: true,
      unreadable: true
    });
    const refusedAndUnread = await bookingPrecheckForRun(
      BIZ,
      RUN,
      deps({
        resolveConnection: vi.fn().mockResolvedValue({
          provider: "google",
          providerConfigKey: "google",
          connectionId: "g1"
        }),
        searchReadCalendars
      }),
      stdDb()
    );
    expect(refusedAndUnread).toMatchObject({
      booked: false,
      reason: "google_refused",
      calendarUnread: true
    });

    searchReadCalendars.mockResolvedValue({
      events: [
        {
          id: "g-1",
          title: "Jane",
          start: "2026-10-16T17:00:00.000Z",
          end: null,
          allDay: false,
          attendees: [],
          calendar: { provider: "google" as const, label: "Google", ref: "workspace:g" }
        }
      ],
      incomplete: true,
      unreadable: true
    } as never);
    const structural = await bookingPrecheckForRun(
      BIZ,
      RUN,
      deps({
        resolveConnection: vi.fn().mockResolvedValue(null),
        searchReadCalendars: vi.fn(async () => ({ events: [], incomplete: true, unreadable: false }))
      }),
      stdDb()
    );
    expect(structural).toMatchObject({
      booked: false,
      reason: "provider_unsupported",
      calendarUnread: false
    });
    const hit = await bookingPrecheckForRun(
      BIZ,
      RUN,
      deps({
        resolveConnection: vi.fn().mockResolvedValue(null),
        searchReadCalendars,
        fireGoals: vi.fn().mockResolvedValue({ goalsFired: 1, jumpedRuns: 0 })
      }),
      stdDb()
    );
    expect(hit).toMatchObject({ booked: true, reason: "booked", calendarUnread: false });
  });

  it("no_lead_identifiers when the context carries neither phone nor email nor a real name", async () => {
    const db = stdDb({
      run: { data: runRow({ vars: { lead_name: "none" }, trigger: { from: "facebook_lead_ads" } }) }
    });
    const d = deps();
    expect(await bookingPrecheckForRun(BIZ, RUN, d, db)).toMatchObject({
      reason: "no_lead_identifiers"
    });
    expect(d.request).not.toHaveBeenCalled();
    expect(d.resolveConnection).not.toHaveBeenCalled();
  });

  it("searches calendars by name when the lead has no phone or email", async () => {
    const searchReadCalendars = vi.fn(async () => ({ events: [], incomplete: false, unreadable: false }));
    const d = deps({
      resolveConnection: vi.fn().mockResolvedValue({
        provider: "calendly",
        providerConfigKey: "calendly-direct",
        connectionId: "cal-1"
      }),
      searchReadCalendars
    });
    const nameOnlyRun = {
      data: runRow({
        vars: { lead_name: "Jane Doe" },
        trigger: { from: "facebook_lead_ads" }
      })
    };
    const missed = await bookingPrecheckForRun(BIZ, RUN, d, stdDb({ run: nameOnlyRun }));
    expect(missed.reason).toBe("no_booking_found");
    expect(d.resolveConnection).not.toHaveBeenCalled();
    expect(d.request).not.toHaveBeenCalled();
    expect(searchReadCalendars).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({
        email: null,
        phone: [],
        name: "Jane Doe",
        days: 14
      })
    );

    searchReadCalendars.mockResolvedValueOnce({
      events: [
        {
          id: "g-1",
          title: "Jane Doe",
          start: "2026-10-16T17:00:00.000Z",
          end: null,
          allDay: false,
          attendees: [],
          calendar: { provider: "google" as const, label: "Google", ref: "workspace:g" }
        }
      ],
      incomplete: false, unreadable: false
    } as never);
    const hit = await bookingPrecheckForRun(BIZ, RUN, d, stdDb({ run: nameOnlyRun }));
    expect(hit).toMatchObject({ booked: true, reason: "booked", calendarUnread: false });
    expect(d.fireGoals).toHaveBeenCalledWith(expect.anything(), BIZ, [
      { status: "active", name: "Jane Doe" }
    ]);
  });

  it("uses the service client + production deps when none are injected", async () => {
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(stdDb({ run: { data: null } }));
    // No deps at all: binds every production default (none is invoked, the
    // missing run short-circuits first).
    const result = await bookingPrecheckForRun(BIZ, RUN);
    expect(result.reason).toBe("run_not_found");
    expect(createSupabaseServiceClient).toHaveBeenCalled();
  });

  it("does not fall back to the rejected primary when the active Calendly list is empty", async () => {
    const d = deps({ listCalendlyConnections: vi.fn().mockResolvedValue([]) });
    const result = await bookingPrecheckForRun(BIZ, RUN, d, stdDb());
    expect(result).toMatchObject({ booked: false, reason: "calendly_refused" });
    expect(d.request).not.toHaveBeenCalled();
  });
});

describe("bookingPrecheckForRun user URI", () => {
  it("prefers the cached URI (no /users/me probe)", async () => {
    const request = emailPathRequest(1);
    const d = deps({ request: request as never });
    const result = await bookingPrecheckForRun(BIZ, RUN, d, stdDb());
    expect(result.booked).toBe(true);
    expect(request.mock.calls.every((c) => c[2].endpoint !== "/users/me")).toBe(true);
    expect(d.persistUserUri).not.toHaveBeenCalled();
  });

  it("falls back to /users/me on a cache miss and persists the answer", async () => {
    const request = vi.fn(async (_b: string, _c: unknown, config: { endpoint: string }) =>
      config.endpoint === "/users/me"
        ? { data: { resource: { uri: USER_URI } } }
        : { data: { collection: [{ uri: "e1" }] } }
    );
    const d = deps({ request: request as never, getCachedUserUri: vi.fn().mockResolvedValue(null) });
    const result = await bookingPrecheckForRun(BIZ, RUN, d, stdDb());
    expect(result.booked).toBe(true);
    expect(d.persistUserUri).toHaveBeenCalledWith(CONN.connectionId, USER_URI);
  });

  it("degrades a cache read failure to the probe and a write failure to a warning", async () => {
    const request = vi.fn(async (_b: string, _c: unknown, config: { endpoint: string }) =>
      config.endpoint === "/users/me"
        ? { data: { resource: { uri: USER_URI } } }
        : { data: { collection: [{ uri: "e1" }] } }
    );
    const d = deps({
      request: request as never,
      getCachedUserUri: vi.fn().mockRejectedValue(new Error("cache read sad")),
      persistUserUri: vi.fn().mockRejectedValue("cache write sad")
    });
    const result = await bookingPrecheckForRun(BIZ, RUN, d, stdDb());
    expect(result.booked).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      "booking precheck: user-uri cache read failed",
      expect.objectContaining({ businessId: BIZ, error: "cache read sad" })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "booking precheck: user-uri cache write failed",
      expect.objectContaining({ businessId: BIZ, error: "cache write sad" })
    );
  });

  it("stringifies non-Error cache-read trouble and Error cache-write trouble", async () => {
    const request = vi.fn(async (_b: string, _c: unknown, config: { endpoint: string }) =>
      config.endpoint === "/users/me"
        ? { data: { resource: { uri: USER_URI } } }
        : { data: { collection: [{ uri: "e1" }] } }
    );
    const d = deps({
      request: request as never,
      getCachedUserUri: vi.fn().mockRejectedValue("read string sad"),
      persistUserUri: vi.fn().mockRejectedValue(new Error("write err sad"))
    });
    const result = await bookingPrecheckForRun(BIZ, RUN, d, stdDb());
    expect(result.booked).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      "booking precheck: user-uri cache read failed",
      expect.objectContaining({ error: "read string sad" })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "booking precheck: user-uri cache write failed",
      expect.objectContaining({ error: "write err sad" })
    );
  });

  it("never touches the cache for a Nango-keyed connection", async () => {
    const request = vi.fn(async (_b: string, _c: unknown, config: { endpoint: string }) =>
      config.endpoint === "/users/me"
        ? { data: { resource: { uri: USER_URI } } }
        : { data: { collection: [{ uri: "e1" }] } }
    );
    const nangoConn = {
      provider: "calendly" as const,
      providerConfigKey: "calendly",
      connectionId: "n1"
    };
    const d = deps({
      request: request as never,
      resolveConnection: vi.fn().mockResolvedValue(nangoConn),
      listCalendlyConnections: vi.fn().mockResolvedValue([nangoConn])
    });
    const result = await bookingPrecheckForRun(BIZ, RUN, d, stdDb());
    expect(result.booked).toBe(true);
    expect(d.getCachedUserUri).not.toHaveBeenCalled();
    expect(d.persistUserUri).not.toHaveBeenCalled();
  });

  it("calendly_refused when /users/me is refused or answers without a uri", async () => {
    for (const answer of [null, { data: { resource: {} } }]) {
      const d = deps({
        request: vi.fn().mockResolvedValue(answer),
        getCachedUserUri: vi.fn().mockResolvedValue(null)
      });
      expect(await bookingPrecheckForRun(BIZ, RUN, d, stdDb())).toMatchObject({
        reason: "calendly_refused"
      });
    }
  });
});

describe("bookingPrecheckForRun multi-account (several linked Calendly)", () => {
  it("a REFUSED first account does not stop the search; the second account's booking is found", async () => {
    const CONN_LIZ = {
      provider: "calendly" as const,
      providerConfigKey: "calendly-direct",
      connectionId: "cx-liz"
    };
    const request = vi.fn(
      async (
        _b: string,
        conn: { connectionId: string },
        config: { endpoint: string }
      ) => {
        // James's token is revoked: every call on his connection refuses.
        if (conn.connectionId === "cx-1") return null;
        if (config.endpoint === "/users/me") {
          return { data: { resource: { uri: USER_URI } } };
        }
        return { data: { collection: [{ uri: "e-liz" }] } };
      }
    );
    const d = deps({
      request: request as never,
      listCalendlyConnections: vi.fn().mockResolvedValue([CONN, CONN_LIZ]),
      getCachedUserUri: vi.fn().mockResolvedValue(null)
    });
    const result = await bookingPrecheckForRun(BIZ, RUN, d, stdDb());
    expect(result.booked).toBe(true);
  });

  it("only when EVERY account refuses does the check degrade to calendly_refused", async () => {
    const CONN_LIZ = {
      provider: "calendly" as const,
      providerConfigKey: "calendly-direct",
      connectionId: "cx-liz"
    };
    const d = deps({
      request: vi.fn().mockResolvedValue(null),
      listCalendlyConnections: vi.fn().mockResolvedValue([CONN, CONN_LIZ]),
      getCachedUserUri: vi.fn().mockResolvedValue(null)
    });
    expect(await bookingPrecheckForRun(BIZ, RUN, d, stdDb())).toMatchObject({
      booked: false,
      reason: "calendly_refused"
    });
  });

  it("finds a booking on the SECOND account when the first has none", async () => {
    const CONN_LIZ = {
      provider: "calendly" as const,
      providerConfigKey: "calendly-direct",
      connectionId: "cx-liz"
    };
    const seen: string[] = [];
    const request = vi.fn(
      async (
        _b: string,
        conn: { connectionId: string },
        config: { endpoint: string }
      ) => {
        if (config.endpoint === "/users/me") {
          return { data: { resource: { uri: `${USER_URI}-${conn.connectionId}` } } };
        }
        seen.push(conn.connectionId);
        // James's calendar is empty; Liz's holds the booking.
        return conn.connectionId === "cx-liz"
          ? { data: { collection: [{ uri: "e-liz" }] } }
          : { data: { collection: [] } };
      }
    );
    const d = deps({
      request: request as never,
      listCalendlyConnections: vi.fn().mockResolvedValue([CONN, CONN_LIZ]),
      getCachedUserUri: vi.fn().mockResolvedValue(null)
    });
    const result = await bookingPrecheckForRun(BIZ, RUN, d, stdDb());
    expect(result.booked).toBe(true);
    // cx-1 lists twice (email filter, then the phone-scan fallback) before
    // the search moves on to Liz's account.
    expect(seen).toEqual(["cx-1", "cx-1", "cx-liz"]);
  });
});

describe("bookingPrecheckForRun email path", () => {
  it("books on an invitee_email-filtered hit and fires the goal machinery", async () => {
    const d = deps({ request: emailPathRequest(1) as never });
    const result = await bookingPrecheckForRun(BIZ, RUN, d, stdDb());
    expect(result).toEqual({ booked: true, jumpedRuns: 1, reason: "booked", calendarUnread: false });
    expect(d.fireGoals).toHaveBeenCalledWith(expect.anything(), BIZ, [
      {
        status: "active",
        email: "tim@trustyourtalent.ca",
        text_reminder_number: "+17808039935"
      }
    ]);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        event: "ai_flow_booking_precheck_hit",
        payload: { run_id: RUN, jumped_runs: 1 }
      })
    );
  });

  it("calendly_refused when the email listing is refused", async () => {
    const d = deps({ request: vi.fn().mockResolvedValue(null), getCachedUserUri: vi.fn().mockResolvedValue(USER_URI) });
    expect(await bookingPrecheckForRun(BIZ, RUN, d, stdDb())).toMatchObject({
      reason: "calendly_refused"
    });
  });

  it("books but reports zero jumps when goal firing fails (booked stands)", async () => {
    const d = deps({
      request: emailPathRequest(1) as never,
      fireGoals: vi.fn().mockRejectedValue(new Error("goal sad"))
    });
    const result = await bookingPrecheckForRun(BIZ, RUN, d, stdDb());
    expect(result).toEqual({ booked: true, jumpedRuns: 0, reason: "booked", calendarUnread: false });
    expect(logger.warn).toHaveBeenCalledWith(
      "booking precheck: goal firing failed (booked stands)",
      expect.objectContaining({ businessId: BIZ, runId: RUN, error: "goal sad" })
    );
  });

  it("stringifies a non-Error goal-firing failure", async () => {
    const d = deps({
      request: emailPathRequest(1) as never,
      fireGoals: vi.fn().mockRejectedValue("goal string sad")
    });
    const result = await bookingPrecheckForRun(BIZ, RUN, d, stdDb());
    expect(result).toEqual({ booked: true, jumpedRuns: 0, reason: "booked", calendarUnread: false });
    expect(logger.warn).toHaveBeenCalledWith(
      "booking precheck: goal firing failed (booked stands)",
      expect.objectContaining({ error: "goal string sad" })
    );
  });

  it("treats an email listing without a collection as no email hit", async () => {
    const request = vi.fn(async (_b: string, _c: unknown, config: { endpoint: string; params?: Record<string, string> }) => {
      if (config.params?.invitee_email) return { data: {} }; // no collection key
      if (config.endpoint === "/scheduled_events") return { data: {} }; // phone listing: none
      throw new Error(`unexpected: ${config.endpoint}`);
    });
    const d = deps({ request: request as never });
    const result = await bookingPrecheckForRun(BIZ, RUN, d, stdDb());
    expect(result).toEqual({ booked: false, jumpedRuns: 0, reason: "no_booking_found", calendarUnread: false });
  });
});

describe("bookingPrecheckForRun phone path", () => {
  /** Run whose context has a phone but NO email → phone path only. */
  const phoneOnlyDb = () =>
    stdDb({ run: { data: runRow({ vars: { lead_phone: "+17808039935" } }) } });

  it("matches an invitee SMS number country-code-tolerantly", async () => {
    const request = vi.fn(async (_b: string, _c: unknown, config: { endpoint: string; params?: Record<string, string> }) => {
      if (config.endpoint === "/scheduled_events") {
        expect(config.params?.count).toBe(String(PRECHECK_EVENT_SCAN));
        return { data: { collection: [{ uri: "https://api.calendly.com/scheduled_events/EV1" }, { no_uri: true }] } };
      }
      expect(config.endpoint).toBe("/scheduled_events/EV1/invitees");
      return {
        data: {
          collection: [
            { status: "canceled", text_reminder_number: "+17808039935" },
            { status: "active" }, // no number
            { status: "active", text_reminder_number: "780-803-9935" } // national format
          ]
        }
      };
    });
    const d = deps({ request: request as never });
    const result = await bookingPrecheckForRun(BIZ, RUN, d, phoneOnlyDb());
    expect(result).toEqual({ booked: true, jumpedRuns: 1, reason: "booked", calendarUnread: false });
    expect(d.fireGoals).toHaveBeenCalledWith(expect.anything(), BIZ, [
      { status: "active", text_reminder_number: "+17808039935" }
    ]);
  });

  it("falls from an empty email path into the phone path", async () => {
    const request = vi.fn(async (_b: string, _c: unknown, config: { endpoint: string; params?: Record<string, string> }) => {
      if (config.endpoint === "/scheduled_events" && config.params?.invitee_email) {
        return { data: { collection: [] } };
      }
      if (config.endpoint === "/scheduled_events") {
        return { data: { collection: [{ uri: "https://api.calendly.com/scheduled_events/EV1" }] } };
      }
      return { data: { collection: [{ status: "active", text_reminder_number: "+17808039935" }] } };
    });
    const d = deps({ request: request as never });
    const result = await bookingPrecheckForRun(BIZ, RUN, d, stdDb());
    expect(result.booked).toBe(true);
  });

  it("calendly_refused when the phone-path listing is refused", async () => {
    const request = vi.fn(async (_b: string, _c: unknown, config: { endpoint: string; params?: Record<string, string> }) =>
      config.params?.invitee_email ? { data: { collection: [] } } : null
    );
    const d = deps({ request: request as never });
    expect(await bookingPrecheckForRun(BIZ, RUN, d, stdDb())).toMatchObject({
      reason: "calendly_refused"
    });
  });

  it("skips refused invitee fetches and answers no_booking_found", async () => {
    const request = vi.fn(async (_b: string, _c: unknown, config: { endpoint: string }) => {
      if (config.endpoint === "/scheduled_events") {
        return {
          data: {
            collection: [
              { uri: "https://api.calendly.com/scheduled_events/EV1" },
              { uri: "https://api.calendly.com/scheduled_events/EV2" }
            ]
          }
        };
      }
      if (config.endpoint === "/scheduled_events/EV1/invitees") return null; // refused
      return { data: { collection: [{ status: "active", text_reminder_number: "+15555550000" }] } };
    });
    const d = deps({ request: request as never });
    const result = await bookingPrecheckForRun(BIZ, RUN, d, phoneOnlyDb());
    expect(result).toEqual({ booked: false, jumpedRuns: 0, reason: "no_booking_found", calendarUnread: false });
    expect(d.fireGoals).not.toHaveBeenCalled();
  });

  it("caps invitee fetches", async () => {
    const events = Array.from({ length: PRECHECK_INVITEE_FETCH_CAP + 5 }, (_, i) => ({
      uri: `https://api.calendly.com/scheduled_events/EV${i}`
    }));
    const request = vi.fn(async (_b: string, _c: unknown, config: { endpoint: string }) => {
      if (config.endpoint === "/scheduled_events") return { data: { collection: events } };
      return { data: { collection: [] } };
    });
    const d = deps({ request: request as never });
    const result = await bookingPrecheckForRun(BIZ, RUN, d, phoneOnlyDb());
    expect(result.reason).toBe("no_booking_found");
    const inviteeCalls = request.mock.calls.filter((c) =>
      (c[2] as { endpoint: string }).endpoint.endsWith("/invitees")
    );
    expect(inviteeCalls).toHaveLength(PRECHECK_INVITEE_FETCH_CAP);
  });

  it("handles an invitees payload without a collection", async () => {
    const request = vi.fn(async (_b: string, _c: unknown, config: { endpoint: string }) => {
      if (config.endpoint === "/scheduled_events") {
        return { data: { collection: [{ uri: "https://api.calendly.com/scheduled_events/EV1" }] } };
      }
      return { data: {} };
    });
    const d = deps({ request: request as never });
    const result = await bookingPrecheckForRun(BIZ, RUN, d, phoneOnlyDb());
    expect(result.reason).toBe("no_booking_found");
  });

  it("fires with an email-only synthesized invitee when the lead has no phone", async () => {
    const db = stdDb({
      run: { data: runRow({ vars: { lead_email: "tim@trustyourtalent.ca" }, trigger: {} }) }
    });
    const d = deps({ request: emailPathRequest(1) as never });
    const result = await bookingPrecheckForRun(BIZ, RUN, d, db);
    expect(result.booked).toBe(true);
    expect(d.fireGoals).toHaveBeenCalledWith(expect.anything(), BIZ, [
      { status: "active", email: "tim@trustyourtalent.ca" }
    ]);
  });
});

describe("bookingPrecheckForRun Calendly transport throw", () => {
  it("propagates a THROWING Calendly transport (unexpected bug, not a refusal)", async () => {
    // The production Calendly transport signals trouble by returning null;
    // a throw is a bug that must surface through the route's error
    // handling, exactly as before the shared-module extraction.
    const d = deps({ request: vi.fn().mockRejectedValue(new Error("calendly transport bug")) });
    await expect(bookingPrecheckForRun(BIZ, RUN, d, stdDb())).rejects.toThrow(
      "calendly transport bug"
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "booking precheck failed",
      expect.objectContaining({
        businessId: BIZ,
        runId: RUN,
        error: "calendly transport bug",
        providerCalls: 0,
        latencyMs: expect.any(Number)
      })
    );
  });

  it("logs a string throw the same way", async () => {
    const d = deps({ request: vi.fn().mockRejectedValue("calendly string") });
    await expect(bookingPrecheckForRun(BIZ, RUN, d, stdDb())).rejects.toBe("calendly string");
    expect(logger.warn).toHaveBeenCalledWith(
      "booking precheck failed",
      expect.objectContaining({ error: "calendly string" })
    );
  });
});

describe("booking precheck latency log", () => {
  function quietDeps() {
    return deps({ resolveConnection: vi.fn().mockResolvedValue(null) });
  }

  async function infoLogged(runId: string): Promise<boolean> {
    vi.mocked(logger.info).mockClear();
    await bookingPrecheckForRun(
      BIZ,
      runId,
      quietDeps(),
      stdDb({ run: { data: { ...runRow(), id: runId || RUN } } })
    );
    return vi.mocked(logger.info).mock.calls.some((call) => call[0] === "booking precheck finished");
  }

  it("samples the info line and always warns when the calendar is unread", async () => {
    vi.mocked(searchWorkspaceCalendars).mockImplementation(async (_id, _query, deps) => {
      const stats = (deps as { stats?: { providerCalls: number } } | undefined)?.stats;
      if (stats) stats.providerCalls += 6;
      return { events: [], incomplete: false, unreadable: false };
    });
    let sampled = "";
    let quiet = "";
    for (let n = 0; n < 80 && (sampled.length === 0 || quiet.length === 0); n += 1) {
      const id = `22222222-2222-4222-8222-${n.toString(16).padStart(12, "0")}`;
      const logged = await infoLogged(id);
      if (logged && sampled.length === 0) sampled = id;
      if (!logged && quiet.length === 0) quiet = id;
    }
    expect(sampled).not.toBe("");
    expect(quiet).not.toBe("");
    expect(await infoLogged("")).toBe(true);
    const clear = await bookingPrecheckForRun(
      BIZ,
      sampled,
      deps({ resolveConnection: vi.fn().mockResolvedValue(null) }),
      stdDb({ run: { data: { ...runRow(), id: sampled } } })
    );
    expect(clear.calendarUnread).toBe(false);
    expect(logger.info).toHaveBeenCalledWith(
      "booking precheck finished",
      expect.objectContaining({
        businessId: BIZ,
        runId: sampled,
        providerCalls: 6,
        calendarUnread: false,
        reason: "provider_unsupported",
        latencyMs: expect.any(Number)
      })
    );

    vi.mocked(logger.info).mockClear();
    await bookingPrecheckForRun(
      BIZ,
      quiet,
      deps({ resolveConnection: vi.fn().mockResolvedValue(null) }),
      stdDb({ run: { data: { ...runRow(), id: quiet } } })
    );
    expect(logger.info).not.toHaveBeenCalled();

    vi.mocked(searchWorkspaceCalendars).mockImplementationOnce(async (_id, _query, deps) => {
      const stats = (deps as { stats?: { providerCalls: number } } | undefined)?.stats;
      if (stats) stats.providerCalls += 2;
      return { events: [], incomplete: true, unreadable: true };
    });
    const unread = await bookingPrecheckForRun(
      BIZ,
      RUN,
      deps({ resolveConnection: vi.fn().mockResolvedValue(null) }),
      stdDb()
    );
    expect(unread.calendarUnread).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      "booking precheck finished",
      expect.objectContaining({ calendarUnread: true, providerCalls: 2, latencyMs: expect.any(Number) })
    );
  });
});

describe("bookingPrecheckForRun Vagaro arm", () => {
  const VAGARO_CONN = { provider: "vagaro" as const, providerConfigKey: "vagaro", connectionId: "vg-1" };
  const VG_ROW = { id: "vg-1", business_id: BIZ } as never;

  function upcomingAppt(overrides: Record<string, unknown> = {}) {
    return {
      id: "appt-1",
      startIso: new Date(Date.now() + 60 * 60_000).toISOString(),
      endIso: null,
      createdIso: null,
      updatedIso: null,
      status: "confirmed",
      cancelled: false,
      serviceId: null,
      serviceName: null,
      customerName: null,
      customerPhone: null,
      customerEmail: null,
      ...overrides
    };
  }

  function vagaroDeps(overrides: Partial<BookingPrecheckDeps> = {}): BookingPrecheckDeps {
    return deps({
      resolveConnection: vi.fn().mockResolvedValue(VAGARO_CONN),
      getVagaroConnection: vi.fn().mockResolvedValue(VG_ROW),
      listAppointments: vi.fn().mockResolvedValue([]),
      ...overrides
    });
  }

  it("books on a country-code-tolerant customer phone match and logs the Vagaro hit", async () => {
    const d = vagaroDeps({
      listAppointments: vi
        .fn()
        .mockResolvedValue([upcomingAppt({ customerPhone: "780-803-9935" })])
    });
    const result = await bookingPrecheckForRun(BIZ, RUN, d, stdDb());
    expect(result).toEqual({ booked: true, jumpedRuns: 1, reason: "booked", calendarUnread: false });
    expect(d.fireGoals).toHaveBeenCalledWith(expect.anything(), BIZ, [
      {
        status: "active",
        email: "tim@trustyourtalent.ca",
        text_reminder_number: "+17808039935"
      }
    ]);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_booking_precheck_hit",
        message: expect.stringContaining("Vagaro")
      })
    );
    // The listing window is [now, now + horizon].
    const args = vi.mocked(d.listAppointments!).mock.calls[0][1];
    expect(Date.parse(args.startIso)).toBeLessThanOrEqual(Date.now());
    expect(Date.parse(args.endIso)).toBeGreaterThan(Date.now());
  });

  it("books on an exact customer email match", async () => {
    const d = vagaroDeps({
      listAppointments: vi
        .fn()
        .mockResolvedValue([upcomingAppt({ customerEmail: "tim@trustyourtalent.ca" })])
    });
    expect((await bookingPrecheckForRun(BIZ, RUN, d, stdDb())).booked).toBe(true);
  });

  it("ignores canceled, past-start, unparseable, and non-matching appointments", async () => {
    const d = vagaroDeps({
      listAppointments: vi.fn().mockResolvedValue([
        upcomingAppt({ customerPhone: "+17808039935", cancelled: true }),
        upcomingAppt({
          customerPhone: "+17808039935",
          startIso: new Date(Date.now() - 60_000).toISOString()
        }),
        upcomingAppt({ customerPhone: "+17808039935", startIso: "junk" }),
        upcomingAppt({ customerPhone: "+15550001111" }),
        upcomingAppt({ customerEmail: "someone@else.com" }),
        upcomingAppt() // no identity at all
      ])
    });
    expect(await bookingPrecheckForRun(BIZ, RUN, d, stdDb())).toEqual({
      booked: false,
      jumpedRuns: 0,
      reason: "no_booking_found",
      calendarUnread: false
    });
    expect(d.fireGoals).not.toHaveBeenCalled();
  });

  it("vagaro_refused when the connection row is gone or the listing throws", async () => {
    expect(
      await bookingPrecheckForRun(
        BIZ,
        RUN,
        vagaroDeps({ getVagaroConnection: vi.fn().mockResolvedValue(null) }),
        stdDb()
      )
    ).toMatchObject({ reason: "vagaro_refused" });

    // Default (module-level) lookups: the mocked module answers undefined,
    // which reads as "no connection row" and fails open the same way.
    expect(
      await bookingPrecheckForRun(
        BIZ,
        RUN,
        deps({ resolveConnection: vi.fn().mockResolvedValue(VAGARO_CONN) }),
        stdDb()
      )
    ).toMatchObject({ reason: "vagaro_refused" });

    const d = vagaroDeps({
      listAppointments: vi.fn().mockRejectedValue(new Error("vagaro down"))
    });
    expect(await bookingPrecheckForRun(BIZ, RUN, d, stdDb())).toMatchObject({
      reason: "vagaro_refused"
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "booking precheck: vagaro lookup refused (failing open)",
      expect.objectContaining({ businessId: BIZ, error: "vagaro down" })
    );

    // Non-Error failures are stringified.
    const d2 = vagaroDeps({ listAppointments: vi.fn().mockRejectedValue("string sad") });
    await bookingPrecheckForRun(BIZ, RUN, d2, stdDb());
    expect(logger.warn).toHaveBeenCalledWith(
      "booking precheck: vagaro lookup refused (failing open)",
      expect.objectContaining({ error: "string sad" })
    );
  });
});

describe("bookingPrecheckForRun Acuity arm", () => {
  const ACUITY_CONN = {
    provider: "acuity" as const,
    providerConfigKey: "acuity",
    connectionId: "aq-1"
  };

  function acuityBooking(overrides: Record<string, unknown> = {}) {
    return {
      eventId: "appt-1",
      startIso: new Date(Date.now() + 60 * 60_000).toISOString(),
      name: "Consult",
      customerEmail: null,
      customerPhone: null,
      ...overrides
    };
  }

  function acuityDeps(overrides: Partial<BookingPrecheckDeps> = {}): BookingPrecheckDeps {
    return deps({
      resolveConnection: vi.fn().mockResolvedValue(ACUITY_CONN),
      listAcuityUpcoming: vi.fn().mockResolvedValue({ ok: true, bookings: [] }),
      ...overrides
    });
  }

  it("books on a country-code-tolerant customer phone match and logs the Acuity hit", async () => {
    const d = acuityDeps({
      listAcuityUpcoming: vi.fn().mockResolvedValue({
        ok: true,
        bookings: [acuityBooking({ customerPhone: "780-803-9935" })]
      })
    });
    const result = await bookingPrecheckForRun(BIZ, RUN, d, stdDb());
    expect(result).toEqual({ booked: true, jumpedRuns: 1, reason: "booked", calendarUnread: false });
    expect(d.fireGoals).toHaveBeenCalledWith(expect.anything(), BIZ, [
      {
        status: "active",
        email: "tim@trustyourtalent.ca",
        text_reminder_number: "+17808039935"
      }
    ]);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_booking_precheck_hit",
        message: expect.stringContaining("Acuity")
      })
    );
    // The shared adapter got the run's own identities (existence mode).
    expect(d.listAcuityUpcoming).toHaveBeenCalledWith(BIZ, {
      phones: ["+17808039935"],
      email: "tim@trustyourtalent.ca"
    });
  });

  it("books on an exact customer email match", async () => {
    const d = acuityDeps({
      listAcuityUpcoming: vi.fn().mockResolvedValue({
        ok: true,
        bookings: [acuityBooking({ customerEmail: "tim@trustyourtalent.ca" })]
      })
    });
    expect((await bookingPrecheckForRun(BIZ, RUN, d, stdDb())).booked).toBe(true);
  });

  it("no_booking_found when no listed appointment is the lead's", async () => {
    const d = acuityDeps({
      listAcuityUpcoming: vi.fn().mockResolvedValue({
        ok: true,
        bookings: [
          acuityBooking({ customerPhone: "+15550001111" }),
          acuityBooking({ customerEmail: "someone@else.com" }),
          acuityBooking() // no identity at all
        ]
      })
    });
    expect(await bookingPrecheckForRun(BIZ, RUN, d, stdDb())).toEqual({
      booked: false,
      jumpedRuns: 0,
      reason: "no_booking_found",
      calendarUnread: false
    });
    expect(d.fireGoals).not.toHaveBeenCalled();
  });

  it("acuity_refused when the lookup answers not_connected or throws (fails open)", async () => {
    expect(
      await bookingPrecheckForRun(
        BIZ,
        RUN,
        acuityDeps({
          listAcuityUpcoming: vi.fn().mockResolvedValue({ ok: false, reason: "not_connected" })
        }),
        stdDb()
      )
    ).toMatchObject({ reason: "acuity_refused" });

    // Acuity transport trouble surfaces as a throw (AcuityApiError in
    // production); the precheck fails open like the Vagaro arm.
    const d = acuityDeps({
      listAcuityUpcoming: vi.fn().mockRejectedValue(new Error("acuity down"))
    });
    expect(await bookingPrecheckForRun(BIZ, RUN, d, stdDb())).toMatchObject({
      reason: "acuity_refused"
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "booking precheck: acuity lookup refused (failing open)",
      expect.objectContaining({ businessId: BIZ, error: "acuity down" })
    );
    expect(d.fireGoals).not.toHaveBeenCalled();
  });
});

describe("bookingPrecheckForRun Cal.com arm", () => {
  const CAL_CONN = { provider: "cal" as const, providerConfigKey: "cal", connectionId: "cal-1" };

  it("books on an email match and fails open when Cal.com refuses", async () => {
    const d = deps({
      resolveConnection: vi.fn().mockResolvedValue(CAL_CONN),
      listCalUpcoming: vi.fn().mockResolvedValue({
        ok: true,
        bookings: [
          {
            eventId: "bk_1",
            startIso: new Date(Date.now() + 60 * 60_000).toISOString(),
            name: "Intro",
            customerEmail: "tim@trustyourtalent.ca",
            customerPhone: null
          }
        ]
      })
    });
    expect(await bookingPrecheckForRun(BIZ, RUN, d, stdDb())).toEqual({
      booked: true,
      jumpedRuns: 1,
      reason: "booked",
      calendarUnread: false
    });
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("Cal.com") })
    );
    const refused = deps({
      resolveConnection: vi.fn().mockResolvedValue(CAL_CONN),
      listCalUpcoming: vi.fn().mockResolvedValue({ ok: false, reason: "not_connected" })
    });
    expect(await bookingPrecheckForRun(BIZ, RUN, refused, stdDb())).toMatchObject({
      reason: "cal_refused"
    });
    const thrown = deps({
      resolveConnection: vi.fn().mockResolvedValue(CAL_CONN),
      listCalUpcoming: vi.fn().mockRejectedValue(new Error("cal down"))
    });
    expect(await bookingPrecheckForRun(BIZ, RUN, thrown, stdDb())).toMatchObject({
      reason: "cal_refused"
    });
  });
});
