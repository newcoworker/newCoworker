/**
 * Calendly booking → appointment_booked goal sweep
 * (src/lib/ai-flows/calendly-booking-goals.ts): candidate selection (goal
 * flows, jumpable runs, Calendly connection), created-lookback gating,
 * invitee → phone resolution (SMS number + email fallback + contact-row
 * fan-out), goal firing, caps, and failure isolation.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));
vi.mock("@/lib/supabase/server", () => ({ createSupabaseServiceClient: vi.fn() }));
vi.mock("@/lib/workspace/proxy", () => ({ workspaceProxyForBusiness: vi.fn() }));
vi.mock("@/lib/voice-tools/connections", () => ({
  resolveCalendarConnection: vi.fn(),
  listCalendlyCalendarConnections: vi.fn(async () => []),
  isWorkspaceCalendarProvider: (p: string) => p === "google" || p === "microsoft",
  CALENDLY_DIRECT_KEY: "calendly-direct"
}));
vi.mock("@/lib/calendar-tools/shared-calendar", () => ({ getSharedCalendar: vi.fn() }));
vi.mock("@/lib/ai-flows/db", () => ({ enqueueAiFlowRun: vi.fn() }));
vi.mock("@/lib/calendar-tools/calendly", () => ({ calendlyRequest: vi.fn() }));
vi.mock("@/lib/db/system-logs", () => {
  const recordSystemLog = vi.fn(async () => true); // pragma: allowlist secret
  return { recordSystemLog, tryRecordSystemLog: recordSystemLog };
});
vi.mock("@/lib/connections/health-monitor", () => ({
  providerCallBlocked: vi.fn(async () => false),
  recordProviderSignal: vi.fn(async () => ({
    status: "degraded",
    quiet: true, // pragma: allowlist secret
    announce: false,
    notified: false,
    reconnectPath: "/dashboard/integrations/calendly?reconnect=cx-1",
    reconnectUrl: "https://example.com/dashboard/integrations/calendly?reconnect=cx-1"
  })),
  commitPausedReauthNotice: vi.fn(async () => undefined),
  gatePausedReauthNotice: vi.fn(async () => ({
    emit: true, // pragma: allowlist secret
    reconnectPath: "/dashboard/integrations/calendly?reconnect=cx-1",
    reconnectUrl: "https://example.com/dashboard/integrations/calendly?reconnect=cx-1"
  }))
}));
vi.mock("@/lib/db/contact-emails", () => ({ findContactsByEmails: vi.fn() }));
vi.mock("@/lib/calendly/webhook-subscriptions", () => ({
  ensureCalendlyWebhookSubscription: vi
    .fn()
    .mockResolvedValue({ status: "unsupported", attempted: false })
}));

import {
  BOOKING_GOAL_FLOW_PAGE,
  BOOKING_GOAL_INVITEE_FETCH_CAP,
  BOOKING_GOAL_RUN_STATUSES,
  BOOKING_GOAL_YOUNG_RUN_MINUTES,
  bookingCreatedRecently,
  bookingStartsInFuture,
  fireBookingGoalsForInvitees,
  inviteePhoneE164,
  runIsYoung,
  sweepCalendlyBookingGoals,
  type BookingGoalSweepDeps
} from "@/lib/ai-flows/calendly-booking-goals";
import { ensureCalendlyWebhookSubscription } from "@/lib/calendly/webhook-subscriptions";
import {
  activeRunNumbersByLeadName,
  fireBookingGoalsForIdentities,
  normalizeLeadName
} from "@/lib/ai-flows/booking-goal-fire";
import { CALENDAR_CREATED_LOOKBACK_MINUTES } from "@/lib/ai-flows/calendar-poll";
import { CALENDLY_POLL_PAGE_COUNT } from "@/lib/ai-flows/calendly-poll";
import { CalendlyApiError } from "@/lib/calendly/client";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { recordSystemLog, tryRecordSystemLog } from "@/lib/db/system-logs";
import { logger } from "@/lib/logger";
import {
  commitPausedReauthNotice,
  gatePausedReauthNotice,
  providerCallBlocked,
  recordProviderSignal
} from "@/lib/connections/health-monitor";

const BIZ = "11111111-1111-4111-8111-111111111111";
const BIZ2 = "22222222-2222-4222-8222-222222222222";
const CONN = {
  provider: "calendly" as const,
  providerConfigKey: "calendly-direct",
  connectionId: "cx-1"
};
const USER_RES = { data: { resource: { uri: "https://api.calendly.com/users/U1" } } };

/** ISO string `minutes` ago (negative = in the future). */
function isoAgoMin(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

function goalFlowRow(id: string, businessId = BIZ) {
  return {
    id,
    business_id: businessId,
    definition: {
      version: 1,
      trigger: { channel: "webhook", conditions: [] },
      steps: [
        { id: "s1", type: "send_sms", to: "{{vars.lead_phone}}", body: "hi" },
        {
          id: "s_goal",
          type: "goal",
          label: "Lead replied or booked",
          events: [{ kind: "replied" }, { kind: "appointment_booked" }]
        }
      ]
    }
  };
}

function booking(uuid: string, createdIso: string, startIso?: string) {
  return {
    uri: `https://api.calendly.com/scheduled_events/${uuid}`,
    created_at: createdIso,
    ...(startIso ? { start_time: startIso } : {})
  };
}

type QueuedResult = {
  data?: unknown;
  error?: { message: string } | null;
  reject?: unknown;
};

type ChainCall = { name: string; args: unknown[] };

/**
 * Table-routed chainable client fake: each from(table) chain consumes the
 * next queued result for that table when a terminal method
 * (range/limit/maybeSingle) runs.
 */
function fakeDb(queues: Record<string, QueuedResult[]>) {
  const chains: Array<{ table: string; calls: ChainCall[] }> = [];
  const db = {
    from(table: string) {
      const rec = { table, calls: [] as ChainCall[] };
      chains.push(rec);
      const q = queues[table] ?? [];
      const finish = () => {
        const r = q.shift() ?? { data: null, error: null };
        if (r.reject) return Promise.reject(r.reject);
        return Promise.resolve({ data: r.data ?? null, error: r.error ?? null });
      };
      const chain: Record<string, (...args: unknown[]) => unknown> = {};
      for (const m of ["select", "eq", "is", "gte", "filter", "order", "in", "or"]) {
        chain[m] = (...args: unknown[]) => {
          rec.calls.push({ name: m, args });
          return chain;
        };
      }
      for (const m of ["range", "limit", "maybeSingle"]) {
        chain[m] = (...args: unknown[]) => {
          rec.calls.push({ name: m, args });
          return finish();
        };
      }
      return chain;
    }
  };
  return { db: db as never, chains };
}

function deps(overrides: Partial<BookingGoalSweepDeps> = {}): BookingGoalSweepDeps {
  return {
    request: vi.fn().mockResolvedValue(null),
    resolveConnection: vi.fn().mockResolvedValue(CONN),
    listConnections: vi.fn().mockResolvedValue([CONN]),
    applyGoal: vi.fn().mockResolvedValue({ jumpedRuns: 0 }),
    findByEmails: vi.fn().mockResolvedValue(new Map()),
    markNeedsReauth: vi.fn(async () => ({ flipped: true, emailed: false })),
    noteTransient: vi.fn(async () => undefined),
    stampHealthy: vi.fn(async () => undefined),
    getCachedUserUri: vi.fn().mockResolvedValue(null),
    persistUserUri: vi.fn().mockResolvedValue(undefined),
    pauseState: vi.fn(async () => ({ pausedCopy: null, needingReauth: [] })),
    ...overrides
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("bookingCreatedRecently", () => {
  it("is true only inside the created lookback", () => {
    const now = Date.now();
    expect(bookingCreatedRecently(new Date(now - 60_000).toISOString(), now)).toBe(true);
    expect(
      bookingCreatedRecently(
        new Date(now - (CALENDAR_CREATED_LOOKBACK_MINUTES + 1) * 60_000).toISOString(),
        now
      )
    ).toBe(false);
    // Reconnect never backfills missed hours: lookback stays 15 minutes from now.
    expect(CALENDAR_CREATED_LOOKBACK_MINUTES).toBe(15);
  });

  it("is false for missing/unparseable created timestamps", () => {
    expect(bookingCreatedRecently(undefined, Date.now())).toBe(false);
    expect(bookingCreatedRecently("not-a-date", Date.now())).toBe(false);
  });
});

describe("bookingStartsInFuture", () => {
  it("is true only for parseable future starts", () => {
    const now = Date.now();
    expect(bookingStartsInFuture(new Date(now + 60_000).toISOString(), now)).toBe(true);
    expect(bookingStartsInFuture(new Date(now - 60_000).toISOString(), now)).toBe(false);
    expect(bookingStartsInFuture(undefined, now)).toBe(false);
    expect(bookingStartsInFuture("not-a-date", now)).toBe(false);
  });
});

describe("runIsYoung", () => {
  it("is true only inside the young-run window", () => {
    const now = Date.now();
    expect(runIsYoung(new Date(now - 60_000).toISOString(), now)).toBe(true);
    expect(
      runIsYoung(new Date(now - (BOOKING_GOAL_YOUNG_RUN_MINUTES + 1) * 60_000).toISOString(), now)
    ).toBe(false);
    expect(runIsYoung(undefined, now)).toBe(false);
    expect(runIsYoung("not-a-date", now)).toBe(false);
  });
});

describe("inviteePhoneE164", () => {
  it("keeps E.164 (any country) and normalizes loose NANP", () => {
    expect(inviteePhoneE164("+17808039935")).toBe("+17808039935");
    expect(inviteePhoneE164(" +85261234567 ")).toBe("+85261234567");
    expect(inviteePhoneE164("(780) 803-9935")).toBe("+17808039935");
  });

  it("returns null for missing or implausible numbers", () => {
    expect(inviteePhoneE164(undefined)).toBeNull();
    expect(inviteePhoneE164("  ")).toBeNull();
    expect(inviteePhoneE164("12345")).toBeNull();
  });
});

describe("sweepCalendlyBookingGoals", () => {
  it("throws when the first flow-listing page fails", async () => {
    const { db } = fakeDb({ ai_flows: [{ error: { message: "boom" } }] });
    await expect(sweepCalendlyBookingGoals(db, deps())).rejects.toThrow(
      "sweepCalendlyBookingGoals: boom"
    );
  });

  it("keeps flows already listed when a LATER page fails (and logs it)", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const fullPage = Array.from({ length: BOOKING_GOAL_FLOW_PAGE }, (_, i) =>
      goalFlowRow(`f${i}`)
    );
    const { db } = fakeDb({
      ai_flows: [{ data: fullPage }, { error: { message: "page2 down" } }],
      // No jumpable runs → the business is skipped before any API call.
      ai_flow_runs: [{ data: [] }]
    });
    const d = deps();
    const result = await sweepCalendlyBookingGoals(db, d);
    expect(errSpy).toHaveBeenCalledWith(
      "sweepCalendlyBookingGoals flow listing page",
      "page2 down"
    );
    expect(result).toMatchObject({ businesses: 1, swept: 0, bookings: 0 });
    expect(d.resolveConnection).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it("returns zeros when no enabled flow watches the booking goal", async () => {
    const { db } = fakeDb({
      ai_flows: [
        {
          data: [
            {
              id: "f1",
              business_id: BIZ,
              definition: { steps: [{ id: "g", type: "goal", events: [{ kind: "replied" }] }] }
            },
            {
              id: "f2",
              business_id: BIZ,
              definition: {
                steps: [{ id: "g", type: "goal", events: [{ kind: "tag_added", tag: "Booked" }] }]
              }
            },
            { id: "f3", business_id: BIZ, definition: { steps: [{ id: "s", type: "send_sms" }] } },
            { id: "f4", business_id: BIZ, definition: { steps: "nope" } },
            { id: "f5", business_id: BIZ, definition: {} },
            { id: "f6", business_id: BIZ, definition: null }
          ]
        }
      ]
    });
    const d = deps();
    const result = await sweepCalendlyBookingGoals(db, d);
    expect(result).toEqual({ businesses: 0, swept: 0, bookings: 0, goalsFired: 0, jumpedRuns: 0 });
    expect(d.resolveConnection).not.toHaveBeenCalled();
  });

  it("uses the service client + production deps when none are injected", async () => {
    const { db } = fakeDb({ ai_flows: [{ data: null }] });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db);
    // No args at all: covers the client fallback AND the four production
    // dependency defaults (none is invoked, the listing is empty).
    const result = await sweepCalendlyBookingGoals();
    expect(result.businesses).toBe(0);
    expect(createSupabaseServiceClient).toHaveBeenCalled();
  });

  it("skips businesses without jumpable runs and non-Calendly connections", async () => {
    const { db, chains } = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1", BIZ), goalFlowRow("f2", BIZ), goalFlowRow("f3", BIZ2)] }],
      // BIZ: null rows → skip; BIZ2: a jumpable run exists.
      ai_flow_runs: [{ data: null }, { data: [{ id: "run-1" }] }]
    });
    const d = deps({
      resolveConnection: vi
        .fn()
        .mockResolvedValue({ provider: "google", providerConfigKey: "google-calendar", connectionId: "g" })
    });
    const result = await sweepCalendlyBookingGoals(db, d);
    expect(result).toMatchObject({ businesses: 2, swept: 0, bookings: 0 });
    // Both flows of BIZ land in ONE runs check; statuses are the jumpable set.
    const runsChain = chains.find((c) => c.table === "ai_flow_runs")!;
    expect(runsChain.calls.find((c) => c.name === "in" && c.args[0] === "flow_id")?.args[1]).toEqual([
      "f1",
      "f2"
    ]);
    expect(
      runsChain.calls.find((c) => c.name === "in" && c.args[0] === "status")?.args[1]
    ).toEqual([...BOOKING_GOAL_RUN_STATUSES]);
    // Only BIZ2 got as far as connection resolution (google → not swept).
    expect(d.resolveConnection).toHaveBeenCalledTimes(1);
    expect(d.resolveConnection).toHaveBeenCalledWith(BIZ2);
    expect(d.request).not.toHaveBeenCalled();
  });

  it("skips a business whose connection resolves to null", async () => {
    const { db } = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      ai_flow_runs: [{ data: [{ id: "run-1" }] }]
    });
    const d = deps({ resolveConnection: vi.fn().mockResolvedValue(null) });
    const result = await sweepCalendlyBookingGoals(db, d);
    expect(result).toMatchObject({ swept: 0 });
    expect(d.request).not.toHaveBeenCalled();
  });

  it("logs a per-business failure when the runs check errors, other tenants unaffected", async () => {
    const { db } = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1", BIZ), goalFlowRow("f2", BIZ2)] }],
      ai_flow_runs: [{ error: { message: "runs down" } }, { data: [] }],
      // Empty escalation lookback → this is a FIRST failure (a blip): warn,
      // out of the error-only System Errors feed.
      system_logs: [{ data: [] }]
    });
    const result = await sweepCalendlyBookingGoals(db, deps());
    expect(result.businesses).toBe(2);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        level: "warn",
        event: "ai_flow_booking_goal_sweep_failed",
        message: expect.stringContaining("runs down")
      })
    );
    // BIZ2 was still processed (its empty runs check just skipped it).
    expect(vi.mocked(recordSystemLog).mock.calls).toHaveLength(1);
  });

  it("escalates a REPEAT failure inside the window to error (blip-vs-outage)", async () => {
    const { db, chains } = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      ai_flow_runs: [{ error: { message: "runs down again" } }],
      // A prior failure row inside the escalation lookback: the last tick
      // failed too, this is an outage, not a blip.
      system_logs: [{ data: [{ id: "log-1" }] }]
    });
    await sweepCalendlyBookingGoals(db, deps());
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        level: "error",
        event: "ai_flow_booking_goal_sweep_failed"
      })
    );
    // The lookback queried THIS business's own failure event, time-bounded.
    const lookback = chains.find((c) => c.table === "system_logs");
    expect(lookback?.calls.find((c) => c.name === "eq" && c.args[0] === "event")?.args[1]).toBe(
      "ai_flow_booking_goal_sweep_failed"
    );
    expect(lookback?.calls.some((c) => c.name === "gte" && c.args[0] === "created_at")).toBe(true);
  });

  it("a failed or thrown escalation lookback fails toward ERROR (never misfiles an outage)", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const errored = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      ai_flow_runs: [{ error: { message: "runs down" } }],
      system_logs: [{ error: { message: "logs down" } }]
    });
    await sweepCalendlyBookingGoals(errored.db, deps());
    expect(recordSystemLog).toHaveBeenLastCalledWith(
      expect.objectContaining({ level: "error", event: "ai_flow_booking_goal_sweep_failed" })
    );

    vi.mocked(recordSystemLog).mockClear();
    const thrown = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      ai_flow_runs: [{ error: { message: "runs down" } }],
      system_logs: [{ reject: new Error("logs exploded") }]
    });
    await sweepCalendlyBookingGoals(thrown.db, deps());
    expect(recordSystemLog).toHaveBeenLastCalledWith(
      expect.objectContaining({ level: "error", event: "ai_flow_booking_goal_sweep_failed" })
    );
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it("treats a refused /users/me as a token reject, and a 2xx without resource.uri as not one", async () => {
    const refusedDb = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      ai_flow_runs: [{ data: [{ id: "run-1" }] }]
    });
    const markNeedsReauth = vi.fn(async () => ({ flipped: true, emailed: false }));
    const refused = deps({
      request: vi.fn().mockResolvedValue(null),
      markNeedsReauth
    });
    await sweepCalendlyBookingGoals(refusedDb.db, refused);
    expect(markNeedsReauth).toHaveBeenCalledWith(CONN.connectionId);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        event: "ai_flow_booking_goal_sweep_failed",
        message: expect.stringContaining("calendly_token_rejected")
      })
    );

    vi.mocked(recordSystemLog).mockClear();
    const bareDb = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      ai_flow_runs: [{ data: [{ id: "run-1" }] }]
    });
    const bareMark = vi.fn(async () => ({ flipped: true, emailed: false })); // pragma: allowlist secret
    const bare = deps({
      request: vi.fn().mockResolvedValue({ data: { resource: {} } }),
      markNeedsReauth: bareMark
    });
    await sweepCalendlyBookingGoals(bareDb.db, bare);
    expect(bareMark).not.toHaveBeenCalled();
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_booking_goal_sweep_failed",
        message: expect.stringContaining("calendly_user_uri_unavailable")
      })
    );
  });

  it("uses the cached user uri and does not require /users/me", async () => {
    const { db } = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      ai_flow_runs: [{ data: [{ id: "run-1" }] }]
    });
    const request = vi.fn(async (_b: string, _c: unknown, config: { endpoint: string }) => {
      if (config.endpoint === "/users/me") return { data: { resource: {} } };
      return { data: { collection: [] } };
    });
    const markNeedsReauth = vi.fn(async () => ({ flipped: true, emailed: false })); // pragma: allowlist secret
    const d = deps({
      request: request as never,
      markNeedsReauth,
      getCachedUserUri: vi.fn().mockResolvedValue("https://api.calendly.com/users/CACHED")
    });
    await sweepCalendlyBookingGoals(db, d);
    expect(markNeedsReauth).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalledWith(
      BIZ,
      expect.anything(),
      expect.objectContaining({ endpoint: "/users/me" })
    );
    expect(request).toHaveBeenCalledWith(
      BIZ,
      expect.anything(),
      expect.objectContaining({
        endpoint: "/scheduled_events",
        params: expect.objectContaining({ user: "https://api.calendly.com/users/CACHED" })
      })
    );
  });

  it("treats a refused scheduled-events listing as a permanent token reject", async () => {
    const { db } = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      ai_flow_runs: [{ data: [{ id: "run-1" }] }]
    });
    const request = vi.fn(async (_b: string, _c: unknown, config: { endpoint: string }) =>
      config.endpoint === "/users/me" ? USER_RES : null
    );
    const markNeedsReauth = vi.fn(async () => ({ flipped: true, emailed: false }));
    const d = deps({ request: request as never, markNeedsReauth });
    const result = await sweepCalendlyBookingGoals(db, d);
    expect(result.swept).toBe(1);
    expect(markNeedsReauth).toHaveBeenCalledWith(CONN.connectionId);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_booking_goal_sweep_failed",
        message: expect.stringContaining("calendly_token_rejected")
      })
    );
  });

  it("does not hit Calendly when every connection needs reconnect", async () => {
    const { db } = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      ai_flow_runs: [{ data: [{ id: "run-1" }] }]
    });
    const pauseState = vi.fn(async () => ({
      pausedCopy: "Paused until Calendly is reconnected.",
      needingReauth: [{ id: "cx-dead" }]
    }));
    const d = deps({
      listConnections: vi.fn().mockResolvedValue([]),
      pauseState: pauseState as never
    });
    const result = await sweepCalendlyBookingGoals(db, d);
    expect(result.swept).toBe(1);
    expect(d.request).not.toHaveBeenCalled();
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_booking_goal_sweep_paused_reauth",
        message: "Paused until Calendly is reconnected."
      })
    );
  });

  it("skips an empty connection list without a pause log when nothing needs reconnect", async () => {
    const { db } = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      ai_flow_runs: [{ data: [{ id: "run-1" }] }]
    });
    const d = deps({ listConnections: vi.fn().mockResolvedValue([]) });
    const result = await sweepCalendlyBookingGoals(db, d);
    expect(result.swept).toBe(1);
    expect(d.request).not.toHaveBeenCalled();
    expect(recordSystemLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_booking_goal_sweep_paused_reauth" })
    );
  });

  it("a transient 5xx does not flip needs_reauth", async () => {
    const { db } = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      ai_flow_runs: [{ data: [{ id: "run-1" }] }]
    });
    const markNeedsReauth = vi.fn(async () => ({ flipped: true, emailed: false }));
    const noteTransient = vi.fn(async () => undefined);
    const d = deps({
      request: vi.fn().mockRejectedValue(new Error("Calendly API timed out")),
      markNeedsReauth,
      noteTransient
    });
    await sweepCalendlyBookingGoals(db, d);
    expect(markNeedsReauth).not.toHaveBeenCalled();
    expect(noteTransient).not.toHaveBeenCalled();
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_booking_goal_sweep_failed",
        message: expect.stringContaining("timed out")
      })
    );
  });

  it("suppresses a repeat paused warning and puts the reconnect URL on the one that sends", async () => {
    const pauseState = vi.fn(async () => ({
      pausedCopy: "Paused until Calendly is reconnected.",
      needingReauth: [{ id: "cx-1" }]
    }));
    vi.mocked(gatePausedReauthNotice).mockResolvedValueOnce({
      emit: false,
      reconnectPath: "/dashboard/integrations/calendly?reconnect=cx-1",
      reconnectUrl: "https://example.com/dashboard/integrations/calendly?reconnect=cx-1"
    });
    const hidden = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      ai_flow_runs: [{ data: [{ id: "run-1" }] }]
    });
    await sweepCalendlyBookingGoals(
      hidden.db,
      deps({ listConnections: vi.fn().mockResolvedValue([]), pauseState: pauseState as never })
    );
    expect(recordSystemLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_booking_goal_sweep_paused_reauth" })
    );

    vi.mocked(tryRecordSystemLog).mockResolvedValueOnce(false);
    vi.mocked(gatePausedReauthNotice).mockResolvedValueOnce({
      emit: true, // pragma: allowlist secret
      reconnectPath: "/dashboard/integrations/calendly?reconnect=cx-1",
      reconnectUrl: "https://example.com/dashboard/integrations/calendly?reconnect=cx-1"
    });
    await sweepCalendlyBookingGoals(
      fakeDb({
        ai_flows: [{ data: [goalFlowRow("f1")] }],
        ai_flow_runs: [{ data: [{ id: "run-1" }] }]
      }).db,
      deps({ listConnections: vi.fn().mockResolvedValue([]), pauseState: pauseState as never })
    );
    expect(commitPausedReauthNotice).not.toHaveBeenCalled();

    vi.mocked(gatePausedReauthNotice).mockResolvedValueOnce({
      emit: true, // pragma: allowlist secret // pragma: allowlist secret
      reconnectPath: "/dashboard/integrations/calendly?reconnect=cx-1",
      reconnectUrl: "https://example.com/dashboard/integrations/calendly?reconnect=cx-1"
    });
    const shown = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      ai_flow_runs: [{ data: [{ id: "run-1" }] }]
    });
    await sweepCalendlyBookingGoals(
      shown.db,
      deps({ listConnections: vi.fn().mockResolvedValue([]), pauseState: pauseState as never })
    );
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_booking_goal_sweep_paused_reauth",
        payload: expect.objectContaining({
          reconnect_url: "https://example.com/dashboard/integrations/calendly?reconnect=cx-1"
        })
      })
    );

    vi.mocked(gatePausedReauthNotice).mockResolvedValueOnce({
      emit: true, // pragma: allowlist secret
      reconnectPath: "",
      reconnectUrl: ""
    });
    const fallback = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      ai_flow_runs: [{ data: [{ id: "run-1" }] }]
    });
    await sweepCalendlyBookingGoals(
      fallback.db,
      deps({
        listConnections: vi.fn().mockResolvedValue([]),
        pauseState: vi.fn(async () => ({
          pausedCopy: "Paused until Calendly is reconnected.",
          needingReauth: []
        })) as never
      })
    );
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          reconnect_path: expect.stringContaining("/dashboard/integrations/calendly")
        })
      })
    );
  });

  it("skips a Calendly call during backoff and stays quiet on a 503", async () => {
    const { db } = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      ai_flow_runs: [{ data: [{ id: "run-1" }] }]
    });
    const request = vi.fn();
    vi.mocked(providerCallBlocked).mockResolvedValueOnce(true); // pragma: allowlist secret
    const d = deps({ request });
    await sweepCalendlyBookingGoals(db, d);
    expect(request).not.toHaveBeenCalled();

    vi.mocked(providerCallBlocked).mockResolvedValue(false);
    const second = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      ai_flow_runs: [{ data: [{ id: "run-1" }] }]
    });
    const noisy = deps({
      request: vi
        .fn()
        .mockRejectedValue(new CalendlyApiError("request_failed", "Calendly API failed (503)", 503))
    });
    await sweepCalendlyBookingGoals(second.db, noisy);
    expect(recordProviderSignal).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "calendly", status: "degraded", httpStatus: 503 })
    );
    expect(recordSystemLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_booking_goal_sweep_failed" })
    );

    vi.mocked(recordProviderSignal).mockResolvedValueOnce({
      status: "degraded",
      quiet: false,
      announce: false,
      notified: false,
      reconnectPath: "/p",
      reconnectUrl: "https://example.com/p"
    });
    const third = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      ai_flow_runs: [{ data: [{ id: "run-1" }] }]
    });
    await sweepCalendlyBookingGoals(
      third.db,
      deps({
        request: vi.fn().mockRejectedValue(new Error("Provider request failed (503)"))
      })
    );
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_booking_goal_sweep_failed" })
    );
  });

  it("a Calendly 503 notes the transient failure and does not flip", async () => {
    const { db } = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      ai_flow_runs: [{ data: [{ id: "run-1" }] }]
    });
    const markNeedsReauth = vi.fn(async () => ({ flipped: true, emailed: false })); // pragma: allowlist secret
    const noteTransient = vi.fn(async () => {
      throw new Error("note down");
    });
    const d = deps({
      request: vi
        .fn()
        .mockRejectedValue(new CalendlyApiError("request_failed", "Calendly API failed (503)", 503)),
      markNeedsReauth,
      noteTransient
    });
    await sweepCalendlyBookingGoals(db, d);
    expect(markNeedsReauth).not.toHaveBeenCalled();
    expect(noteTransient).toHaveBeenCalledWith(CONN.connectionId);
    expect(logger.warn).toHaveBeenCalledWith(
      "booking goal sweep: transient failure note failed",
      expect.objectContaining({ connectionId: CONN.connectionId, error: "Error: note down" })
    );
  });

  it("stamp/mark failures on the sweep path never take down the tick", async () => {
    const { db } = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      ai_flow_runs: [{ data: [{ id: "run-1" }] }]
    });
    const request = vi.fn(
      async (_b: string, conn: { connectionId: string }, config: { endpoint: string }) => {
        if (conn.connectionId === "cx-dead") return null;
        if (config.endpoint === "/users/me") return USER_RES;
        return { data: { collection: [] } };
      }
    );
    const d = deps({
      request: request as never,
      listConnections: vi.fn().mockResolvedValue([
        CONN,
        { provider: "calendly", providerConfigKey: "calendly-direct", connectionId: "cx-dead" }
      ]),
      stampHealthy: vi.fn(async () => {
        throw "stamp down";
      }),
      markNeedsReauth: vi.fn(async () => {
        throw new Error("mark down");
      })
    });
    const result = await sweepCalendlyBookingGoals(db, d);
    expect(result.swept).toBe(1);
    expect(recordSystemLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_booking_goal_sweep_failed" })
    );
  });

  it("young run: an old-created booking with a FUTURE start still fires (booked-then-enrolled)", async () => {
    const { db } = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      // Jumpable run created 1 minute ago → the widened firing set applies.
      ai_flow_runs: [{ data: [{ id: "run-1", created_at: isoAgoMin(1) }] }],
      contacts: [{ data: null }]
    });
    const request = vi.fn(async (_b: string, _c: unknown, config: { endpoint: string }) => {
      if (config.endpoint === "/users/me") return USER_RES;
      if (config.endpoint === "/scheduled_events") {
        return {
          data: {
            collection: [
              // Tim's shape: booked 10 hours ago, starts tomorrow.
              booking("EV-TIM", isoAgoMin(600), isoAgoMin(-24 * 60)),
              // Already happened → stale-booking policy: never fires.
              booking("EV-PAST", isoAgoMin(600), isoAgoMin(90))
            ]
          }
        };
      }
      expect(config.endpoint).toBe("/scheduled_events/EV-TIM/invitees");
      return {
        data: { collection: [{ status: "active", text_reminder_number: "+17808039935" }] }
      };
    });
    const applyGoal = vi.fn().mockResolvedValue({ jumpedRuns: 1 });
    const stampHealthy = vi.fn(async () => undefined);
    const d = deps({ request: request as never, applyGoal, stampHealthy });
    const result = await sweepCalendlyBookingGoals(db, d);
    expect(result).toMatchObject({ swept: 1, bookings: 1, goalsFired: 1, jumpedRuns: 1 });
    expect(stampHealthy).toHaveBeenCalledWith(CONN.connectionId);
    expect(applyGoal).toHaveBeenCalledWith(db, BIZ, "+17808039935", {
      kind: "appointment_booked"
    });
  });

  it("multi-account: sweeps EVERY linked Calendly, unions bookings, degrades one dead account", async () => {
    const CONN_LIZ = {
      provider: "calendly" as const,
      providerConfigKey: "calendly-direct",
      connectionId: "cx-liz"
    };
    const CONN_DEAD = {
      provider: "calendly" as const,
      providerConfigKey: "calendly-direct",
      connectionId: "cx-dead"
    };
    const { db } = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      ai_flow_runs: [{ data: [{ id: "run-1", created_at: isoAgoMin(1) }] }],
      contacts: [{ data: null }, { data: null }]
    });
    const request = vi.fn(
      async (_b: string, conn: { connectionId: string }, config: { endpoint: string }) => {
        // Non-Error transport throw (covers the String(err) warn arm).
        if (conn.connectionId === "cx-dead") throw "socket hiccup";
        if (config.endpoint === "/users/me") return USER_RES;
        if (config.endpoint === "/scheduled_events") {
          return {
            data: {
              collection: [
                conn.connectionId === "cx-liz"
                  ? booking("EV-LIZ", isoAgoMin(5), isoAgoMin(-24 * 60))
                  : booking("EV-JAMES", isoAgoMin(5), isoAgoMin(-24 * 60))
              ]
            }
          };
        }
        return {
          data: {
            collection: [
              {
                status: "active",
                text_reminder_number:
                  conn.connectionId === "cx-liz" ? "+17808039936" : "+17808039935"
              }
            ]
          }
        };
      }
    );
    const applyGoal = vi.fn().mockResolvedValue({ jumpedRuns: 1 });
    const d = deps({
      request: request as never,
      listConnections: vi.fn().mockResolvedValue([CONN, CONN_LIZ, CONN_DEAD]),
      applyGoal
    });
    const result = await sweepCalendlyBookingGoals(db, d);
    // Both live accounts' bookings fired; the dead account only warned.
    expect(result).toMatchObject({ swept: 1, bookings: 2, goalsFired: 2 });
    expect(applyGoal).toHaveBeenCalledWith(db, BIZ, "+17808039935", {
      kind: "appointment_booked"
    });
    expect(applyGoal).toHaveBeenCalledWith(db, BIZ, "+17808039936", {
      kind: "appointment_booked"
    });
  });

  it("multi-account: a QUIET account plus a dead one is not a business-level failure", async () => {
    const CONN_DEAD = {
      provider: "calendly" as const,
      providerConfigKey: "calendly-direct",
      connectionId: "cx-dead"
    };
    const { db } = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      ai_flow_runs: [{ data: [{ id: "run-1", created_at: isoAgoMin(1) }] }]
    });
    const request = vi.fn(
      async (_b: string, conn: { connectionId: string }, config: { endpoint: string }) => {
        if (conn.connectionId === "cx-dead") throw new Error("calendar_not_connected");
        if (config.endpoint === "/users/me") return USER_RES;
        // James's account reads fine but holds no fresh bookings.
        return { data: { collection: [] } };
      }
    );
    const d = deps({
      request: request as never,
      listConnections: vi.fn().mockResolvedValue([CONN, CONN_DEAD])
    });
    const result = await sweepCalendlyBookingGoals(db, d);
    // The quiet read counts as a success, so the dead account only warns.
    expect(result).toMatchObject({ swept: 1, bookings: 0, goalsFired: 0 });
    expect(recordSystemLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_booking_goal_sweep_failed" })
    );
  });

  it("no young run: the same old future-start booking stays out of the firing set", async () => {
    const { db } = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      // Newest jumpable run is older than the young window.
      ai_flow_runs: [
        { data: [{ id: "run-1", created_at: isoAgoMin(BOOKING_GOAL_YOUNG_RUN_MINUTES + 10) }] }
      ]
    });
    const request = vi.fn(async (_b: string, _c: unknown, config: { endpoint: string }) => {
      if (config.endpoint === "/users/me") return USER_RES;
      if (config.endpoint === "/scheduled_events") {
        return { data: { collection: [booking("EV-TIM", isoAgoMin(600), isoAgoMin(-24 * 60))] } };
      }
      throw new Error(`unexpected invitee fetch: ${config.endpoint}`);
    });
    const d = deps({ request: request as never });
    const result = await sweepCalendlyBookingGoals(db, d);
    expect(result).toMatchObject({ swept: 1, bookings: 0, goalsFired: 0 });
  });

  it("counts zero fresh bookings without firing anything", async () => {
    const { db } = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1", BIZ), goalFlowRow("f2", BIZ2)] }],
      ai_flow_runs: [{ data: [{ id: "run-1" }] }, { data: [{ id: "run-2" }] }]
    });
    const request = vi.fn(async (biz: string, _c: unknown, config: { endpoint: string }) => {
      if (config.endpoint === "/users/me") return USER_RES;
      // BIZ2's listing carries no collection at all, still zero bookings.
      if (biz === BIZ2) return { data: {} };
      return {
        data: {
          collection: [
            booking("EV-OLD", isoAgoMin(CALENDAR_CREATED_LOOKBACK_MINUTES + 5)),
            { created_at: isoAgoMin(1) }, // no uri → ignored
            { uri: "https://api.calendly.com/scheduled_events/EV-X" } // no created_at → ignored
          ]
        }
      };
    });
    const d = deps({ request: request as never });
    const result = await sweepCalendlyBookingGoals(db, d);
    expect(result).toMatchObject({ swept: 2, bookings: 0, goalsFired: 0 });
    expect(d.applyGoal).not.toHaveBeenCalled();
  });

  it("resolves fresh bookings' invitees to numbers and fires the goal (full fan-out)", async () => {
    const { db, chains } = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      ai_flow_runs: [{ data: [{ id: "run-1" }] }],
      contacts: [
        // Union for +17808039935: primary + a merged alias.
        { data: { customer_e164: "+17808039935", alias_e164s: ["+15870000001"] } },
        // Union for the email-resolved +16025550000: a thin row with null
        // primary and no alias array degrades to the seed alone.
        { data: { customer_e164: null } }
      ]
    });
    const request = vi.fn(async (_b: string, _c: unknown, config: { endpoint: string }) => {
      if (config.endpoint === "/users/me") return USER_RES;
      if (config.endpoint === "/scheduled_events") {
        return { data: { collection: [booking("EV1", isoAgoMin(2))] } };
      }
      expect(config.endpoint).toBe("/scheduled_events/EV1/invitees");
      return {
        data: {
          collection: [
            {
              status: "active",
              text_reminder_number: "(780) 803-9935",
              email: "Tim@Example.com "
            },
            { status: "canceled", text_reminder_number: "+19998887777" },
            { status: "active", text_reminder_number: "junk", email: "" }
          ]
        }
      };
    });
    const findByEmails = vi
      .fn()
      .mockResolvedValue(
        new Map([["tim@example.com", { customerE164: "+16025550000", displayName: "Tim" }]])
      );
    const applyGoal = vi
      .fn()
      .mockResolvedValueOnce({ jumpedRuns: 1 })
      .mockResolvedValue({ jumpedRuns: 0 });
    const d = deps({ request: request as never, findByEmails, applyGoal });
    const result = await sweepCalendlyBookingGoals(db, d);

    // Email matching is case-insensitive and trimmed; one scan per business.
    expect(findByEmails).toHaveBeenCalledWith(BIZ, ["tim@example.com"], db);
    // Fired numbers: normalized SMS phone + its alias + the email-resolved
    // primary; the canceled invitee's number never fires.
    const fired = applyGoal.mock.calls.map((c) => c[2]);
    expect(fired).toEqual(
      expect.arrayContaining(["+17808039935", "+15870000001", "+16025550000"])
    );
    expect(fired).toHaveLength(3);
    expect(applyGoal.mock.calls[0][3]).toEqual({ kind: "appointment_booked" });
    expect(result).toMatchObject({
      swept: 1,
      bookings: 1,
      goalsFired: 3,
      jumpedRuns: 1
    });
    // The swept business also got a webhook fast-path upgrade attempt
    // (module default, cooldown/plan gating live inside ensure).
    expect(ensureCalendlyWebhookSubscription).toHaveBeenCalledWith(
      BIZ,
      CONN,
      { request: request as never },
      db
    );
    // The jump landed → an info log tells the owner what happened.
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        level: "info",
        event: "ai_flow_goal_jumped_booking",
        payload: { bookings: 1, jumped_runs: 1 }
      })
    );
    // The contact union looked up primary OR alias membership.
    const contactChain = chains.find((c) => c.table === "contacts")!;
    expect(contactChain.calls.find((c) => c.name === "or")?.args[0]).toBe(
      "customer_e164.eq.+17808039935,alias_e164s.cs.{+17808039935}"
    );
  });

  it("skips the jumped-runs info log when nothing jumped", async () => {
    const { db } = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      ai_flow_runs: [{ data: [{ id: "run-1" }] }],
      contacts: [{ data: null }]
    });
    const request = vi.fn(async (_b: string, _c: unknown, config: { endpoint: string }) => {
      if (config.endpoint === "/users/me") return USER_RES;
      if (config.endpoint === "/scheduled_events") {
        return { data: { collection: [booking("EV1", isoAgoMin(1))] } };
      }
      return {
        data: { collection: [{ status: "active", text_reminder_number: "+17808039935" }] }
      };
    });
    const d = deps({ request: request as never });
    const result = await sweepCalendlyBookingGoals(db, d);
    expect(result).toMatchObject({ goalsFired: 1, jumpedRuns: 0 });
    expect(recordSystemLog).not.toHaveBeenCalled();
  });

  it("defers a booking whose invitee fetch is refused (warn, keep going)", async () => {
    const { db } = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      ai_flow_runs: [{ data: [{ id: "run-1" }] }],
      contacts: [{ data: null }]
    });
    const request = vi.fn(async (_b: string, _c: unknown, config: { endpoint: string }) => {
      if (config.endpoint === "/users/me") return USER_RES;
      if (config.endpoint === "/scheduled_events") {
        // EV1 listed first but created LATER, the sweep must walk EV2
        // (closer to aging out of the lookback) first.
        return {
          data: { collection: [booking("EV1", isoAgoMin(1)), booking("EV2", isoAgoMin(5))] }
        };
      }
      if (config.endpoint === "/scheduled_events/EV1/invitees") return null; // refused
      return {
        data: { collection: [{ status: "active", text_reminder_number: "+17808039935" }] }
      };
    });
    const d = deps({ request: request as never });
    const result = await sweepCalendlyBookingGoals(db, d);
    expect(logger.warn).toHaveBeenCalledWith(
      "booking goal sweep: invitee fetch refused; retried next tick",
      expect.objectContaining({ businessId: BIZ })
    );
    // EV2's invitee still fired, and oldest-created went first.
    expect(result).toMatchObject({ bookings: 2, goalsFired: 1 });
    const inviteeCalls = vi
      .mocked(request)
      .mock.calls.map((c) => (c[2] as { endpoint: string }).endpoint)
      .filter((e) => e.endsWith("/invitees"));
    expect(inviteeCalls).toEqual([
      "/scheduled_events/EV2/invitees",
      "/scheduled_events/EV1/invitees"
    ]);
  });

  it("caps invitee fetches per tick and records overflow (full page + cap)", async () => {
    const { db } = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      ai_flow_runs: [{ data: [{ id: "run-1" }] }]
    });
    const fresh = Array.from({ length: BOOKING_GOAL_INVITEE_FETCH_CAP + 1 }, (_, i) =>
      booking(`EV${i}`, isoAgoMin(1))
    );
    expect(fresh.length).toBeGreaterThanOrEqual(CALENDLY_POLL_PAGE_COUNT);
    const request = vi.fn(async (_b: string, _c: unknown, config: { endpoint: string }) => {
      if (config.endpoint === "/users/me") return USER_RES;
      if (config.endpoint === "/scheduled_events") return { data: { collection: fresh } };
      return { data: {} }; // invitees payload without a collection
    });
    const d = deps({ request: request as never });
    const result = await sweepCalendlyBookingGoals(db, d);
    expect(result.bookings).toBe(BOOKING_GOAL_INVITEE_FETCH_CAP + 1);
    // users/me + listing + capped invitee fetches.
    expect(vi.mocked(request).mock.calls).toHaveLength(2 + BOOKING_GOAL_INVITEE_FETCH_CAP);
    // A full listing page AND the fetch cap both surfaced as overflow.
    const overflows = vi
      .mocked(recordSystemLog)
      .mock.calls.filter(
        (c) => (c[0] as { event: string }).event === "ai_flow_booking_goal_sweep_overflow"
      );
    expect(overflows).toHaveLength(2);
    expect(overflows.map((c) => (c[0] as { message: string }).message)).toEqual([
      expect.stringContaining("full page"),
      expect.stringContaining("invitee-fetch cap")
    ]);
  });

  it("degrades the contact-number union to the seed on error or throw", async () => {
    const { db } = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      ai_flow_runs: [{ data: [{ id: "run-1" }] }],
      contacts: [
        { error: { message: "contacts down" } },
        { reject: new Error("network sad") },
        { reject: "string sad" }
      ]
    });
    const request = vi.fn(async (_b: string, _c: unknown, config: { endpoint: string }) => {
      if (config.endpoint === "/users/me") return USER_RES;
      if (config.endpoint === "/scheduled_events") {
        return { data: { collection: [booking("EV1", isoAgoMin(1))] } };
      }
      return {
        data: {
          collection: [
            { status: "active", text_reminder_number: "+17808039935" },
            { status: "active", text_reminder_number: "+16025550000" },
            { status: "active", text_reminder_number: "+16045551212" }
          ]
        }
      };
    });
    const d = deps({ request: request as never });
    const result = await sweepCalendlyBookingGoals(db, d);
    // All seeds still fired despite the union lookups failing.
    expect(result.goalsFired).toBe(3);
    expect(logger.warn).toHaveBeenCalledWith(
      "booking goal fire: contact number union failed",
      expect.objectContaining({ businessId: BIZ, error: "contacts down" })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "booking goal fire: contact number union threw",
      expect.objectContaining({ businessId: BIZ, error: "network sad" })
    );
    // A non-Error throw is stringified, never rethrown.
    expect(logger.warn).toHaveBeenCalledWith(
      "booking goal fire: contact number union threw",
      expect.objectContaining({ businessId: BIZ, error: "string sad" })
    );
  });

  it("honors an injected webhook upgrader and skips it for non-swept businesses", async () => {
    const { db } = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1", BIZ), goalFlowRow("f2", BIZ2)] }],
      // BIZ has a jumpable run; BIZ2 does not (ensure must not run for it).
      ai_flow_runs: [{ data: [{ id: "run-1" }] }, { data: [] }]
    });
    const request = vi.fn(async (_b: string, _c: unknown, config: { endpoint: string }) => {
      if (config.endpoint === "/users/me") return USER_RES;
      return { data: { collection: [] } };
    });
    const ensureWebhook = vi.fn().mockResolvedValue({ status: "active", attempted: false });
    const d = deps({ request: request as never, ensureWebhook });
    await sweepCalendlyBookingGoals(db, d);
    expect(ensureWebhook).toHaveBeenCalledTimes(1);
    expect(ensureWebhook).toHaveBeenCalledWith(BIZ, CONN, { request }, db);
    expect(ensureCalendlyWebhookSubscription).not.toHaveBeenCalled();
  });

  it("stringifies a non-Error per-business failure", async () => {
    const { db } = fakeDb({
      ai_flows: [{ data: [goalFlowRow("f1")] }],
      ai_flow_runs: [{ data: [{ id: "run-1" }] }]
    });
    const d = deps({ resolveConnection: vi.fn().mockRejectedValue("weird") });
    await sweepCalendlyBookingGoals(db, d);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_booking_goal_sweep_failed",
        message: "Calendly booking-goal sweep failed: weird"
      })
    );
  });
});

describe("fireBookingGoalsForInvitees (direct, production defaults)", () => {
  it("fires with the default goal applier when no deps are injected", async () => {
    // The real applyGoalEvent runs against the fake client: its candidate-
    // run lookup returns no rows, so it no-ops safely (never throws).
    const { db } = fakeDb({
      contacts: [{ data: null }],
      ai_flow_runs: [{ data: null }]
    });
    const out = await fireBookingGoalsForInvitees(db as never, BIZ, [
      { status: "active", text_reminder_number: "+17808039935" }
    ]);
    expect(out).toEqual({ goalsFired: 1, jumpedRuns: 0 });
  });

  it("drops null entries from raw API JSON alongside canceled invitees", async () => {
    const { db } = fakeDb({});
    const out = await fireBookingGoalsForInvitees(db as never, BIZ, [
      null as never,
      { status: "canceled", text_reminder_number: "+17808039935" }
    ]);
    expect(out).toEqual({ goalsFired: 0, jumpedRuns: 0 });
  });

  it("maps an email-only invitee to a phone-less identity (email path only)", async () => {
    const { db } = fakeDb({});
    const findByEmails = vi.fn().mockResolvedValue(new Map());
    const out = await fireBookingGoalsForInvitees(
      db as never,
      BIZ,
      [{ status: "active", email: "no-phone@example.com" }],
      { findByEmails }
    );
    expect(out).toEqual({ goalsFired: 0, jumpedRuns: 0 });
    expect(findByEmails).toHaveBeenCalledWith(BIZ, ["no-phone@example.com"], db);
  });
});

describe("normalizeLeadName", () => {
  it("collapses formatting and refuses anything under two tokens", () => {
    expect(normalizeLeadName("  Patricia   JONES ")).toBe("patricia jones");
    expect(normalizeLeadName("Will schiller")).toBe("will schiller");
    // Real August bookings arrived under bare first names. Matching a lead on
    // one of these would collide across unrelated people, so they are refused
    // outright rather than matched loosely.
    for (const single of ["Ahmet", "Joy", "Arif", "Minh", "  Joy  "]) {
      expect(normalizeLeadName(single)).toBeNull();
    }
    expect(normalizeLeadName("")).toBeNull();
    expect(normalizeLeadName(null)).toBeNull();
    expect(normalizeLeadName(undefined)).toBeNull();
  });
});

describe("activeRunNumbersByLeadName", () => {
  const RUNS = [
    { context: { vars: { lead_name: "Patricia Jones", lead_phone: "+16049058930" } } },
    { context: { vars: { lead_name: "patricia   jones", lead_phone: "6049058930" } } },
    { context: { vars: { lead_name: "Someone Else", lead_phone: "+15551110000" } } },
    { context: { vars: { lead_name: "Patricia Jones" } } },
    { context: {} },
    {}
  ];

  it("returns the lead numbers of live runs whose name matches, deduped", async () => {
    const { db, chains } = fakeDb({ ai_flow_runs: [{ data: RUNS }] });
    expect(await activeRunNumbersByLeadName(db, BIZ, " PATRICIA  jones ")).toEqual([
      "+16049058930"
    ]);
    // Loose NANP formatting normalizes onto the same number, so the second
    // run does not produce a duplicate goal.
    // Exactly the statuses applyGoalEvent can jump, imported not restated:
    // awaiting_call belongs here (a lead who books mid AI-call), and a
    // status it cannot jump would be a wasted scan.
    const statuses = chains[0].calls.find((c) => c.name === "in");
    expect(statuses?.args[1]).toEqual(["queued", "awaiting_reply", "awaiting_call"]);
  });

  it("never scans for a name it would not be safe to match on", async () => {
    const { db, chains } = fakeDb({ ai_flow_runs: [{ data: RUNS }] });
    expect(await activeRunNumbersByLeadName(db, BIZ, "Joy")).toEqual([]);
    // The single-token guard short-circuits BEFORE the query, so a bare first
    // name cannot even read the run table.
    expect(chains.length).toBe(0);
  });

  it("treats an empty run table as no match", async () => {
    const { db } = fakeDb({ ai_flow_runs: [{ data: null }] });
    expect(await activeRunNumbersByLeadName(db, BIZ, "Patricia Jones")).toEqual([]);
  });

  it("degrades to no match on a read error or a throw", async () => {
    const errored = fakeDb({ ai_flow_runs: [{ error: { message: "boom" } }] });
    expect(await activeRunNumbersByLeadName(errored.db, BIZ, "Patricia Jones")).toEqual([]);
    const threw = fakeDb({ ai_flow_runs: [{ reject: new Error("down") }] });
    expect(await activeRunNumbersByLeadName(threw.db, BIZ, "Patricia Jones")).toEqual([]);
    const threwNonError = fakeDb({ ai_flow_runs: [{ reject: "plain" }] });
    expect(await activeRunNumbersByLeadName(threwNonError.db, BIZ, "Patricia Jones")).toEqual([]);
  });
});

describe("fireBookingGoalsForIdentities: the name fallback", () => {
  const patricia = {
    phone: null,
    email: "kissmediagroup@gmail.com",
    name: "Patricia Jones"
  };
  // A FACTORY, not a shared literal: fakeDb consumes its queues with
  // shift(), so a shared object would leave later tests with an empty queue
  // and fail a correct implementation.
  const liveRun = () => ({
    ai_flow_runs: [
      { data: [{ context: { vars: { lead_name: "Patricia Jones", lead_phone: "+16049058930" } } }] }
    ],
    contacts: [{ data: { customer_e164: "+16049058930", alias_e164s: [] } }]
  });

  beforeEach(() => vi.mocked(recordSystemLog).mockReset());

  it("stops the ladder for a booking whose email matches no contact", async () => {
    // The exact Patricia Jones case: booked as kissmediagroup@gmail.com with
    // no phone while her lead record said paojones@hotmail.com. Before this,
    // she was invisible and the nudge ladder sold to her for three days.
    const { db } = fakeDb(liveRun());
    const applyGoal = vi.fn().mockResolvedValue({ jumpedRuns: 1 });
    const result = await fireBookingGoalsForIdentities(db, BIZ, [patricia], {
      applyGoal,
      findByEmails: vi.fn().mockResolvedValue(new Map()),
      ingestBookingEvent: vi.fn(),
      recordLog: vi.fn()
    });
    expect(applyGoal).toHaveBeenCalledWith(db, BIZ, "+16049058930", {
      kind: "appointment_booked"
    });
    expect(result.jumpedRuns).toBe(1);
  });

  it("does not reach for the name when a real identifier already worked", async () => {
    // Phone present: the fallback must not run at all, so no run scan happens.
    const withPhone = fakeDb({ contacts: [{ data: null }] });
    await fireBookingGoalsForIdentities(
      withPhone.db,
      BIZ,
      [{ phone: "+16049058930", email: null, name: "Patricia Jones" }],
      {
        applyGoal: vi.fn().mockResolvedValue({ jumpedRuns: 0 }),
        findByEmails: vi.fn().mockResolvedValue(new Map()),
        ingestBookingEvent: vi.fn(),
        recordLog: vi.fn()
      }
    );
    expect(withPhone.chains.some((c) => c.table === "ai_flow_runs")).toBe(false);

    // Email that DID resolve to a contact: likewise no fallback.
    const withEmail = fakeDb({ contacts: [{ data: null }] });
    await fireBookingGoalsForIdentities(withEmail.db, BIZ, [patricia], {
      applyGoal: vi.fn().mockResolvedValue({ jumpedRuns: 0 }),
      findByEmails: vi
        .fn()
        .mockResolvedValue(
          new Map([["kissmediagroup@gmail.com", { customerE164: "+16049058930" }]])
        ),
      ingestBookingEvent: vi.fn(),
      recordLog: vi.fn()
    });
    expect(withEmail.chains.some((c) => c.table === "ai_flow_runs")).toBe(false);
  });

  it("records every name match for audit", async () => {
    // This is the one path that identifies a person without a unique key, so
    // it must never be silent.
    const { db } = fakeDb(liveRun());
    const recordLog = vi.fn();
    await fireBookingGoalsForIdentities(db, BIZ, [patricia], {
      applyGoal: vi.fn().mockResolvedValue({ jumpedRuns: 1 }),
      findByEmails: vi.fn().mockResolvedValue(new Map()),
      ingestBookingEvent: vi.fn(),
      recordLog
    });
    const logged = recordLog.mock.calls[0][0];
    expect(logged.event).toBe("ai_flow_booking_goal_name_match");
    expect(logged.level).toBe("warn");
    expect(logged.payload.matches).toEqual([
      { name: "Patricia Jones", number: "+16049058930" }
    ]);
  });

  it("skips an identity that carries no name at all", async () => {
    // Vagaro and Acuity observers may not supply one. That identity simply
    // has no fallback available; it must not scan or throw.
    const { db, chains } = fakeDb({});
    await fireBookingGoalsForIdentities(db, BIZ, [{ phone: null, email: null }], {
      applyGoal: vi.fn().mockResolvedValue({ jumpedRuns: 0 }),
      findByEmails: vi.fn().mockResolvedValue(new Map()),
      ingestBookingEvent: vi.fn(),
      recordLog: vi.fn()
    });
    expect(chains.some((c) => c.table === "ai_flow_runs")).toBe(false);
  });

  it("stays silent when nothing was matched by name", async () => {
    const { db } = fakeDb({ ai_flow_runs: [{ data: [] }] });
    const recordLog = vi.fn();
    await fireBookingGoalsForIdentities(db, BIZ, [patricia], {
      applyGoal: vi.fn().mockResolvedValue({ jumpedRuns: 0 }),
      findByEmails: vi.fn().mockResolvedValue(new Map()),
      ingestBookingEvent: vi.fn(),
      recordLog
    });
    expect(recordLog).not.toHaveBeenCalled();
  });

  it("falls back per identity, so one identified invitee does not mask another", async () => {
    // A booking can carry several invitees. The known one must not suppress
    // the fallback for the unknown one.
    const { db } = fakeDb(liveRun());
    const applyGoal = vi.fn().mockResolvedValue({ jumpedRuns: 1 });
    await fireBookingGoalsForIdentities(
      db,
      BIZ,
      [{ phone: "+15551112222", email: null, name: "Known Person" }, patricia],
      {
        applyGoal,
        findByEmails: vi.fn().mockResolvedValue(new Map()),
        ingestBookingEvent: vi.fn(),
        recordLog: vi.fn()
      }
    );
    const fired = applyGoal.mock.calls.map((c) => c[2]);
    expect(fired).toContain("+16049058930");
    expect(fired).toContain("+15551112222");
  });
});
