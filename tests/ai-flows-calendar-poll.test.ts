import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({ createSupabaseServiceClient: vi.fn() }));
vi.mock("@/lib/workspace/proxy", () => ({ workspaceProxyForBusiness: vi.fn() }));
vi.mock("@/lib/voice-tools/connections", () => ({
  resolveCalendarConnection: vi.fn(),
  // Empty by default. Calendly tests that still need an account stub
  // listCalendlyCalendarConnections; a rejected primary is not reused.
  listCalendlyCalendarConnections: vi.fn(async () => []),
  // Pure helper, real behavior inline so the guards under test stay honest.
  isWorkspaceCalendarProvider: (p: string) => p === "google" || p === "microsoft"
}));
vi.mock("@/lib/calendar-tools/shared-calendar", () => ({ getSharedCalendar: vi.fn() }));
vi.mock("@/lib/ai-flows/db", () => ({ enqueueAiFlowRun: vi.fn() }));
vi.mock("@/lib/db/system-logs", () => {
  const recordSystemLog = vi.fn(async () => true); // pragma: allowlist secret
  return { recordSystemLog, tryRecordSystemLog: recordSystemLog };
});
vi.mock("@/lib/notifications/dispatch", () => ({ dispatchUrgentNotification: vi.fn() }));
vi.mock("@/lib/ai-flows/calendly-poll", () => ({
  fetchCalendlyCandidateEvents: vi.fn()
}));
vi.mock("@/lib/ai-flows/acuity-poll", () => ({
  fetchAcuityCandidateEvents: vi.fn()
}));
vi.mock("@/lib/ai-flows/vagaro-poll", () => ({
  fetchVagaroCandidateEvents: vi.fn()
}));
vi.mock("@/lib/calendly/reauth", () => ({
  markCalendlyConnectionNeedsReauth: vi.fn(async () => ({ flipped: true, emailed: true })),
  noteCalendlyTransientFailure: vi.fn(async () => undefined),
  stampCalendlyConnectionHealthy: vi.fn(async () => undefined)
}));
vi.mock("@/lib/connections/reauth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/connections/reauth")>();
  return {
    ...actual,
    markConnectionNeedsReauth: vi.fn(async () => ({ flipped: true, emailed: true })),
    stampConnectionHealthy: vi.fn(async () => undefined)
  };
});
vi.mock("@/lib/db/calendly-connections", () => ({
  calendlyCalendarPauseState: vi.fn(async () => ({ pausedCopy: null, needingReauth: [] }))
}));
vi.mock("@/lib/connections/health-monitor", () => ({
  providerCallBlocked: vi.fn(async () => false),
  recordProviderSignal: vi.fn(async () => ({
    status: "degraded",
    quiet: true, // pragma: allowlist secret
    announce: false,
    notified: false,
    reconnectPath: "/dashboard/integrations/calendly?reconnect=cx",
    reconnectUrl: "https://example.com/dashboard/integrations/calendly?reconnect=cx"
  })),
  commitPausedReauthNotice: vi.fn(async () => undefined),
  gatePausedReauthNotice: vi.fn(async () => ({
    emit: true, // pragma: allowlist secret
    reconnectPath: "/dashboard/integrations/calendly?reconnect=cx-dead",
    reconnectUrl: "https://example.com/dashboard/integrations/calendly?reconnect=cx-dead"
  }))
}));
vi.mock("@/lib/ai-flows/calendar-account", () => ({
  resolvePinnedCalendarAccount: vi.fn(),
  listBusinessAccountEmails: vi.fn(async () => [])
}));
vi.mock("@/lib/db/contact-emails", () => ({
  findContactsByEmails: vi.fn(async () => new Map())
}));
vi.mock("@/lib/db/workspace-oauth-connections", () => ({
  getWorkspaceOAuthConnectionByNangoIds: vi.fn()
}));

import {
  CALENDAR_CREATED_LOOKBACK_MINUTES,
  CALENDAR_END_LOOKBACK_MINUTES,
  CALENDAR_POLL_MAX_EVENTS,
  CALENDAR_POLL_OWNER_ALERT_EVENT,
  CALENDAR_POLL_TICK_EVENT,
  CALENDAR_START_HORIZON_BUFFER_MINUTES,
  calendarDedupeKey,
  cancelledEventAttendee,
  eventCanceledDue,
  eventCreatedDue,
  eventEndDue,
  eventStartDue,
  fireCalendarTriggersForPushedEvent,
  graphTimeIso,
  normalizeGoogleEvent,
  normalizeGraphEvent,
  pollCalendarTriggers,
  shouldRunCalendarPoll,
  stampCalendarPollTick,
  tryEnqueueCalendarRun
} from "@/lib/ai-flows/calendar-poll";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { workspaceProxyForBusiness } from "@/lib/workspace/proxy";
import {
  listCalendlyCalendarConnections,
  resolveCalendarConnection
} from "@/lib/voice-tools/connections";
import { getSharedCalendar } from "@/lib/calendar-tools/shared-calendar";
import { enqueueAiFlowRun } from "@/lib/ai-flows/db";
import { recordSystemLog, tryRecordSystemLog } from "@/lib/db/system-logs";
import { dispatchUrgentNotification } from "@/lib/notifications/dispatch";
import { fetchCalendlyCandidateEvents } from "@/lib/ai-flows/calendly-poll";
import { fetchVagaroCandidateEvents } from "@/lib/ai-flows/vagaro-poll";
import { fetchAcuityCandidateEvents } from "@/lib/ai-flows/acuity-poll";
import {
  markCalendlyConnectionNeedsReauth,
  noteCalendlyTransientFailure,
  stampCalendlyConnectionHealthy
} from "@/lib/calendly/reauth";
import { CalendlyApiError } from "@/lib/calendly/client";
import {
  markConnectionNeedsReauth,
  stampConnectionHealthy
} from "@/lib/connections/reauth";
import { calendlyCalendarPauseState } from "@/lib/db/calendly-connections";
import {
  commitPausedReauthNotice,
  gatePausedReauthNotice,
  providerCallBlocked,
  recordProviderSignal
} from "@/lib/connections/health-monitor";
import {
  listBusinessAccountEmails,
  resolvePinnedCalendarAccount
} from "@/lib/ai-flows/calendar-account";
import { findContactsByEmails } from "@/lib/db/contact-emails";
import { getWorkspaceOAuthConnectionByNangoIds } from "@/lib/db/workspace-oauth-connections";

const BIZ = "11111111-1111-4111-8111-111111111111";
const PINNED_ROW = "33333333-3333-4333-8333-333333333333";
/** workspace_oauth_connections.id: the UUID health rows are keyed by. */
const GOOGLE_ROW_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
/** workspace_oauth_connections.connection_id: the proxy id, not a UUID. */
const DIRECT_GOOGLE_CONNECTION_ID = "direct:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function resetGuestAccountMocks() {
  vi.mocked(resolvePinnedCalendarAccount).mockReset();
  vi.mocked(resolvePinnedCalendarAccount).mockResolvedValue(null);
  vi.mocked(listBusinessAccountEmails).mockReset();
  vi.mocked(listBusinessAccountEmails).mockResolvedValue([]);
  vi.mocked(findContactsByEmails).mockReset();
  vi.mocked(findContactsByEmails).mockResolvedValue(new Map());
}
const CALENDAR_POLL_PAUSED_REAUTH_EVENT = "ai_flow_calendar_poll_paused_reauth";

const googleConn = {
  provider: "google" as const,
  providerConfigKey: "google-calendar",
  connectionId: "nango-conn-1"
};
const microsoftConn = {
  provider: "microsoft" as const,
  providerConfigKey: "outlook-calendar",
  connectionId: "nango-conn-2"
};

const calendlyConn = (connectionId = "cx-calendly") => ({
  provider: "calendly" as const,
  providerConfigKey: "calendly-direct",
  connectionId
});

function flowRow(id: string, trigger: unknown, businessId = BIZ, triggers?: unknown[]) {
  return {
    id,
    business_id: businessId,
    definition: { version: 1, trigger, ...(triggers ? { triggers } : {}), steps: [] }
  };
}

const createdTrigger = (overrides: Record<string, unknown> = {}) => ({
  channel: "calendar",
  on: "event_created",
  conditions: [],
  ...overrides
});

const startTrigger = (leadMinutes: number, overrides: Record<string, unknown> = {}) => ({
  channel: "calendar",
  on: "event_start",
  leadMinutes,
  conditions: [],
  ...overrides
});

const endTrigger = (followMinutes?: number, overrides: Record<string, unknown> = {}) => ({
  channel: "calendar",
  on: "event_end",
  ...(followMinutes !== undefined ? { followMinutes } : {}),
  conditions: [],
  ...overrides
});

type LogsResult = { data: unknown[] | null; error: { message: string } | null };

/**
 * Thenable builder for the failure-path system_logs lookbacks
 * (.select().eq()/.is().gte().limit() awaited). Each from("system_logs")
 * call consumes the next queued result; the last one repeats.
 */
function systemLogsChain(queue: LogsResult[]) {
  let call = 0;
  return () => {
    const result = queue[Math.min(call, queue.length - 1)] ?? { data: [], error: null };
    call += 1;
    const chain: Record<string, unknown> = {};
    for (const m of ["select", "eq", "is", "gte", "limit"]) {
      chain[m] = vi.fn(() => chain);
    }
    chain.then = (resolve: (v: LogsResult) => unknown) => Promise.resolve(result).then(resolve);
    return chain;
  };
}

/**
 * Chainable service-client stub serving the (paged) ai_flows listing plus
 * the failure-path system_logs lookbacks (default: no recent rows, every
 * failure reads as a first failure, owner-alert dedupe finds nothing).
 */
function dbWithRange(range: ReturnType<typeof vi.fn>, logsQueue: LogsResult[] = []) {
  const order = vi.fn(() => ({ range }));
  // Listing chain: .select().eq(enabled).is(deleted_at).or(...).order().range()
  const or = vi.fn(() => ({ order }));
  const isDeleted = vi.fn(() => ({ or }));
  const eq1 = vi.fn(() => ({ is: isDeleted }));
  const flowsSelect = vi.fn(() => ({ eq: eq1 }));
  const logs = systemLogsChain(logsQueue);
  return {
    from: vi.fn((table: string) =>
      table === "system_logs" ? logs() : { select: flowsSelect }
    )
  } as never;
}

/** Single-page convenience stub (fewer rows than one page ends the loop). */
function dbWith(
  rows: unknown[] | null,
  error: { message: string } | null = null,
  logsQueue: LogsResult[] = []
) {
  return dbWithRange(vi.fn().mockResolvedValue({ data: rows, error }), logsQueue);
}

/** ISO string `minutes` from now (negative = in the past). */
function isoIn(minutes: number): string {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

describe("eventStartDue", () => {
  it("is due from leadMinutes before the start until the event begins", () => {
    const now = Date.parse("2026-07-08T12:00:00Z");
    const at = (iso: string) => ({ startIso: iso });
    expect(eventStartDue(at("2026-07-08T12:20:00Z"), 30, now)).toBe(true);
    expect(eventStartDue(at("2026-07-08T12:30:00Z"), 30, now)).toBe(true);
    // Too far out, already started, exactly-now: all not due.
    expect(eventStartDue(at("2026-07-08T12:45:00Z"), 30, now)).toBe(false);
    expect(eventStartDue(at("2026-07-08T11:55:00Z"), 30, now)).toBe(false);
    expect(eventStartDue(at("2026-07-08T12:00:00Z"), 30, now)).toBe(false);
  });
  it("is never due without a parseable start", () => {
    expect(eventStartDue({ startIso: undefined }, 30, Date.now())).toBe(false);
    expect(eventStartDue({ startIso: "not-a-date" }, 30, Date.now())).toBe(false);
  });
  it("skips all-day events (their start is a date, not a moment)", () => {
    const now = Date.parse("2026-07-08T12:00:00Z");
    expect(
      eventStartDue({ startIso: "2026-07-08T12:20:00Z", allDay: true }, 30, now)
    ).toBe(false);
  });
});

describe("eventEndDue", () => {
  const now = Date.parse("2026-07-08T12:00:00Z");
  it("is due from end + followMinutes for the bounded lookback window", () => {
    const endedAt = (iso: string) => ({ endIso: iso });
    // Ended 60 min ago with a 60-min follow → due exactly now.
    expect(eventEndDue(endedAt("2026-07-08T11:00:00Z"), 60, now)).toBe(true);
    // Ended 5 min ago, no follow → due (still inside the lookback).
    expect(eventEndDue(endedAt("2026-07-08T11:55:00Z"), 0, now)).toBe(true);
    // Not yet: the follow delay hasn't elapsed.
    expect(eventEndDue(endedAt("2026-07-08T11:55:00Z"), 30, now)).toBe(false);
    // Still in progress: the event hasn't even ended.
    expect(eventEndDue(endedAt("2026-07-08T12:30:00Z"), 0, now)).toBe(false);
    // Too old: past the lookback window (no replay of ancient appointments).
    expect(
      eventEndDue(
        endedAt(new Date(now - (CALENDAR_END_LOOKBACK_MINUTES + 1) * 60_000).toISOString()),
        0,
        now
      )
    ).toBe(false);
  });
  it("is never due without a parseable end", () => {
    expect(eventEndDue({ endIso: undefined }, 0, now)).toBe(false);
    expect(eventEndDue({ endIso: "not-a-date" }, 0, now)).toBe(false);
  });
  it("skips all-day events (their end is a date, not a moment)", () => {
    expect(eventEndDue({ endIso: "2026-07-08T11:55:00Z", allDay: true }, 0, now)).toBe(false);
  });
});

describe("eventCreatedDue", () => {
  it("fires only inside the created lookback window from now, never a stored last_healthy_at", () => {
    const now = Date.now();
    expect(eventCreatedDue({ createdIso: new Date(now - 60_000).toISOString() }, now)).toBe(true);
    expect(
      eventCreatedDue(
        {
          createdIso: new Date(
            now - (CALENDAR_CREATED_LOOKBACK_MINUTES + 1) * 60_000
          ).toISOString()
        },
        now
      )
    ).toBe(false);
    // A healthy stamp from hours ago must not widen this window (no backfill).
    expect(CALENDAR_CREATED_LOOKBACK_MINUTES).toBe(15);
  });
  it("is never due without a parseable created timestamp", () => {
    expect(eventCreatedDue({ createdIso: undefined }, Date.now())).toBe(false);
    expect(eventCreatedDue({ createdIso: "garbage" }, Date.now())).toBe(false);
  });
});

describe("eventCanceledDue", () => {
  const now = Date.parse("2026-07-08T12:00:00Z");
  it("fires only for cancelled events modified within the lookback", () => {
    expect(
      eventCanceledDue({ cancelled: true, updatedIso: "2026-07-08T11:50:00Z" }, now)
    ).toBe(true);
    // Not cancelled → never.
    expect(
      eventCanceledDue({ cancelled: false, updatedIso: "2026-07-08T11:50:00Z" }, now)
    ).toBe(false);
    // Cancelled long ago (outside the lookback) → a re-enabled flow doesn't replay it.
    expect(
      eventCanceledDue({ cancelled: true, updatedIso: "2026-07-08T09:00:00Z" }, now)
    ).toBe(false);
    // No/junk modification timestamp → never.
    expect(eventCanceledDue({ cancelled: true }, now)).toBe(false);
    expect(eventCanceledDue({ cancelled: true, updatedIso: "junk" }, now)).toBe(false);
  });
  it("the other modes skip cancelled events", () => {
    expect(
      eventStartDue(
        { startIso: "2026-07-08T12:10:00Z", cancelled: true },
        30,
        now
      )
    ).toBe(false);
    expect(eventEndDue({ endIso: "2026-07-08T11:55:00Z", cancelled: true }, 0, now)).toBe(false);
    expect(
      eventCreatedDue({ createdIso: "2026-07-08T11:55:00Z", cancelled: true }, now)
    ).toBe(false);
  });
});

describe("calendarDedupeKey", () => {
  it("keys created mode per event and start mode per occurrence", () => {
    expect(calendarDedupeKey("event_created", { id: "e1" })).toBe("cal:e1");
    expect(
      calendarDedupeKey("event_start", { id: "e1", startIso: "2026-07-08T12:20:00Z" })
    ).toBe("cal:e1:2026-07-08T12:20:00Z");
    expect(calendarDedupeKey("event_start", { id: "e1" })).toBe("cal:e1:");
  });
  it("keys end mode per occurrence, distinct from a start firing", () => {
    expect(
      calendarDedupeKey("event_end", { id: "e1", endIso: "2026-07-08T13:00:00Z" })
    ).toBe("cal:e1:end:2026-07-08T13:00:00Z");
    expect(calendarDedupeKey("event_end", { id: "e1" })).toBe("cal:e1:end:");
    expect(calendarDedupeKey("event_canceled", { id: "e1" })).toBe("cal:e1:cancelled");
  });
});

describe("normalizeGoogleEvent", () => {
  it("maps fields, all-day dates, and attendee display forms", () => {
    const ev = normalizeGoogleEvent(
      {
        id: "g1",
        summary: "Roof estimate",
        description: "Bring ladder",
        location: "12 Main St",
        created: "2026-07-08T10:00:00Z",
        organizer: { email: "owner@biz.com" },
        attendees: [
          { displayName: "Jane", email: "jane@x.com" },
          { email: "bare@x.com" },
          { displayName: "no-email-dropped" }
        ],
        start: { date: "2026-07-09" },
        end: { dateTime: "2026-07-09T15:00:00Z" }
      },
      "primary"
    );
    expect(ev).toEqual({
      id: "g1",
      allDay: true,
      title: "Roof estimate",
      description: "Bring ladder",
      location: "12 Main St",
      organizerEmail: "owner@biz.com",
      attendees: ["Jane <jane@x.com>", "bare@x.com"],
      startIso: "2026-07-09T00:00:00Z",
      endIso: "2026-07-09T15:00:00Z",
      createdIso: "2026-07-08T10:00:00Z",
      updatedIso: undefined,
      cancelled: false,
      calendar: "primary"
    });
  });

  it("keeps a Google start timeZone when the event has one", () => {
    const ev = normalizeGoogleEvent(
      {
        id: "g2",
        start: { dateTime: "2026-10-23T17:30:00-07:00", timeZone: " America/Phoenix " }
      },
      "primary"
    );
    expect(ev?.timeZone).toBe("America/Phoenix");
  });
  it("keeps cancelled events (flagged, with updatedIso), drops id-less ones, defaults missing fields", () => {
    // Cancelled events are KEPT so event_canceled mode can fire; every other
    // due-check skips them explicitly.
    expect(
      normalizeGoogleEvent(
        { id: "g1", status: "cancelled", updated: "2026-07-08T12:00:00Z" },
        "primary"
      )
    ).toMatchObject({ id: "g1", cancelled: true, updatedIso: "2026-07-08T12:00:00Z" });
    expect(normalizeGoogleEvent({}, "primary")).toBeNull();
    const bare = normalizeGoogleEvent({ id: "g2" }, "shared");
    expect(bare).toMatchObject({
      id: "g2",
      title: "",
      attendees: [],
      calendar: "shared",
      cancelled: false
    });
    expect(bare?.startIso).toBeUndefined();
  });
});

describe("graphTimeIso", () => {
  it("appends Z for UTC (explicit or defaulted), keeps suffixed values, degrades non-UTC", () => {
    expect(graphTimeIso(undefined)).toBeUndefined();
    expect(graphTimeIso({ dateTime: "2026-07-08T12:00:00.0000000", timeZone: "UTC" })).toBe(
      "2026-07-08T12:00:00.0000000Z"
    );
    expect(graphTimeIso({ dateTime: "2026-07-08T12:00:00" })).toBe("2026-07-08T12:00:00Z");
    expect(graphTimeIso({ dateTime: "2026-07-08T12:00:00Z" })).toBe("2026-07-08T12:00:00Z");
    expect(graphTimeIso({ dateTime: "2026-07-08T12:00:00+02:00" })).toBe(
      "2026-07-08T12:00:00+02:00"
    );
    expect(
      graphTimeIso({ dateTime: "2026-07-08T12:00:00", timeZone: "Pacific Standard Time" })
    ).toBe("2026-07-08T12:00:00");
  });
});

describe("normalizeGraphEvent", () => {
  it("maps fields and attendee display forms", () => {
    const ev = normalizeGraphEvent(
      {
        id: "m1",
        subject: "Estimate",
        bodyPreview: "notes",
        location: { displayName: "Office" },
        createdDateTime: "2026-07-08T10:00:00Z",
        organizer: { emailAddress: { address: "owner@biz.com" } },
        attendees: [
          { emailAddress: { name: "Jane", address: "jane@x.com" } },
          { emailAddress: { address: "bare@x.com" } },
          { emailAddress: {} }
        ],
        start: { dateTime: "2026-07-08T12:00:00", timeZone: "UTC" },
        end: { dateTime: "2026-07-08T13:00:00", timeZone: "UTC" }
      },
      "shared"
    );
    expect(ev).toMatchObject({
      id: "m1",
      title: "Estimate",
      description: "notes",
      location: "Office",
      organizerEmail: "owner@biz.com",
      attendees: ["Jane <jane@x.com>", "bare@x.com"],
      startIso: "2026-07-08T12:00:00Z",
      calendar: "shared",
      timeZone: "UTC"
    });
  });
  it("keeps cancelled events (flagged, with updatedIso), drops id-less ones, defaults a missing subject", () => {
    expect(
      normalizeGraphEvent(
        { id: "m1", isCancelled: true, lastModifiedDateTime: "2026-07-08T12:00:00Z" },
        "primary"
      )
    ).toMatchObject({ id: "m1", cancelled: true, updatedIso: "2026-07-08T12:00:00Z" });
    expect(normalizeGraphEvent({}, "primary")).toBeNull();
    expect(normalizeGraphEvent({ id: "m3" }, "primary")).toMatchObject({
      id: "m3",
      title: "",
      cancelled: false
    });
  });
  it("marks Outlook all-day events", () => {
    expect(normalizeGraphEvent({ id: "m4", isAllDay: true }, "primary")).toMatchObject({
      allDay: true
    });
    expect(normalizeGraphEvent({ id: "m5" }, "primary")).toMatchObject({ allDay: false });
  });
});

describe("pollCalendarTriggers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetGuestAccountMocks();
    vi.mocked(resolveCalendarConnection).mockResolvedValue(googleConn);
    vi.mocked(getSharedCalendar).mockResolvedValue(null);
    vi.mocked(enqueueAiFlowRun).mockResolvedValue({ id: "run-1" } as never);
    vi.mocked(calendlyCalendarPauseState).mockResolvedValue({
      pausedCopy: null,
      needingReauth: []
    });
    vi.mocked(markCalendlyConnectionNeedsReauth).mockResolvedValue({
      flipped: true,
      emailed: true
    });
    vi.mocked(stampCalendlyConnectionHealthy).mockResolvedValue(undefined);
    vi.mocked(listCalendlyCalendarConnections).mockResolvedValue([]);
    vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockResolvedValue({
      id: GOOGLE_ROW_ID
    } as never);
  });

  it("throws on a flows query error", async () => {
    await expect(pollCalendarTriggers(dbWith([], { message: "boom" }))).rejects.toThrow(
      "pollCalendarTriggers: boom"
    );
  });

  it("returns immediately when no enabled calendar-trigger flows exist", async () => {
    const res = await pollCalendarTriggers(dbWith([]));
    expect(res).toEqual({ flows: 0, businesses: 0, events: 0, enqueued: 0 });
    expect(resolveCalendarConnection).not.toHaveBeenCalled();
  });

  it("tolerates a null data payload from the flows query", async () => {
    const res = await pollCalendarTriggers(dbWith(null));
    expect(res.flows).toBe(0);
  });

  it("pages through the flow listing so flows past one page are not skipped", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => flowRow(`f${i}`, createdTrigger()));
    const page2 = [flowRow("f-last", createdTrigger())];
    const range = vi
      .fn()
      .mockResolvedValueOnce({ data: page1, error: null })
      .mockResolvedValueOnce({ data: page2, error: null });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);
    const res = await pollCalendarTriggers(dbWithRange(range));
    expect(res.flows).toBe(101);
    expect(range).toHaveBeenCalledTimes(2);
    expect(range).toHaveBeenNthCalledWith(2, 100, 199);
  });

  it("keeps flows already listed when a LATER page fails", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const page1 = Array.from({ length: 100 }, (_, i) => flowRow(`f${i}`, createdTrigger()));
    const range = vi
      .fn()
      .mockResolvedValueOnce({ data: page1, error: null })
      .mockResolvedValueOnce({ data: null, error: { message: "later page" } });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);
    const res = await pollCalendarTriggers(dbWithRange(range));
    expect(res.flows).toBe(100);
    expect(errSpy).toHaveBeenCalledWith("pollCalendarTriggers flow listing page", "later page");
    errSpy.mockRestore();
  });

  it("lazily creates a service client when none is supplied", async () => {
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(dbWith([]) as never);
    await pollCalendarTriggers();
    expect(createSupabaseServiceClient).toHaveBeenCalled();
  });

  it("skips rows whose stored trigger is not a usable calendar trigger", async () => {
    const res = await pollCalendarTriggers(
      dbWith([
        flowRow("f-sms", { channel: "sms", conditions: [] }),
        flowRow("f-bad-on", { channel: "calendar", on: "event_deleted", conditions: [] }),
        flowRow("f-no-lead", { channel: "calendar", on: "event_start", conditions: [] })
      ])
    );
    expect(res.flows).toBe(0);
  });

  it("logs and isolates a business with no calendar connection", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValueOnce(null);
    const res = await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(res).toEqual({ flows: 1, businesses: 1, events: 0, enqueued: 0 });
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_calendar_poll_failed",
        message: expect.stringContaining("calendar_not_connected")
      })
    );
  });

  it("treats a CalDAV connection as not pollable (no provider queries)", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValueOnce({
      provider: "caldav",
      providerConfigKey: "caldav",
      connectionId: "cx-caldav"
    } as never);
    const res = await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(res).toEqual({ flows: 1, businesses: 1, events: 0, enqueued: 0 });
    expect(workspaceProxyForBusiness).not.toHaveBeenCalled();
    expect(fetchCalendlyCandidateEvents).not.toHaveBeenCalled();
    expect(fetchVagaroCandidateEvents).not.toHaveBeenCalled();
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_calendar_poll_failed",
        message: expect.stringContaining("calendar_not_connected")
      })
    );
  });

  it("does not poll Setmore, because the coworker tools already created the booking", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValueOnce({
      provider: "setmore",
      providerConfigKey: "setmore",
      connectionId: "cx-setmore"
    } as never);
    const res = await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(res).toEqual({ flows: 1, businesses: 1, events: 0, enqueued: 0 });
    expect(workspaceProxyForBusiness).not.toHaveBeenCalled();
    expect(recordSystemLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_calendar_poll_failed" })
    );
  });

  it("does not poll Cal.com, because bookings arrive on the webhook", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValueOnce({
      provider: "cal",
      providerConfigKey: "cal",
      connectionId: "cx-cal"
    } as never);
    const res = await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(res).toEqual({ flows: 1, businesses: 1, events: 0, enqueued: 0 });
    expect(workspaceProxyForBusiness).not.toHaveBeenCalled();
    expect(recordSystemLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_calendar_poll_failed" })
    );
  });

  it("polls Acuity connections through the dedicated fetcher and enqueues due events", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "acuity",
      providerConfigKey: "acuity",
      connectionId: "cx-acuity"
    } as never);
    vi.mocked(fetchAcuityCandidateEvents).mockResolvedValue({
      events: [
        {
          id: "500",
          title: "Consult",
          startIso: isoIn(60),
          endIso: isoIn(90),
          attendees: ["Sam <sam@x.co>"],
          description: "customer phone: +16025550000",
          calendar: "primary" as const
        }
      ],
      overflowed: false
    });
    const res = await pollCalendarTriggers(dbWith([flowRow("f-start", startTrigger(120))]));
    expect(res).toMatchObject({ flows: 1, businesses: 1, events: 1, enqueued: 1 });
    expect(workspaceProxyForBusiness).not.toHaveBeenCalled();
    expect(fetchCalendlyCandidateEvents).not.toHaveBeenCalled();
    expect(fetchVagaroCandidateEvents).not.toHaveBeenCalled();

    // Windows derive from the flow group, exactly like the other fetchers.
    const args = vi.mocked(fetchAcuityCandidateEvents).mock.calls[0][0];
    expect(args.windows).toEqual({
      createdScan: false,
      startHorizonMinutes: 120 + CALENDAR_START_HORIZON_BUFFER_MINUTES,
      endBackMinutes: null,
      canceledScan: false
    });
  });

  it("derives the Acuity end-mode and canceled windows from the flow group", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "acuity",
      providerConfigKey: "acuity",
      connectionId: "cx-acuity"
    } as never);
    vi.mocked(fetchAcuityCandidateEvents).mockResolvedValue({ events: [], overflowed: false });
    await pollCalendarTriggers(
      dbWith([
        flowRow("f-end", endTrigger(30)),
        flowRow("f-cancel", { channel: "calendar", on: "event_canceled", conditions: [] })
      ])
    );
    const args = vi.mocked(fetchAcuityCandidateEvents).mock.calls[0][0];
    expect(args.windows).toMatchObject({
      startHorizonMinutes: null,
      endBackMinutes: 30 + CALENDAR_END_LOOKBACK_MINUTES,
      canceledScan: true
    });
    // The due filter is the poller's own logic, handed to the fetcher.
    expect(typeof args.dueFilter).toBe("function");
    expect(args.dueFilter({ id: "x", title: "t", calendar: "primary" } as never)).toBe(false);
  });

  it("runs no Acuity fetch when every flow watches only the shared calendar", async () => {
    // Acuity has no shared-calendar concept (Vagaro/Calendly parity), so a
    // shared-only flow group quietly sees nothing rather than paying for a
    // listing against a per-IP rate limit.
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "acuity",
      providerConfigKey: "acuity",
      connectionId: "cx-acuity"
    } as never);
    const res = await pollCalendarTriggers(
      dbWith([flowRow("f-shared", startTrigger(120, { calendar: "shared" }))])
    );
    expect(vi.mocked(fetchAcuityCandidateEvents)).not.toHaveBeenCalled();
    expect(res).toMatchObject({ events: 0, enqueued: 0 });
  });

  it("logs an overflow when the Acuity listing hits its cap", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "acuity",
      providerConfigKey: "acuity",
      connectionId: "cx-acuity"
    } as never);
    vi.mocked(fetchAcuityCandidateEvents).mockResolvedValue({ events: [], overflowed: true });
    await pollCalendarTriggers(dbWith([flowRow("f-start", startTrigger(120))]));
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_calendar_poll_overflow" })
    );
  });


  it("polls Vagaro connections through the dedicated fetcher and enqueues due events", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "vagaro",
      providerConfigKey: "vagaro",
      connectionId: "cx-vagaro"
    } as never);
    vi.mocked(fetchVagaroCandidateEvents).mockResolvedValue({
      events: [
        {
          id: "APPT1",
          title: "Gel Manicure",
          startIso: isoIn(60),
          endIso: isoIn(90),
          attendees: ["Dana <d@x.co>"],
          description: "customer phone: +16025550000",
          calendar: "primary" as const
        }
      ],
      overflowed: false
    });
    const res = await pollCalendarTriggers(dbWith([flowRow("f-start", startTrigger(120))]));
    expect(res).toMatchObject({ flows: 1, businesses: 1, events: 1, enqueued: 1 });
    expect(workspaceProxyForBusiness).not.toHaveBeenCalled();
    expect(fetchCalendlyCandidateEvents).not.toHaveBeenCalled();

    // Windows derive from the flow group; the due filter is the poller's own.
    const args = vi.mocked(fetchVagaroCandidateEvents).mock.calls[0][0];
    expect(args.windows).toEqual({
      createdScan: false,
      startHorizonMinutes: 120 + CALENDAR_START_HORIZON_BUFFER_MINUTES,
      endBackMinutes: null,
      canceledScan: false
    });
    expect(
      args.dueFilter({ id: "x", title: "t", startIso: isoIn(60), calendar: "primary" })
    ).toBe(true);
    expect(
      args.dueFilter({ id: "x", title: "t", startIso: isoIn(600), calendar: "primary" })
    ).toBe(false);

    // The enqueued run carries the customer context in its window text.
    const enq = vi.mocked(enqueueAiFlowRun).mock.calls[0][0];
    expect(enq).toMatchObject({
      flowId: "f-start",
      dedupeKey: expect.stringContaining("cal:APPT1:")
    });
    expect((enq.trigger as { windowText: string }).windowText).toContain(
      "customer phone: +16025550000"
    );
  });

  it("logs a Vagaro poll overflow and skips shared-only flow groups", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "vagaro",
      providerConfigKey: "vagaro",
      connectionId: "cx-vagaro"
    } as never);
    vi.mocked(fetchVagaroCandidateEvents).mockResolvedValue({ events: [], overflowed: true });
    const res = await pollCalendarTriggers(
      dbWith([
        flowRow("f-created", createdTrigger()),
        flowRow("f-end", endTrigger(30)),
        flowRow("f-canceled", { channel: "calendar", on: "event_canceled", conditions: [] }),
        flowRow("f-shared", { ...createdTrigger(), calendar: "shared" })
      ])
    );
    expect(res).toMatchObject({ events: 0, enqueued: 0 });
    // One fetch for the primary-watching flows; the shared-only flow adds none.
    expect(fetchVagaroCandidateEvents).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetchVagaroCandidateEvents).mock.calls[0][0].windows).toEqual({
      createdScan: true,
      startHorizonMinutes: null,
      endBackMinutes: 30 + CALENDAR_END_LOOKBACK_MINUTES,
      canceledScan: true
    });
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_calendar_poll_overflow",
        message: expect.stringContaining("Vagaro poll hit a listing cap")
      })
    );
  });

  it("skips the Vagaro fetch entirely when only shared-calendar flows exist", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "vagaro",
      providerConfigKey: "vagaro",
      connectionId: "cx-vagaro"
    } as never);
    const res = await pollCalendarTriggers(
      dbWith([flowRow("f-shared", { ...createdTrigger(), calendar: "shared" })])
    );
    expect(res).toMatchObject({ events: 0, enqueued: 0 });
    expect(fetchVagaroCandidateEvents).not.toHaveBeenCalled();
  });

  it("Vagaro: a permanent auth reject flips needs_reauth and does not throw", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "vagaro",
      providerConfigKey: "vagaro",
      connectionId: "cx-vagaro"
    } as never);
    vi.mocked(fetchVagaroCandidateEvents).mockRejectedValue({
      code: "auth_failed",
      status: 401
    });
    const res = await pollCalendarTriggers(dbWith([flowRow("f-start", startTrigger(120))]));
    expect(res.enqueued).toBe(0);
    expect(markConnectionNeedsReauth).toHaveBeenCalledWith("vagaro_connections", "cx-vagaro");
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: CALENDAR_POLL_PAUSED_REAUTH_EVENT,
        message: "Paused until Vagaro is reconnected."
      })
    );
  });

  it("Vagaro: calendar_not_connected pauses without flipping needs_reauth", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "vagaro",
      providerConfigKey: "vagaro",
      connectionId: "cx-vagaro"
    } as never);
    vi.mocked(fetchVagaroCandidateEvents).mockRejectedValueOnce(
      new Error("calendar_not_connected")
    );
    await pollCalendarTriggers(dbWith([flowRow("f-start", startTrigger(120))]));
    expect(markConnectionNeedsReauth).not.toHaveBeenCalled();
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: CALENDAR_POLL_PAUSED_REAUTH_EVENT,
        message: "Paused until Vagaro is reconnected."
      })
    );
  });

  it("Vagaro: a failed needs_reauth flip still pauses the tick", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "vagaro",
      providerConfigKey: "vagaro",
      connectionId: "cx-vagaro"
    } as never);
    vi.mocked(fetchVagaroCandidateEvents).mockRejectedValue({
      code: "auth_failed",
      status: 401
    });
    vi.mocked(markConnectionNeedsReauth).mockRejectedValueOnce(new Error("mark down"));
    const res = await pollCalendarTriggers(dbWith([flowRow("f-start", startTrigger(120))]));
    expect(res.enqueued).toBe(0);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: CALENDAR_POLL_PAUSED_REAUTH_EVENT })
    );
  });

  it("Vagaro: a transient 5xx does not flip needs_reauth", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "vagaro",
      providerConfigKey: "vagaro",
      connectionId: "cx-vagaro"
    } as never);
    vi.mocked(fetchVagaroCandidateEvents).mockRejectedValue({
      code: "auth_failed",
      status: 503
    });
    await expect(
      pollCalendarTriggers(dbWith([flowRow("f-start", startTrigger(120))]))
    ).resolves.toMatchObject({ enqueued: 0 });
    expect(markConnectionNeedsReauth).not.toHaveBeenCalled();
  });

  it("Acuity: a failed needs_reauth flip still pauses the tick", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "acuity",
      providerConfigKey: "acuity",
      connectionId: "cx-acuity"
    } as never);
    vi.mocked(fetchAcuityCandidateEvents).mockRejectedValue({
      code: "auth_failed",
      status: 401
    });
    vi.mocked(markConnectionNeedsReauth).mockRejectedValueOnce(new Error("mark down"));
    const res = await pollCalendarTriggers(dbWith([flowRow("f-start", startTrigger(120))]));
    expect(res.enqueued).toBe(0);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: CALENDAR_POLL_PAUSED_REAUTH_EVENT })
    );
  });

  it("Acuity: a permanent auth reject flips needs_reauth; a 5xx does not", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "acuity",
      providerConfigKey: "acuity",
      connectionId: "cx-acuity"
    } as never);
    vi.mocked(fetchAcuityCandidateEvents).mockRejectedValueOnce({
      code: "auth_failed",
      status: 401
    });
    await pollCalendarTriggers(dbWith([flowRow("f-start", startTrigger(120))]));
    expect(markConnectionNeedsReauth).toHaveBeenCalledWith("acuity_connections", "cx-acuity");

    vi.mocked(markConnectionNeedsReauth).mockClear();
    vi.mocked(fetchAcuityCandidateEvents).mockRejectedValueOnce({
      code: "request_failed",
      status: 500
    });
    await expect(
      pollCalendarTriggers(dbWith([flowRow("f-start", startTrigger(120))]))
    ).resolves.toMatchObject({ enqueued: 0 });
    expect(markConnectionNeedsReauth).not.toHaveBeenCalled();
  });

  it("stamps last_healthy_at after a successful Vagaro poll", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "vagaro",
      providerConfigKey: "vagaro",
      connectionId: "cx-vagaro"
    } as never);
    vi.mocked(fetchVagaroCandidateEvents).mockResolvedValue({ events: [], overflowed: false });
    await pollCalendarTriggers(dbWith([flowRow("f-created", createdTrigger())]));
    expect(stampConnectionHealthy).toHaveBeenCalledWith("vagaro_connections", "cx-vagaro");
  });

  it("does not fail the Vagaro poll when last_healthy_at cannot stamp", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "vagaro",
      providerConfigKey: "vagaro",
      connectionId: "cx-vagaro"
    } as never);
    vi.mocked(fetchVagaroCandidateEvents).mockResolvedValue({ events: [], overflowed: false });
    vi.mocked(stampConnectionHealthy).mockRejectedValueOnce(new Error("stamp down"));
    await expect(
      pollCalendarTriggers(dbWith([flowRow("f-created", createdTrigger())]))
    ).resolves.toMatchObject({ enqueued: 0 });
  });

  it("Acuity: calendar_not_connected pauses without flipping needs_reauth", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "acuity",
      providerConfigKey: "acuity",
      connectionId: "cx-acuity"
    } as never);
    vi.mocked(fetchAcuityCandidateEvents).mockRejectedValueOnce(
      new Error("calendar_not_connected")
    );
    await pollCalendarTriggers(dbWith([flowRow("f-start", startTrigger(120))]));
    expect(markConnectionNeedsReauth).not.toHaveBeenCalled();
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: CALENDAR_POLL_PAUSED_REAUTH_EVENT,
        message: "Paused until Acuity is reconnected."
      })
    );
  });

  it("stamps last_healthy_at after a successful Acuity poll", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "acuity",
      providerConfigKey: "acuity",
      connectionId: "cx-acuity"
    } as never);
    vi.mocked(fetchAcuityCandidateEvents).mockResolvedValue({ events: [], overflowed: false });
    await pollCalendarTriggers(dbWith([flowRow("f-created", createdTrigger())]));
    expect(stampConnectionHealthy).toHaveBeenCalledWith("acuity_connections", "cx-acuity");
  });

  it("does not fail the Acuity poll when last_healthy_at cannot stamp", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "acuity",
      providerConfigKey: "acuity",
      connectionId: "cx-acuity"
    } as never);
    vi.mocked(fetchAcuityCandidateEvents).mockResolvedValue({ events: [], overflowed: false });
    vi.mocked(stampConnectionHealthy).mockRejectedValueOnce(new Error("stamp down"));
    await expect(
      pollCalendarTriggers(dbWith([flowRow("f-created", createdTrigger())]))
    ).resolves.toMatchObject({ enqueued: 0 });
  });

  it("skips a pushed-event enqueue when the event's calendar is not watched", async () => {
    const flow = {
      key: "f1:0",
      id: "f1",
      business_id: BIZ,
      sources: ["primary" as const],
      on: "event_created" as const,
      leadMinutes: 0,
      followMinutes: 0,
      conditions: []
    };
    const ok = await tryEnqueueCalendarRun(
      dbWith([]),
      BIZ,
      flow,
      { id: "EV1", title: "t", createdIso: isoIn(-1), calendar: "shared" },
      Date.now(),
      undefined
    );
    expect(ok).toBe(0);
    expect(enqueueAiFlowRun).not.toHaveBeenCalled();
  });

  it("polls Calendly connections through the dedicated fetcher and enqueues due events", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "calendly",
      providerConfigKey: "calendly-direct",
      connectionId: "cx-calendly"
    } as never);
    vi.mocked(listCalendlyCalendarConnections).mockResolvedValue([calendlyConn()] as never);
    vi.mocked(fetchCalendlyCandidateEvents).mockResolvedValue({
      events: [
        {
          id: "EV1",
          title: "KYP Ads Free Strategy",
          startIso: isoIn(60),
          endIso: isoIn(90),
          attendees: ["Uday <u@x.co>"],
          description: "invitee timezone: America/Toronto",
          calendar: "primary" as const
        }
      ],
      overflowed: false
    });
    const res = await pollCalendarTriggers(dbWith([flowRow("f-start", startTrigger(120))]));
    expect(res).toMatchObject({ flows: 1, businesses: 1, events: 1, enqueued: 1 });
    expect(workspaceProxyForBusiness).not.toHaveBeenCalled();

    // Windows derive from the flow group; the due filter is the poller's own.
    const args = vi.mocked(fetchCalendlyCandidateEvents).mock.calls[0][0];
    expect(args.windows).toEqual({
      createdScan: false,
      startHorizonMinutes: 120 + CALENDAR_START_HORIZON_BUFFER_MINUTES,
      endBackMinutes: null,
      canceledScan: false
    });
    expect(
      args.dueFilter({ id: "x", title: "t", startIso: isoIn(60), calendar: "primary" })
    ).toBe(true);
    expect(
      args.dueFilter({ id: "x", title: "t", startIso: isoIn(600), calendar: "primary" })
    ).toBe(false);

    // The enqueued run carries the invitee context in its window text.
    const enq = vi.mocked(enqueueAiFlowRun).mock.calls[0][0];
    expect(enq).toMatchObject({ flowId: "f-start", dedupeKey: expect.stringContaining("cal:EV1:") });
    expect((enq.trigger as { windowText: string }).windowText).toContain(
      "invitee timezone: America/Toronto"
    );
    expect(stampCalendlyConnectionHealthy).toHaveBeenCalledWith("cx-calendly");
  });

  it("Calendly: polls EVERY linked account, unions + dedupes events, degrades per-account failures", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "calendly",
      providerConfigKey: "calendly-direct",
      connectionId: "cx-james"
    } as never);
    vi.mocked(listCalendlyCalendarConnections).mockResolvedValue([
      { provider: "calendly", providerConfigKey: "calendly-direct", connectionId: "cx-james" },
      { provider: "calendly", providerConfigKey: "calendly-direct", connectionId: "cx-liz" },
      { provider: "calendly", providerConfigKey: "calendly-direct", connectionId: "cx-broken" }
    ] as never);
    const ev = (id: string) => ({
      id,
      title: "VFM Strategy",
      startIso: isoIn(60),
      endIso: isoIn(90),
      attendees: [],
      description: "",
      calendar: "primary" as const
    });
    vi.mocked(fetchCalendlyCandidateEvents)
      // James's account: EV1 + EVSHARED
      .mockResolvedValueOnce({ events: [ev("EV1"), ev("EVSHARED")], overflowed: false })
      // Liz's account: EV2 + EVSHARED again (dedupe by event id)
      .mockResolvedValueOnce({ events: [ev("EV2"), ev("EVSHARED")], overflowed: false })
      // Third account's transport dies with a NON-Error throw (covers the
      // String(err) warn arm): degraded, not fatal.
      .mockRejectedValueOnce("socket hiccup");
    const res = await pollCalendarTriggers(dbWith([flowRow("f-start", startTrigger(120))]));
    // 3 unique events across the accounts; the failing account only warns.
    expect(res).toMatchObject({ businesses: 1, events: 3, enqueued: 3 });
    const conns = vi
      .mocked(fetchCalendlyCandidateEvents)
      .mock.calls.map((c) => (c[0].conn as { connectionId: string }).connectionId);
    expect(conns).toEqual(["cx-james", "cx-liz", "cx-broken"]);
  });

  it("Calendly: throws the first error when EVERY account fails (escalation contract kept)", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "calendly",
      providerConfigKey: "calendly-direct",
      connectionId: "cx-james"
    } as never);
    vi.mocked(listCalendlyCalendarConnections).mockResolvedValue([
      { provider: "calendly", providerConfigKey: "calendly-direct", connectionId: "cx-james" }
    ] as never);
    vi.mocked(fetchCalendlyCandidateEvents).mockRejectedValue(
      new Error("calendly_token_rejected")
    );
    const res = await pollCalendarTriggers(dbWith([flowRow("f-start", startTrigger(120))]));
    // The business-level failure path ran: nothing enqueued, and the poll
    // failure row carries the connection-class detail.
    expect(res).toMatchObject({ businesses: 1, events: 0, enqueued: 0 });
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_calendar_poll_failed",
        message: expect.stringContaining("calendly_token_rejected")
      })
    );
  });

  it("Calendly: derives created/end/canceled windows, logs overflow, and skips shared-only flows", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "calendly",
      providerConfigKey: "calendly",
      connectionId: "cx-calendly"
    } as never);
    vi.mocked(fetchCalendlyCandidateEvents).mockResolvedValue({ events: [], overflowed: true });
    vi.mocked(listCalendlyCalendarConnections).mockResolvedValue([
      {
        provider: "calendly",
        providerConfigKey: "calendly",
        connectionId: "cx-calendly"
      }
    ] as never);
    const res = await pollCalendarTriggers(
      dbWith([
        flowRow("f-created", createdTrigger()),
        flowRow("f-end", endTrigger(30)),
        flowRow("f-cancel", { channel: "calendar", on: "event_canceled", conditions: [] }),
        // Shared-only flow: Calendly has no shared calendar, no events for it.
        flowRow("f-shared", startTrigger(60, { calendar: "shared" }))
      ])
    );
    expect(res.enqueued).toBe(0);
    const args = vi.mocked(fetchCalendlyCandidateEvents).mock.calls[0][0];
    expect(args.windows).toEqual({
      createdScan: true,
      // The shared-only start flow contributes NO start horizon.
      startHorizonMinutes: null,
      endBackMinutes: 30 + CALENDAR_END_LOOKBACK_MINUTES,
      canceledScan: true
    });
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_calendar_poll_overflow",
        message: expect.stringContaining("Calendly poll"),
        payload: expect.objectContaining({ calendar: "primary" })
      })
    );
  });

  it("Calendly: a shared-only flow group never calls the fetcher", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "calendly",
      providerConfigKey: "calendly-direct",
      connectionId: "cx-calendly"
    } as never);
    const res = await pollCalendarTriggers(
      dbWith([flowRow("f-shared", startTrigger(60, { calendar: "shared" }))])
    );
    expect(res).toEqual({ flows: 1, businesses: 1, events: 0, enqueued: 0 });
    expect(fetchCalendlyCandidateEvents).not.toHaveBeenCalled();
  });

  it("Calendly: a fetcher failure lands in the business-level failure log", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "calendly",
      providerConfigKey: "calendly-direct",
      connectionId: "cx-calendly"
    } as never);
    vi.mocked(fetchCalendlyCandidateEvents).mockRejectedValue(
      new Error("calendar_not_connected")
    );
    vi.mocked(listCalendlyCalendarConnections).mockResolvedValue([calendlyConn()] as never);
    const res = await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(res.enqueued).toBe(0);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_calendar_poll_failed",
        message: expect.stringContaining("calendar_not_connected")
      })
    );
    expect(markCalendlyConnectionNeedsReauth).not.toHaveBeenCalled();
  });

  it("Calendly: a permanent token reject flips needs_reauth on THAT connection only", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "calendly",
      providerConfigKey: "calendly-direct",
      connectionId: "cx-james"
    } as never);
    vi.mocked(listCalendlyCalendarConnections).mockResolvedValue([
      calendlyConn("cx-james"),
      calendlyConn("cx-liz")
    ] as never);
    vi.mocked(fetchCalendlyCandidateEvents)
      .mockRejectedValueOnce(new Error("calendly_token_rejected"))
      .mockResolvedValueOnce({
        events: [
          {
            id: "EV-LIZ",
            title: "Liz booking",
            startIso: isoIn(60),
            calendar: "primary" as const
          }
        ],
        overflowed: false
      });
    const res = await pollCalendarTriggers(dbWith([flowRow("f-start", startTrigger(120))]));
    expect(markCalendlyConnectionNeedsReauth).toHaveBeenCalledTimes(1);
    expect(markCalendlyConnectionNeedsReauth).toHaveBeenCalledWith("cx-james");
    expect(stampCalendlyConnectionHealthy).toHaveBeenCalledWith("cx-liz");
    expect(res.enqueued).toBe(1);
  });

  it("Calendly: a transient 5xx does not flip needs_reauth", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "calendly",
      providerConfigKey: "calendly-direct",
      connectionId: "cx-calendly"
    } as never);
    vi.mocked(listCalendlyCalendarConnections).mockResolvedValue([calendlyConn()] as never);
    vi.mocked(fetchCalendlyCandidateEvents).mockRejectedValue(
      new Error("Calendly API GET /scheduled_events failed (500)")
    );
    await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(markCalendlyConnectionNeedsReauth).not.toHaveBeenCalled();
    expect(noteCalendlyTransientFailure).not.toHaveBeenCalled();
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_calendar_poll_failed",
        message: expect.stringContaining("500")
      })
    );
  });

  it("Calendly: empty active list does not fall back to the rejected primary", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "calendly",
      providerConfigKey: "calendly-direct",
      connectionId: "cx-dead"
    } as never);
    vi.mocked(listCalendlyCalendarConnections).mockResolvedValue([]);
    vi.mocked(calendlyCalendarPauseState).mockResolvedValue({
      pausedCopy: "Paused until Calendly is reconnected.",
      needingReauth: [{ id: "cx-dead" }] as never
    });
    const res = await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(fetchCalendlyCandidateEvents).not.toHaveBeenCalled();
    expect(res.enqueued).toBe(0);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_calendar_poll_paused_reauth",
        message: "Paused until Calendly is reconnected."
      })
    );
    expect(recordSystemLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_calendar_poll_failed" })
    );
  });

  it("does not remember a paused Calendly warning when the log row is not stored", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "calendly",
      providerConfigKey: "calendly-direct",
      connectionId: "cx-dead"
    } as never);
    vi.mocked(listCalendlyCalendarConnections).mockResolvedValue([]);
    vi.mocked(calendlyCalendarPauseState).mockResolvedValue({
      pausedCopy: "Paused until Calendly is reconnected.",
      needingReauth: [{ id: "cx-dead" }] as never
    });
    vi.mocked(tryRecordSystemLog).mockResolvedValueOnce(false);
    await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(commitPausedReauthNotice).not.toHaveBeenCalled();
  });

  it("Calendly: calendar_not_connected becomes a paused log when every PAT needs reconnect", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue(null);
    vi.mocked(calendlyCalendarPauseState).mockResolvedValue({
      pausedCopy: "Paused until Calendly is reconnected.",
      needingReauth: [{ id: "cx-dead" }] as never
    });
    const res = await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(res.enqueued).toBe(0);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_calendar_poll_paused_reauth" })
    );
    expect(recordSystemLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_calendar_poll_failed" })
    );
  });

  it("Calendly: stamp/mark failures on the poll path never take down the tick", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "calendly",
      providerConfigKey: "calendly-direct",
      connectionId: "cx-james"
    } as never);
    vi.mocked(listCalendlyCalendarConnections).mockResolvedValue([
      calendlyConn("cx-james"),
      calendlyConn("cx-liz")
    ] as never);
    vi.mocked(stampCalendlyConnectionHealthy).mockRejectedValueOnce("stamp down");
    vi.mocked(markCalendlyConnectionNeedsReauth).mockRejectedValueOnce(new Error("mark down"));
    vi.mocked(fetchCalendlyCandidateEvents)
      .mockResolvedValueOnce({ events: [], overflowed: false })
      .mockRejectedValueOnce(new Error("calendly_token_rejected"));
    const res = await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(res.enqueued).toBe(0);
    expect(stampCalendlyConnectionHealthy).toHaveBeenCalled();
    expect(markCalendlyConnectionNeedsReauth).toHaveBeenCalledWith("cx-liz");
  });

  it("Calendly: a 2xx without resource.uri does not flip needs_reauth", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "calendly",
      providerConfigKey: "calendly-direct",
      connectionId: "cx-calendly"
    } as never);
    vi.mocked(listCalendlyCalendarConnections).mockResolvedValue([calendlyConn()] as never);
    vi.mocked(fetchCalendlyCandidateEvents).mockRejectedValue(
      new Error("calendly_user_uri_unavailable")
    );
    await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(markCalendlyConnectionNeedsReauth).not.toHaveBeenCalled();
    expect(noteCalendlyTransientFailure).not.toHaveBeenCalled();
  });

  it("Calendly: a paused log is skipped when the reconnect notice was already sent", async () => {
    vi.mocked(gatePausedReauthNotice).mockResolvedValueOnce({
      emit: false,
      reconnectPath: "/dashboard/integrations/calendly?reconnect=cx-dead",
      reconnectUrl: "https://example.com/dashboard/integrations/calendly?reconnect=cx-dead"
    });
    vi.mocked(resolveCalendarConnection).mockResolvedValue(calendlyConn("cx-dead") as never);
    vi.mocked(listCalendlyCalendarConnections).mockResolvedValue([] as never);
    vi.mocked(calendlyCalendarPauseState).mockResolvedValue({
      pausedCopy: "Paused until Calendly is reconnected.",
      needingReauth: [{ id: "cx-dead" }] as never
    });
    await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(recordSystemLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_calendar_poll_paused_reauth" })
    );
  });

  it("Calendly: the first paused log carries the one-click reconnect URL", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue(calendlyConn("cx-dead") as never);
    vi.mocked(listCalendlyCalendarConnections).mockResolvedValue([] as never);
    vi.mocked(calendlyCalendarPauseState).mockResolvedValue({
      pausedCopy: "Paused until Calendly is reconnected.",
      needingReauth: [{ id: "cx-dead" }] as never
    });
    await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_calendar_poll_paused_reauth",
        payload: expect.objectContaining({
          reconnect_url: "https://example.com/dashboard/integrations/calendly?reconnect=cx-dead"
        })
      })
    );

    vi.mocked(gatePausedReauthNotice).mockResolvedValueOnce({
      emit: true, // pragma: allowlist secret
      reconnectPath: "",
      reconnectUrl: ""
    });
    vi.mocked(calendlyCalendarPauseState).mockResolvedValue({
      pausedCopy: "Paused until Calendly is reconnected.",
      needingReauth: []
    });
    await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_calendar_poll_paused_reauth",
        payload: expect.objectContaining({
          reconnect_path: expect.stringContaining("/dashboard/integrations/calendly")
        })
      })
    );
  });

  it("Calendly: a 503 is quiet and a backoff skips the provider call", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue(calendlyConn() as never);
    vi.mocked(listCalendlyCalendarConnections).mockResolvedValue([calendlyConn()] as never);
    vi.mocked(providerCallBlocked).mockResolvedValueOnce(true); // pragma: allowlist secret // pragma: allowlist secret
    await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(fetchCalendlyCandidateEvents).not.toHaveBeenCalled();
    expect(recordSystemLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_calendar_poll_failed" })
    );

    vi.mocked(providerCallBlocked).mockResolvedValue(false);
    vi.mocked(recordProviderSignal).mockResolvedValueOnce({
      status: "degraded",
      quiet: false,
      announce: false,
      notified: false,
      reconnectPath: "/p",
      reconnectUrl: "https://example.com/p"
    });
    vi.mocked(fetchCalendlyCandidateEvents).mockRejectedValue(
      new CalendlyApiError("request_failed", "Calendly API failed (503)", 503)
    );
    await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_calendar_poll_failed" })
    );

    vi.mocked(noteCalendlyTransientFailure).mockClear();
    vi.mocked(fetchCalendlyCandidateEvents).mockRejectedValueOnce(
      new Error("Provider request timed out")
    );
    await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(noteCalendlyTransientFailure).not.toHaveBeenCalled();
  });

  it("Google: a 503 is recorded and does not become a poll failure, and backoff skips the fetch", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue(googleConn as never);
    vi.mocked(providerCallBlocked).mockResolvedValueOnce(true); // pragma: allowlist secret
    await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(workspaceProxyForBusiness).not.toHaveBeenCalled();

    vi.mocked(providerCallBlocked).mockResolvedValue(false);
    vi.mocked(workspaceProxyForBusiness).mockRejectedValue(
      new Error("Provider request failed (503)")
    );
    await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(recordProviderSignal).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "google", status: "degraded", httpStatus: 503 })
    );
    expect(recordProviderSignal).not.toHaveBeenCalledWith(
      expect.objectContaining({ provider: "google", status: "healthy" })
    );
    expect(recordSystemLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_calendar_poll_failed" })
    );

    vi.mocked(recordProviderSignal).mockResolvedValueOnce({
      status: "degraded",
      quiet: false,
      announce: false,
      notified: false,
      reconnectPath: "/p",
      reconnectUrl: "https://example.com/p"
    });
    vi.mocked(workspaceProxyForBusiness).mockRejectedValueOnce(new Error("Provider unreachable"));
    await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_calendar_poll_failed",
        message: expect.stringContaining("Provider unreachable")
      })
    );
  });

  it("Google: health tracking uses the workspace row UUID, not the direct: connection id", async () => {
    const directGoogleConn = {
      provider: "google" as const,
      providerConfigKey: "google-calendar",
      connectionId: DIRECT_GOOGLE_CONNECTION_ID
    };
    vi.mocked(resolveCalendarConnection).mockResolvedValue(directGoogleConn as never);
    vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockResolvedValue({
      id: GOOGLE_ROW_ID
    } as never);

    vi.mocked(providerCallBlocked).mockResolvedValueOnce(true); // pragma: allowlist secret
    await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(getWorkspaceOAuthConnectionByNangoIds).toHaveBeenCalledWith(
      BIZ,
      "google-calendar",
      DIRECT_GOOGLE_CONNECTION_ID,
      expect.anything()
    );
    expect(providerCallBlocked).toHaveBeenCalledWith("google", GOOGLE_ROW_ID);
    expect(providerCallBlocked).not.toHaveBeenCalledWith("google", DIRECT_GOOGLE_CONNECTION_ID);
    expect(workspaceProxyForBusiness).not.toHaveBeenCalled();

    vi.mocked(providerCallBlocked).mockResolvedValue(false);
    vi.mocked(workspaceProxyForBusiness).mockRejectedValue(
      new Error("Provider request failed (503)")
    );
    await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(recordProviderSignal).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "google",
        connectionId: GOOGLE_ROW_ID,
        status: "degraded",
        httpStatus: 503
      })
    );
    expect(recordProviderSignal).not.toHaveBeenCalledWith(
      expect.objectContaining({ connectionId: DIRECT_GOOGLE_CONNECTION_ID })
    );

    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: { items: [{ id: "ev-ok", summary: "Session", created: isoIn(-1) }] }
    } as never);
    await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(recordProviderSignal).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "google",
        connectionId: GOOGLE_ROW_ID,
        status: "healthy"
      })
    );
    expect(workspaceProxyForBusiness).toHaveBeenCalledWith(
      BIZ,
      {
        connectionId: DIRECT_GOOGLE_CONNECTION_ID,
        providerConfigKey: "google-calendar"
      },
      expect.anything()
    );
  });

  it("Google: a missing workspace row skips health tracking and still polls", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "google",
      providerConfigKey: "google-calendar",
      connectionId: DIRECT_GOOGLE_CONNECTION_ID
    } as never);
    vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockResolvedValue(null);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: { items: [{ id: "ev-ok", summary: "Session", created: isoIn(-1) }] }
    } as never);
    await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(providerCallBlocked).not.toHaveBeenCalled();
    expect(recordProviderSignal).not.toHaveBeenCalled();
    expect(workspaceProxyForBusiness).toHaveBeenCalled();
  });

  it("Google: a health-row lookup failure still polls and does not pass the direct: id", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "google",
      providerConfigKey: "google",
      connectionId: DIRECT_GOOGLE_CONNECTION_ID
    } as never);
    vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockRejectedValue(new Error("lookup down"));
    vi.mocked(workspaceProxyForBusiness).mockRejectedValue(
      new Error("Provider request failed (503)")
    );
    await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(providerCallBlocked).not.toHaveBeenCalled();
    expect(recordProviderSignal).not.toHaveBeenCalled();
    expect(workspaceProxyForBusiness).toHaveBeenCalled();
  });

  it("Calendly: a 503 notes the transient failure and a note error does not stop the tick", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "calendly",
      providerConfigKey: "calendly-direct",
      connectionId: "cx-calendly"
    } as never);
    vi.mocked(listCalendlyCalendarConnections).mockResolvedValue([calendlyConn()] as never);
    vi.mocked(noteCalendlyTransientFailure).mockRejectedValueOnce("note down");
    vi.mocked(fetchCalendlyCandidateEvents).mockRejectedValue(
      new CalendlyApiError("request_failed", "Calendly API failed (503)", 503)
    );
    await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(markCalendlyConnectionNeedsReauth).not.toHaveBeenCalled();
    expect(noteCalendlyTransientFailure).toHaveBeenCalledWith("cx-calendly");
  });

  it("stringifies a non-Error failure", async () => {
    vi.mocked(resolveCalendarConnection).mockRejectedValueOnce("weird failure");
    await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("weird failure") })
    );
  });

  it("enqueues a run for a newly created Google event and evaluates conditions per flow", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({
      data: {
        items: [
          {
            id: "ev1",
            summary: "Roof estimate",
            description: "See https://leads.example/1",
            created: isoIn(-2),
            organizer: { email: "leads@rx.com" },
            start: { dateTime: isoIn(60) }
          },
          { id: "ev-old", summary: "Old", created: isoIn(-60) },
          // Cancelled events are now KEPT (flagged) for the canceled mode;
          // created-mode's due-check skips them.
          { id: "ev-cancelled", status: "cancelled", created: isoIn(-2) }
        ]
      }
    } as never);
    const res = await pollCalendarTriggers(
      dbWith([
        // conditions omitted entirely → default [] (matches every event)
        flowRow("f-match", { channel: "calendar", on: "event_created" }),
        flowRow("f-miss", createdTrigger({ conditions: [{ type: "contains", value: "nope" }] }))
      ])
    );
    expect(res).toEqual({ flows: 2, businesses: 1, events: 3, enqueued: 1 });
    // One Google list call for the primary calendar (shared doesn't exist).
    expect(workspaceProxyForBusiness).toHaveBeenCalledTimes(1);
    const endpoint = vi.mocked(workspaceProxyForBusiness).mock.calls[0][2].endpoint as string;
    expect(endpoint).toContain("/calendar/v3/calendars/primary/events?updatedMin=");
    expect(enqueueAiFlowRun).toHaveBeenCalledTimes(1);
    expect(enqueueAiFlowRun).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        flowId: "f-match",
        dedupeKey: "cal:ev1",
        trigger: expect.objectContaining({
          channel: "calendar",
          from: "leads@rx.com",
          event_title: "Roof estimate",
          calendar: "primary",
          url: "https://leads.example/1"
        })
      }),
      expect.anything()
    );
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_run_enqueued_calendar",
        message: expect.stringContaining("New calendar event")
      })
    );
  });

  it("event_canceled (Google): lists with showDeleted, fires for fresh cancellations only", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({
      data: {
        items: [
          {
            id: "ev-c1",
            summary: "Roof estimate",
            status: "cancelled",
            updated: isoIn(-2)
          },
          // Cancelled long ago → outside the lookback, never replayed.
          { id: "ev-c-old", status: "cancelled", updated: isoIn(-60) },
          // Still live → canceled mode ignores it.
          { id: "ev-live", summary: "Live", updated: isoIn(-2) }
        ]
      }
    } as never);
    const res = await pollCalendarTriggers(
      dbWith([flowRow("f-cancel", { channel: "calendar", on: "event_canceled", conditions: [] })])
    );
    expect(res.enqueued).toBe(1);
    const endpoint = vi.mocked(workspaceProxyForBusiness).mock.calls[0][2].endpoint as string;
    expect(endpoint).toContain("showDeleted=true");
    expect(enqueueAiFlowRun).toHaveBeenCalledWith(
      expect.objectContaining({ flowId: "f-cancel", dedupeKey: "cal:ev-c1:cancelled" }),
      expect.anything()
    );
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_run_enqueued_calendar",
        message: expect.stringContaining("Canceled calendar event")
      })
    );
  });

  it("hands DUE cancellations with a start to the freed-slot callback, once per event id", async () => {
    const slotStart = isoIn(120);
    const canceledItems = [
      {
        id: "ev-c1",
        summary: "Roof estimate",
        status: "cancelled",
        updated: isoIn(-2),
        start: { dateTime: slotStart },
        description: "Attendee: Joe\nPhone: +15485773546\nEmail: Joe@Acme.Com"
      },
      // Thin tombstone without a start: observed but nothing to offer.
      { id: "ev-c2", status: "cancelled", updated: isoIn(-2) },
      // Cancelled outside the lookback: not due, never offered.
      {
        id: "ev-c-old",
        status: "cancelled",
        updated: isoIn(-60),
        start: { dateTime: slotStart }
      }
    ];
    // A flow watching BOTH calendars observes the same event twice; the
    // callback still fires once per event id.
    vi.mocked(getSharedCalendar).mockResolvedValue({ calendarId: "shared-cal" } as never);
    vi.mocked(workspaceProxyForBusiness)
      .mockResolvedValueOnce({ data: { items: canceledItems } } as never)
      .mockResolvedValueOnce({ data: { items: canceledItems } } as never);
    const onCanceledEvent = vi.fn(async () => "offered");
    await pollCalendarTriggers(
      dbWith([
        flowRow("f-cancel", {
          channel: "calendar",
          on: "event_canceled",
          calendar: "both",
          conditions: []
        })
      ]),
      { onCanceledEvent }
    );
    expect(onCanceledEvent).toHaveBeenCalledTimes(1);
    // The canceled customer's identity rides along (booked events carry
    // the Phone:/Email: marker lines), so the waitlist can drop their
    // entries and never offer them their own slot.
    expect(onCanceledEvent).toHaveBeenCalledWith(BIZ, new Date(slotStart).toISOString(), {
      phones: ["+15485773546"],
      email: "joe@acme.com"
    });
  });

  it("cancelledEventAttendee derives identity from markers, attendees, or nothing", () => {
    const base = { id: "e1", title: "t", calendar: "primary" as const };
    expect(
      cancelledEventAttendee({ ...base, description: "Phone: (548) 577-3546" })
    ).toEqual({ phones: ["(548) 577-3546"], email: null });
    expect(
      cancelledEventAttendee({ ...base, description: "Email: Joe@Acme.Com" })
    ).toEqual({ phones: [], email: "joe@acme.com" });
    // No marker email: the first attendee email stands in.
    expect(
      cancelledEventAttendee({
        ...base,
        attendees: ["No Email Here", "Joe <joe@acme.com>"]
      })
    ).toEqual({ phones: [], email: "joe@acme.com" });
    // Thin tombstone: nothing identifying at all.
    expect(cancelledEventAttendee(base)).toBeUndefined();
    expect(cancelledEventAttendee({ ...base, attendees: ["nobody"] })).toBeUndefined();
  });

  it("a throwing freed-slot callback is logged and never affects the poll", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({
      data: {
        items: [
          {
            id: "ev-c1",
            summary: "Roof estimate",
            status: "cancelled",
            updated: isoIn(-2),
            start: { dateTime: isoIn(120) }
          }
        ]
      }
    } as never);
    const res = await pollCalendarTriggers(
      dbWith([flowRow("f-cancel", { channel: "calendar", on: "event_canceled", conditions: [] })]),
      {
        onCanceledEvent: vi.fn(async () => {
          throw new Error("waitlist sad");
        })
      }
    );
    expect(res.enqueued).toBe(1);
  });

  it("event_canceled (Microsoft): filters by lastModifiedDateTime and isCancelled", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValueOnce(microsoftConn as never);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({
      data: {
        value: [
          {
            id: "ms-c1",
            subject: "Estimate",
            isCancelled: true,
            lastModifiedDateTime: isoIn(-2)
          },
          { id: "ms-live", subject: "Live", lastModifiedDateTime: isoIn(-2) }
        ]
      }
    } as never);
    const res = await pollCalendarTriggers(
      dbWith([flowRow("f-cancel", { channel: "calendar", on: "event_canceled", conditions: [] })])
    );
    expect(res.enqueued).toBe(1);
    const endpoint = vi.mocked(workspaceProxyForBusiness).mock.calls[0][2].endpoint as string;
    expect(endpoint).toContain("lastModifiedDateTime%20ge%20");
    expect(enqueueAiFlowRun).toHaveBeenCalledWith(
      expect.objectContaining({ flowId: "f-cancel", dedupeKey: "cal:ms-c1:cancelled" }),
      expect.anything()
    );
  });

  it("event_canceled: tolerates empty payloads and targets the shared calendar path (Graph)", async () => {
    // Google, primary, no items key at all.
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({ data: {} } as never);
    let res = await pollCalendarTriggers(
      dbWith([flowRow("f-cancel", { channel: "calendar", on: "event_canceled", conditions: [] })])
    );
    expect(res.enqueued).toBe(0);

    // Graph, SHARED calendar (calendarId path), no value key.
    vi.clearAllMocks();
    vi.mocked(resolveCalendarConnection).mockResolvedValue(microsoftConn as never);
    vi.mocked(getSharedCalendar).mockResolvedValue({ calendarId: "shared-cal" } as never);
    vi.mocked(enqueueAiFlowRun).mockResolvedValue({ id: "run-1" } as never);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({ data: {} } as never);
    res = await pollCalendarTriggers(
      dbWith([
        flowRow("f-cancel", {
          channel: "calendar",
          on: "event_canceled",
          calendar: "shared",
          conditions: []
        })
      ])
    );
    expect(res.enqueued).toBe(0);
    const endpoint = vi.mocked(workspaceProxyForBusiness).mock.calls[0][2].endpoint as string;
    expect(endpoint).toContain("/v1.0/me/calendars/shared-cal/events");
  });

  it("event_canceled: a null proxy response reads as a rejected workspace connection (both providers)", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce(null as never);
    await pollCalendarTriggers(
      dbWith([flowRow("f-cancel", { channel: "calendar", on: "event_canceled", conditions: [] })])
    );
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("workspace_connection_rejected")
      })
    );

    vi.clearAllMocks();
    vi.mocked(resolveCalendarConnection).mockResolvedValueOnce(microsoftConn as never);
    vi.mocked(getSharedCalendar).mockResolvedValue(null);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce(null as never);
    await pollCalendarTriggers(
      dbWith([flowRow("f-cancel", { channel: "calendar", on: "event_canceled", conditions: [] })])
    );
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("workspace_connection_rejected")
      })
    );
  });

  it("fires flows whose calendar trigger lives in the EXTRA triggers array (multi-trigger OR)", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({
      data: {
        items: [
          {
            id: "ev1",
            summary: "Roof estimate",
            created: isoIn(-2),
            organizer: { email: "leads@rx.com" },
            start: { dateTime: isoIn(60) }
          }
        ]
      }
    } as never);
    const res = await pollCalendarTriggers(
      dbWith([
        // Primary is manual; the calendar trigger is one of the extras.
        flowRow("f-multi", { channel: "manual" }, BIZ, [
          { channel: "calendar", on: "event_created" }
        ]),
        // Extras with no calendar trigger anywhere → not a calendar flow.
        flowRow("f-no-cal", { channel: "manual" }, BIZ, [{ channel: "webhook", conditions: [] }])
      ])
    );
    expect(res).toEqual({ flows: 1, businesses: 1, events: 1, enqueued: 1 });
    expect(enqueueAiFlowRun).toHaveBeenCalledTimes(1);
    expect(enqueueAiFlowRun).toHaveBeenCalledWith(
      expect.objectContaining({ flowId: "f-multi", dedupeKey: "cal:ev1" }),
      expect.anything()
    );
  });

  it("enqueues a run leadMinutes before a Google event starts, keyed per occurrence", async () => {
    const startIso = isoIn(10);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({
      data: {
        items: [
          { id: "soon", summary: "Estimate", start: { dateTime: startIso } },
          { id: "later", summary: "Estimate", start: { dateTime: isoIn(45) } },
          { id: "started", summary: "Estimate", start: { dateTime: isoIn(-5) } },
          { id: "no-start", summary: "Estimate" }
        ]
      }
    } as never);
    const res = await pollCalendarTriggers(dbWith([flowRow("f1", startTrigger(30))]));
    expect(res.enqueued).toBe(1);
    const endpoint = vi.mocked(workspaceProxyForBusiness).mock.calls[0][2].endpoint as string;
    expect(endpoint).toContain("singleEvents=true");
    expect(enqueueAiFlowRun).toHaveBeenCalledWith(
      expect.objectContaining({
        flowId: "f1",
        dedupeKey: `cal:soon:${startIso}`,
        trigger: expect.objectContaining({ starts_at: startIso })
      }),
      expect.anything()
    );
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("Upcoming calendar event") })
    );
  });

  it("enqueues a run after a Google event ends, keyed per occurrence by end time", async () => {
    const endIso = isoIn(-70); // ended 70 min ago
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({
      data: {
        items: [
          {
            id: "done-appt",
            summary: "Policy review",
            start: { dateTime: isoIn(-130) },
            end: { dateTime: endIso }
          },
          // Ended too recently for the 70-min follow → not yet due.
          { id: "just-ended", summary: "Recent", end: { dateTime: isoIn(-2) } },
          // Still in progress → not due.
          { id: "ongoing", summary: "Live", end: { dateTime: isoIn(30) } }
        ]
      }
    } as never);
    const res = await pollCalendarTriggers(dbWith([flowRow("f-end", endTrigger(70))]));
    expect(res.enqueued).toBe(1);
    expect(enqueueAiFlowRun).toHaveBeenCalledWith(
      expect.objectContaining({
        flowId: "f-end",
        dedupeKey: `cal:done-appt:end:${endIso}`,
        trigger: expect.objectContaining({ ends_at: endIso })
      }),
      expect.anything()
    );
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_run_enqueued_calendar",
        message: expect.stringContaining("Completed calendar event")
      })
    );
  });

  it("sizes the recently-ended fetch window to the largest follow + lookback", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({ data: { items: [] } } as never);
    const before = Date.now();
    await pollCalendarTriggers(dbWith([flowRow("f-end", endTrigger(120))]));
    const endpoint = vi.mocked(workspaceProxyForBusiness).mock.calls[0][2].endpoint as string;
    const timeMin = decodeURIComponent(/timeMin=([^&]+)/.exec(endpoint)![1]);
    const timeMax = decodeURIComponent(/timeMax=([^&]+)/.exec(endpoint)![1]);
    const backMinutes = (before - Date.parse(timeMin)) / 60_000;
    expect(backMinutes).toBeGreaterThanOrEqual(120 + CALENDAR_END_LOOKBACK_MINUTES - 0.1);
    expect(backMinutes).toBeLessThan(120 + CALENDAR_END_LOOKBACK_MINUTES + 1);
    // Upper bound is now, future events are irrelevant to end mode.
    expect(Math.abs(Date.parse(timeMax) - before)).toBeLessThan(60_000);
  });

  it("defaults a missing followMinutes to zero (fires right at the end)", async () => {
    const endIso = isoIn(-1);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({
      data: { items: [{ id: "fresh", summary: "Walkthrough", end: { dateTime: endIso } }] }
    } as never);
    const res = await pollCalendarTriggers(dbWith([flowRow("f-end", endTrigger())]));
    expect(res.enqueued).toBe(1);
    expect(enqueueAiFlowRun).toHaveBeenCalledWith(
      expect.objectContaining({ dedupeKey: `cal:fresh:end:${endIso}` }),
      expect.anything()
    );
  });

  it("widens the upcoming fetch window past the lead (exclusive provider bounds)", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({ data: { items: [] } } as never);
    const before = Date.now();
    await pollCalendarTriggers(dbWith([flowRow("f1", startTrigger(30))]));
    const endpoint = vi.mocked(workspaceProxyForBusiness).mock.calls[0][2].endpoint as string;
    const timeMax = decodeURIComponent(/timeMax=([^&]+)/.exec(endpoint)![1]);
    const horizonMinutes = (Date.parse(timeMax) - before) / 60_000;
    // 30-min lead + the exclusive-bound buffer, so an event starting exactly
    // at now + lead (first tick it is due) is still listed.
    expect(horizonMinutes).toBeGreaterThanOrEqual(
      30 + CALENDAR_START_HORIZON_BUFFER_MINUTES - 0.1
    );
    expect(horizonMinutes).toBeLessThan(30 + CALENDAR_START_HORIZON_BUFFER_MINUTES + 1);
  });

  it("skips all-day events in start mode but still fires them in created mode", async () => {
    vi.mocked(workspaceProxyForBusiness).mockImplementation((async () => ({
      data: {
        items: [
          {
            id: "allday",
            summary: "Fair",
            created: isoIn(-1),
            start: { date: new Date(Date.now() + 5 * 60_000).toISOString().slice(0, 10) }
          }
        ]
      }
    })) as never);
    const res = await pollCalendarTriggers(
      dbWith([flowRow("f-start", startTrigger(1440)), flowRow("f-created", createdTrigger())])
    );
    expect(res.enqueued).toBe(1);
    expect(enqueueAiFlowRun).toHaveBeenCalledWith(
      expect.objectContaining({ flowId: "f-created" }),
      expect.anything()
    );
  });

  it("keeps primary events when the shared calendar's fetch fails", async () => {
    vi.mocked(getSharedCalendar).mockResolvedValue({
      calendarId: "shared-cal-x",
      conn: googleConn
    } as never);
    vi.mocked(workspaceProxyForBusiness).mockImplementation((async (
      _biz: string,
      _link: unknown,
      cfg: { endpoint: string }
    ) => {
      if (cfg.endpoint.includes("shared-cal-x")) return null; // dead shared link
      return { data: { items: [{ id: "p-ev", summary: "Mine", created: isoIn(-1) }] } };
    }) as never);
    const res = await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    // The primary event still enqueues; the shared failure logs ONE
    // aggregated row (never one per source, the escalation lookback counts
    // rows as failing POLLS).
    expect(res.enqueued).toBe(1);
    expect(enqueueAiFlowRun).toHaveBeenCalledWith(
      expect.objectContaining({ trigger: expect.objectContaining({ calendar: "primary" }) }),
      expect.anything()
    );
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_calendar_poll_failed",
        message: expect.stringContaining("the shared calendar"),
        payload: { calendars: ["shared"] }
      })
    );
    expect(recordProviderSignal).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "google",
        status: "healthy",
        preserveMissingScope: true // pragma: allowlist secret
      })
    );
  });

  it("aggregates BOTH sources failing into a single failure row per poll", async () => {
    vi.mocked(getSharedCalendar).mockResolvedValue({
      calendarId: "shared-cal-x",
      conn: googleConn
    } as never);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue(null as never); // both links dead
    await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    const failureLogs = vi
      .mocked(recordSystemLog)
      .mock.calls.filter(([input]) => input.event === "ai_flow_calendar_poll_failed");
    expect(failureLogs).toHaveLength(1);
    expect(failureLogs[0][0]).toMatchObject({
      message: expect.stringContaining("both calendars"),
      payload: { calendars: ["primary", "shared"] }
    });
    expect(recordProviderSignal).not.toHaveBeenCalledWith(
      expect.objectContaining({ provider: "google", status: "healthy" })
    );
  });

  it("stringifies a non-Error per-calendar fetch failure", async () => {
    vi.mocked(workspaceProxyForBusiness).mockRejectedValueOnce("proxy blew up");
    await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_calendar_poll_failed",
        message: expect.stringContaining("proxy blew up")
      })
    );
  });

  it("is a quiet no-op for a shared-only flow when the shared calendar does not exist", async () => {
    const res = await pollCalendarTriggers(
      dbWith([flowRow("f1", createdTrigger({ calendar: "shared" }))])
    );
    expect(res).toEqual({ flows: 1, businesses: 1, events: 0, enqueued: 0 });
    expect(workspaceProxyForBusiness).not.toHaveBeenCalled();
    // Only the cadence-tick stamp, no failure/overflow rows.
    expect(recordSystemLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_calendar_poll_failed" })
    );
    expect(recordSystemLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_calendar_poll_overflow" })
    );
  });

  it("watches primary and shared with one query each, tagging the event's calendar", async () => {
    vi.mocked(getSharedCalendar).mockResolvedValue({
      calendarId: "shared-cal/1",
      conn: googleConn
    } as never);
    vi.mocked(workspaceProxyForBusiness).mockImplementation((async (
      _biz: string,
      _link: unknown,
      cfg: { endpoint: string }
    ) => {
      return cfg.endpoint.includes("shared-cal")
        ? { data: { items: [{ id: "s-ev", summary: "Booked", created: isoIn(-1) }] } }
        : { data: { items: [{ id: "p-ev", summary: "Mine", created: isoIn(-1) }] } };
    }) as never);
    const res = await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(res.events).toBe(2);
    expect(res.enqueued).toBe(2);
    const endpoints = vi
      .mocked(workspaceProxyForBusiness)
      .mock.calls.map((c) => (c[2] as { endpoint: string }).endpoint);
    expect(endpoints.some((e) => e.includes("/calendars/primary/"))).toBe(true);
    expect(endpoints.some((e) => e.includes(encodeURIComponent("shared-cal/1")))).toBe(true);
    expect(enqueueAiFlowRun).toHaveBeenCalledWith(
      expect.objectContaining({ trigger: expect.objectContaining({ calendar: "shared" }) }),
      expect.anything()
    );
  });

  it("shares one upcoming query across start flows (largest lead) and dedupes listings", async () => {
    // One created + one start flow on the same calendar: the created listing
    // and the upcoming listing both return ev1, it must count once.
    const startIso = isoIn(10);
    vi.mocked(workspaceProxyForBusiness).mockImplementation((async (
      _biz: string,
      _link: unknown,
      cfg: { endpoint: string }
    ) => {
      return {
        data: {
          items: [{ id: "ev1", summary: "Estimate", created: isoIn(-1), start: { dateTime: startIso } }]
        }
      };
    }) as never);
    const res = await pollCalendarTriggers(
      dbWith([
        flowRow("f-created", createdTrigger()),
        flowRow("f-start-15", startTrigger(15)),
        flowRow("f-start-60", startTrigger(60))
      ])
    );
    expect(res.events).toBe(1);
    // ev1 fires the created flow AND both start flows (due within both leads).
    expect(res.enqueued).toBe(3);
    const endpoints = vi
      .mocked(workspaceProxyForBusiness)
      .mock.calls.map((c) => (c[2] as { endpoint: string }).endpoint);
    expect(endpoints).toHaveLength(2);
    expect(endpoints.filter((e) => e.includes("timeMin="))).toHaveLength(1);
  });

  it("treats a dedupe collision (null run) as already-enqueued", async () => {
    vi.mocked(enqueueAiFlowRun).mockResolvedValue(null);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({
      data: { items: [{ id: "ev1", summary: "x", created: isoIn(-1) }] }
    } as never);
    const res = await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(res.enqueued).toBe(0);
    // A dedupe collision is routine, nothing beyond the cadence-tick stamp.
    expect(recordSystemLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: expect.stringContaining("enqueued") })
    );
    expect(recordSystemLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_calendar_poll_failed" })
    );
  });

  it("fails closed when a from_matches contact ref cannot be resolved", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({
      data: {
        items: [
          { id: "ev1", summary: "x", created: isoIn(-1), organizer: { email: "leads@rx.com" } }
        ]
      }
    } as never);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    // The db stub has no contacts query support, so resolution throws and the
    // ref condition must fail closed (no run enqueued) without breaking the poll.
    const res = await pollCalendarTriggers(
      dbWith([
        flowRow(
          "f-ref",
          createdTrigger({
            conditions: [
              {
                type: "from_matches",
                ref: { source: "contact", id: "22222222-2222-4222-8222-222222222222" }
              }
            ]
          })
        )
      ])
    );
    expect(res.enqueued).toBe(0);
    expect(enqueueAiFlowRun).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it("throws into the per-business error path when the Google link is dead", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce(null);
    const res = await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(res.enqueued).toBe(0);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_calendar_poll_failed",
        message: expect.stringContaining("workspace_connection_rejected")
      })
    );
  });

  it("logs an overflow warning when a Google listing fills the event cap", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({
      data: {
        items: Array.from({ length: CALENDAR_POLL_MAX_EVENTS }, (_, i) => ({
          id: `e${i}`,
          summary: "x",
          created: isoIn(-1)
        }))
      }
    } as never);
    const res = await pollCalendarTriggers(
      dbWith([flowRow("f1", createdTrigger({ conditions: [{ type: "contains", value: "no" }] }))])
    );
    expect(res.events).toBe(CALENDAR_POLL_MAX_EVENTS);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_calendar_poll_overflow", level: "warn" })
    );
  });

  it("tolerates Google responses without items (created and upcoming)", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);
    const res = await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(res.events).toBe(0);
    const res2 = await pollCalendarTriggers(dbWith([flowRow("f2", startTrigger(30))]));
    expect(res2.events).toBe(0);
  });

  it("polls Microsoft created events on a shared calendar and tolerates a missing value", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue(microsoftConn);
    vi.mocked(getSharedCalendar).mockResolvedValue({
      calendarId: "ms-shared-2",
      conn: microsoftConn
    } as never);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({ data: {} } as never);
    const res = await pollCalendarTriggers(
      dbWith([flowRow("f1", createdTrigger({ calendar: "shared" }))])
    );
    expect(res.events).toBe(0);
    const endpoint = vi.mocked(workspaceProxyForBusiness).mock.calls[0][2].endpoint as string;
    expect(endpoint).toContain("/v1.0/me/calendars/ms-shared-2/events?$filter=");
  });

  it("polls Microsoft created events on the default calendar", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue(microsoftConn);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({
      data: {
        value: [
          {
            id: "m1",
            subject: "Estimate",
            createdDateTime: isoIn(-1),
            organizer: { emailAddress: { address: "leads@rx.com" } },
            start: { dateTime: isoIn(120).replace("Z", ""), timeZone: "UTC" }
          }
        ]
      }
    } as never);
    const res = await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(res.enqueued).toBe(1);
    const cfg = vi.mocked(workspaceProxyForBusiness).mock.calls[0][2] as {
      endpoint: string;
      headers?: Record<string, string>;
    };
    expect(cfg.endpoint).toContain("/v1.0/me/calendar/events?$filter=");
    // Graph must convert start/end to UTC or zone-less times misparse.
    expect(cfg.headers).toEqual({ Prefer: 'outlook.timezone="UTC"' });
    expect(enqueueAiFlowRun).toHaveBeenCalledWith(
      expect.objectContaining({
        dedupeKey: "cal:m1",
        trigger: expect.objectContaining({ from: "leads@rx.com" })
      }),
      expect.anything()
    );
  });

  it("polls Microsoft upcoming events on a shared calendar via calendarView", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue(microsoftConn);
    vi.mocked(getSharedCalendar).mockResolvedValue({
      calendarId: "ms-shared-1",
      conn: microsoftConn
    } as never);
    const startIso = isoIn(5);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({
      data: { value: [{ id: "m2", subject: "Booked", start: { dateTime: startIso } }] }
    } as never);
    const res = await pollCalendarTriggers(
      dbWith([flowRow("f1", startTrigger(30, { calendar: "shared" }))])
    );
    expect(res.enqueued).toBe(1);
    const cfg = vi.mocked(workspaceProxyForBusiness).mock.calls[0][2] as {
      endpoint: string;
      headers?: Record<string, string>;
    };
    expect(cfg.endpoint).toContain("/v1.0/me/calendars/ms-shared-1/calendarView?");
    // calendarView rejects $select on createdDateTime; the view select must omit it.
    expect(cfg.endpoint).not.toContain("createdDateTime");
    expect(cfg.headers).toEqual({ Prefer: 'outlook.timezone="UTC"' });
    expect(enqueueAiFlowRun).toHaveBeenCalledWith(
      expect.objectContaining({ dedupeKey: `cal:m2:${startIso}` }),
      expect.anything()
    );
  });

  it("polls Microsoft upcoming events on the default calendar and tolerates a missing value", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue(microsoftConn);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({ data: {} } as never);
    const res = await pollCalendarTriggers(dbWith([flowRow("f1", startTrigger(30))]));
    expect(res.events).toBe(0);
    const endpoint = vi.mocked(workspaceProxyForBusiness).mock.calls[0][2].endpoint as string;
    expect(endpoint).toContain("/v1.0/me/calendarView?");
  });

  it("hits the per-business error path when a Microsoft listing link is dead", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue(microsoftConn);
    vi.mocked(workspaceProxyForBusiness)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);
    // created flow → fetchRecentlyCreated null; then a separate poll for the
    // start flow → fetchUpcoming null. Both must log, not throw.
    await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    await pollCalendarTriggers(dbWith([flowRow("f2", startTrigger(30))]));
    expect(
      vi
        .mocked(recordSystemLog)
        .mock.calls.filter((c) => c[0].event === "ai_flow_calendar_poll_failed")
    ).toHaveLength(2);
  });

  it("logs an overflow warning when a Microsoft shared upcoming listing fills the cap", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue(microsoftConn);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({
      data: {
        value: Array.from({ length: CALENDAR_POLL_MAX_EVENTS }, (_, i) => ({
          id: `m${i}`,
          subject: "x",
          start: { dateTime: isoIn(60).replace("Z", "") }
        }))
      }
    } as never);
    await pollCalendarTriggers(dbWith([flowRow("f1", startTrigger(120))]));
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_calendar_poll_overflow" })
    );
  });

  it("polls Google upcoming events with a dead link (throws into error path)", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce(null);
    await pollCalendarTriggers(dbWith([flowRow("f1", startTrigger(30))]));
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_calendar_poll_failed" })
    );
  });

  it("groups multiple businesses independently", async () => {
    const OTHER = "99999999-9999-4999-8999-999999999999";
    vi.mocked(resolveCalendarConnection)
      .mockResolvedValueOnce(googleConn)
      .mockResolvedValueOnce(null);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({ data: { items: [] } } as never);
    const res = await pollCalendarTriggers(
      dbWith([flowRow("f1", createdTrigger()), flowRow("f2", createdTrigger(), OTHER)])
    );
    expect(res.businesses).toBe(2);
    // The second business's failure is isolated from the first's success.
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: OTHER, event: "ai_flow_calendar_poll_failed" })
    );
  });
});

describe("calendar account pin and per-guest fan-out", () => {
  const pinnedProvider = {
    provider: "google" as const,
    providerConfigKey: "google-calendar",
    connectionId: "provider-conn-pinned"
  };
  const dueEvent = () => ({
    id: "EV1",
    title: "Session",
    createdIso: isoIn(-1),
    calendar: "primary" as const,
    organizerEmail: "redacted05@example.com",
    attendees: [
      "Brett <redacted05@example.com>",
      "Pat Guest <pat@guest.co>",
      "No Phone <nophone@guest.co>"
    ]
  });
  const baseFlow = (overrides: Record<string, unknown> = {}) => ({
    key: "f1:0",
    id: "f1",
    business_id: BIZ,
    sources: ["primary" as const],
    on: "event_created" as const,
    leadMinutes: 0,
    followMinutes: 0,
    conditions: [] as [],
    ...overrides
  });

  beforeEach(() => {
    vi.clearAllMocks();
    resetGuestAccountMocks();
    vi.mocked(resolveCalendarConnection).mockResolvedValue(googleConn);
    vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockResolvedValue({
      id: GOOGLE_ROW_ID
    } as never);
    vi.mocked(getSharedCalendar).mockResolvedValue(null);
    vi.mocked(enqueueAiFlowRun).mockResolvedValue({ id: "run-1" } as never);
    vi.mocked(calendlyCalendarPauseState).mockResolvedValue({
      pausedCopy: null,
      needingReauth: []
    });
  });

  it("matches ^Connect$ against an event titled Connect, and still matches description text", async () => {
    // The condition haystack is "title: Connect" plus start, end, guests, and
    // description. There is no multiline flag, so ^Connect$ cannot match that
    // block. It has to match the title on its own. A description word still
    // matches the combined block, and the two conditions AND together.
    const ev = {
      id: "EV-CONNECT",
      title: "Connect",
      description: "Bring the ladder",
      startIso: isoIn(60),
      endIso: isoIn(90),
      attendees: ["Pat Guest <pat@guest.co>"],
      organizerEmail: "owner@biz.com",
      createdIso: isoIn(-1),
      calendar: "primary" as const
    };
    const hit = await tryEnqueueCalendarRun(
      dbWith([]),
      BIZ,
      baseFlow({
        conditions: [
          { type: "regex", value: "^Connect$" },
          { type: "contains", value: "ladder" }
        ]
      }) as never,
      ev,
      Date.now(),
      undefined
    );
    expect(hit).toBe(1);
    expect(enqueueAiFlowRun).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: expect.objectContaining({ event_title: "Connect" })
      }),
      expect.anything()
    );

    const miss = await tryEnqueueCalendarRun(
      dbWith([]),
      BIZ,
      baseFlow({
        id: "f-other",
        key: "f-other:0",
        conditions: [{ type: "regex", value: "^Other$" }]
      }) as never,
      { ...ev, id: "EV-OTHER" },
      Date.now(),
      undefined
    );
    expect(miss).toBe(0);
  });

  it("does not fire a pinned flow when the caller names no account", async () => {
    const n = await tryEnqueueCalendarRun(
      dbWith([]),
      BIZ,
      baseFlow({ connectionId: PINNED_ROW }) as never,
      dueEvent(),
      Date.now(),
      undefined
    );
    expect(n).toBe(0);
    expect(enqueueAiFlowRun).not.toHaveBeenCalled();
  });

  it("fires a pinned flow when the poll already scoped the account", async () => {
    const n = await tryEnqueueCalendarRun(
      dbWith([]),
      BIZ,
      baseFlow({ connectionId: PINNED_ROW }) as never,
      dueEvent(),
      Date.now(),
      undefined,
      { accountId: null }
    );
    expect(n).toBe(1);
  });

  it("fires a pinned flow only for the matching push account", async () => {
    const flow = baseFlow({ connectionId: PINNED_ROW }) as never;
    const match = await tryEnqueueCalendarRun(dbWith([]), BIZ, flow, dueEvent(), Date.now(), undefined, {
      accountId: PINNED_ROW
    });
    const other = await tryEnqueueCalendarRun(dbWith([]), BIZ, flow, dueEvent(), Date.now(), undefined, {
      accountId: "99999999-9999-4999-8999-999999999999"
    });
    expect(match).toBe(1);
    expect(other).toBe(0);
    expect(enqueueAiFlowRun).toHaveBeenCalledTimes(1);
  });

  it("enqueues one run per guest and skips a duplicate dedupe", async () => {
    vi.mocked(findContactsByEmails).mockResolvedValue(
      new Map([["pat@guest.co", { customerE164: "+15555550991", displayName: "Pat Guest" }]])
    );
    vi.mocked(enqueueAiFlowRun)
      .mockResolvedValueOnce(null as never)
      .mockResolvedValueOnce({ id: "run-2" } as never);
    const n = await tryEnqueueCalendarRun(
      dbWith([]),
      BIZ,
      baseFlow({ perGuest: true }) as never,
      dueEvent(),
      Date.now(),
      undefined,
      { accountId: null, ownEmails: ["redacted05@example.com"] }
    );
    expect(n).toBe(1);
    expect(findContactsByEmails).toHaveBeenCalledWith(BIZ, ["pat@guest.co", "nophone@guest.co"]);
    expect(enqueueAiFlowRun).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        dedupeKey: "cal:EV1:guest:nophone@guest.co",
        vars: {
          guest_email: "nophone@guest.co",
          guest_name: "No Phone",
          guest_phone: "none",
          client_first_name: ""
        }
      }),
      expect.anything()
    );
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_run_enqueued_calendar",
        payload: expect.objectContaining({ guest_email: "nophone@guest.co" })
      })
    );
  });

  it("logs and enqueues nothing when every attendee is excluded", async () => {
    const n = await tryEnqueueCalendarRun(
      dbWith([]),
      BIZ,
      baseFlow({ perGuest: true }) as never,
      { ...dueEvent(), attendees: ["Brett <redacted05@example.com>"] },
      Date.now(),
      undefined
    );
    expect(n).toBe(0);
    expect(findContactsByEmails).not.toHaveBeenCalled();
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_calendar_no_guests" })
    );
  });

  it("caps guest fan-out at 25 and logs the overflow", async () => {
    const attendees = Array.from({ length: 26 }, (_, i) => `guest${i}@guest.co`);
    const n = await tryEnqueueCalendarRun(
      dbWith([]),
      BIZ,
      baseFlow({ perGuest: true }) as never,
      { ...dueEvent(), attendees },
      Date.now(),
      undefined,
      { ownEmails: [] }
    );
    expect(n).toBe(25);
    expect(enqueueAiFlowRun).toHaveBeenCalledTimes(25);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_calendar_guest_cap",
        payload: expect.objectContaining({ guests: 26, enqueued_cap: 25 })
      })
    );
  });

  it("polls a pinned account with that provider connection and not the automatic one", async () => {
    vi.mocked(resolvePinnedCalendarAccount).mockResolvedValue(pinnedProvider);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: { items: [{ id: "ev1", summary: "Session", created: isoIn(-2) }] }
    } as never);
    const res = await pollCalendarTriggers(
      dbWith([
        flowRow("f1", createdTrigger({ connectionId: PINNED_ROW })),
        flowRow("f2", createdTrigger({ connectionId: PINNED_ROW }))
      ])
    );
    expect(res.enqueued).toBe(2);
    expect(resolveCalendarConnection).not.toHaveBeenCalled();
    expect(resolvePinnedCalendarAccount).toHaveBeenCalledWith(BIZ, PINNED_ROW);
    expect(workspaceProxyForBusiness).toHaveBeenCalledTimes(1);
    expect(vi.mocked(workspaceProxyForBusiness).mock.calls[0][1]).toEqual({
      connectionId: "provider-conn-pinned",
      providerConfigKey: "google-calendar"
    });
  });

  it("polls a pinned direct Google account and tracks health by the row UUID", async () => {
    vi.mocked(resolvePinnedCalendarAccount).mockResolvedValue({
      provider: "google",
      providerConfigKey: "google-calendar",
      connectionId: DIRECT_GOOGLE_CONNECTION_ID
    });
    vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockResolvedValue({
      id: PINNED_ROW
    } as never);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: { items: [{ id: "ev1", summary: "Session", created: isoIn(-2) }] }
    } as never);
    await pollCalendarTriggers(
      dbWith([flowRow("f1", createdTrigger({ connectionId: PINNED_ROW }))])
    );
    expect(getWorkspaceOAuthConnectionByNangoIds).toHaveBeenCalledWith(
      BIZ,
      "google-calendar",
      DIRECT_GOOGLE_CONNECTION_ID,
      expect.anything()
    );
    expect(providerCallBlocked).toHaveBeenCalledWith("google", PINNED_ROW);
    expect(providerCallBlocked).not.toHaveBeenCalledWith("google", DIRECT_GOOGLE_CONNECTION_ID);
    expect(recordProviderSignal).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "google",
        connectionId: PINNED_ROW,
        status: "healthy"
      })
    );
    expect(vi.mocked(workspaceProxyForBusiness).mock.calls[0][1]).toEqual({
      connectionId: DIRECT_GOOGLE_CONNECTION_ID,
      providerConfigKey: "google-calendar"
    });
  });

  it("fails a dead pin closed without falling through to another account", async () => {
    vi.mocked(resolvePinnedCalendarAccount).mockResolvedValue(null);
    await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger({ connectionId: PINNED_ROW }))]));
    expect(resolveCalendarConnection).not.toHaveBeenCalled();
    expect(workspaceProxyForBusiness).not.toHaveBeenCalled();
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_calendar_poll_failed",
        message: expect.stringContaining("calendar_not_connected")
      })
    );
  });

  it("treats a non-string or empty connectionId as the automatic account", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { items: [] } } as never);
    await pollCalendarTriggers(
      dbWith([
        flowRow("f-num", createdTrigger({ connectionId: 12 })),
        flowRow("f-empty", createdTrigger({ connectionId: "" }))
      ])
    );
    expect(resolveCalendarConnection).toHaveBeenCalledTimes(1);
    expect(resolvePinnedCalendarAccount).not.toHaveBeenCalled();
  });

  it("polls an unpinned flow and a pinned flow as separate accounts", async () => {
    vi.mocked(resolvePinnedCalendarAccount).mockResolvedValue(pinnedProvider);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: { items: [{ id: "ev1", summary: "Session", created: isoIn(-2) }] }
    } as never);
    const res = await pollCalendarTriggers(
      dbWith([
        flowRow("f-auto", createdTrigger()),
        flowRow("f-pin", createdTrigger({ connectionId: PINNED_ROW }))
      ])
    );
    expect(res.businesses).toBe(1);
    expect(res.enqueued).toBe(2);
    expect(resolveCalendarConnection).toHaveBeenCalledTimes(1);
    const links = vi.mocked(workspaceProxyForBusiness).mock.calls.map((c) => c[1].connectionId);
    expect(links).toEqual(["nango-conn-1", "provider-conn-pinned"]);
  });

  it("polls each pinned account on its own connection, after the automatic account", async () => {
    const otherRow = "44444444-4444-4444-8444-444444444444";
    vi.mocked(resolvePinnedCalendarAccount).mockImplementation(async (_biz, rowId) =>
      rowId === PINNED_ROW
        ? pinnedProvider
        : {
            provider: "google",
            providerConfigKey: "google-calendar",
            connectionId: "provider-conn-other"
          }
    );
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { items: [] } } as never);
    const res = await pollCalendarTriggers(
      dbWith([
        flowRow("f-auto", createdTrigger()),
        flowRow("f-a", createdTrigger({ connectionId: PINNED_ROW })),
        flowRow("f-b", createdTrigger({ connectionId: otherRow })),
        flowRow("f-a2", createdTrigger({ connectionId: PINNED_ROW }))
      ])
    );
    expect(res.businesses).toBe(1);
    expect(resolveCalendarConnection).toHaveBeenCalledTimes(1);
    expect(resolvePinnedCalendarAccount).toHaveBeenNthCalledWith(1, BIZ, PINNED_ROW);
    expect(resolvePinnedCalendarAccount).toHaveBeenNthCalledWith(2, BIZ, otherRow);
    const links = vi.mocked(workspaceProxyForBusiness).mock.calls.map((c) => c[1].connectionId);
    expect(links).toEqual(["nango-conn-1", "provider-conn-pinned", "provider-conn-other"]);
  });

  it("drops the shared calendar when it is hosted on a different account", async () => {
    vi.mocked(resolvePinnedCalendarAccount).mockResolvedValue(pinnedProvider);
    vi.mocked(getSharedCalendar).mockResolvedValue({
      calendarId: "shared-cal",
      conn: { ...googleConn, connectionId: "other-host" }
    } as never);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { items: [] } } as never);
    await pollCalendarTriggers(
      dbWith([flowRow("f1", createdTrigger({ connectionId: PINNED_ROW, calendar: "both" }))])
    );
    expect(workspaceProxyForBusiness).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(workspaceProxyForBusiness).mock.calls[0][2].endpoint)).toContain(
      "/calendars/primary/"
    );
  });

  it("drops the shared calendar when the provider key differs", async () => {
    vi.mocked(resolvePinnedCalendarAccount).mockResolvedValue(pinnedProvider);
    vi.mocked(getSharedCalendar).mockResolvedValue({
      calendarId: "shared-cal",
      conn: {
        provider: "microsoft",
        providerConfigKey: "outlook-calendar",
        connectionId: "provider-conn-pinned"
      }
    } as never);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { items: [] } } as never);
    await pollCalendarTriggers(
      dbWith([flowRow("f1", createdTrigger({ connectionId: PINNED_ROW, calendar: "both" }))])
    );
    expect(workspaceProxyForBusiness).toHaveBeenCalledTimes(1);
  });

  it("reads the shared calendar when it is hosted on the pinned account", async () => {
    vi.mocked(resolvePinnedCalendarAccount).mockResolvedValue(pinnedProvider);
    vi.mocked(getSharedCalendar).mockResolvedValue({
      calendarId: "shared-cal",
      conn: pinnedProvider
    } as never);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { items: [] } } as never);
    await pollCalendarTriggers(
      dbWith([flowRow("f1", createdTrigger({ connectionId: PINNED_ROW, calendar: "both" }))])
    );
    expect(workspaceProxyForBusiness).toHaveBeenCalledTimes(2);
    const endpoints = vi.mocked(workspaceProxyForBusiness).mock.calls.map((c) =>
      String(c[2].endpoint)
    );
    expect(endpoints.some((e) => e.includes("/calendars/primary/"))).toBe(true);
    expect(endpoints.some((e) => e.includes("shared-cal"))).toBe(true);
  });

  it("loads own account emails and resolves guest phones during a poll", async () => {
    vi.mocked(listBusinessAccountEmails).mockResolvedValue(["redacted05@example.com"]);
    vi.mocked(findContactsByEmails).mockResolvedValue(
      new Map([["pat@guest.co", { customerE164: "+15555550991", displayName: "Pat Guest" }]])
    );
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: {
        items: [
          {
            id: "ev1",
            summary: "Session",
            created: isoIn(-2),
            organizer: { email: "redacted05@example.com" },
            attendees: [
              { email: "redacted05@example.com", displayName: "Brett" },
              { email: "pat@guest.co", displayName: "Pat" },
              { email: "nophone@guest.co", displayName: "No Phone" }
            ]
          }
        ]
      }
    } as never);
    const res = await pollCalendarTriggers(
      dbWith([flowRow("f1", createdTrigger({ perGuest: true }))])
    );
    expect(res.enqueued).toBe(2);
    expect(listBusinessAccountEmails).toHaveBeenCalledWith(BIZ);
    expect(enqueueAiFlowRun).toHaveBeenCalledWith(
      expect.objectContaining({
        dedupeKey: "cal:ev1:guest:pat@guest.co",
        vars: {
          guest_email: "pat@guest.co",
          guest_name: "Pat Guest",
          guest_phone: "+15555550991",
          client_first_name: "Pat"
        }
      }),
      expect.anything()
    );
  });

  it("logs one failure row when several pinned accounts fail in the same poll", async () => {
    const otherRow = "44444444-4444-4444-8444-444444444444";
    const thirdRow = "55555555-5555-4555-8555-555555555555";
    vi.mocked(resolvePinnedCalendarAccount).mockResolvedValue(null);
    await pollCalendarTriggers(
      dbWith(
        [
          flowRow("f-a", createdTrigger({ connectionId: PINNED_ROW })),
          flowRow("f-b", createdTrigger({ connectionId: otherRow })),
          flowRow("f-c", createdTrigger({ connectionId: thirdRow }))
        ],
        null,
        [
          { data: [], error: null },
          { data: [], error: null }
        ]
      )
    );
    const failureLogs = vi
      .mocked(recordSystemLog)
      .mock.calls.filter(([input]) => input.event === "ai_flow_calendar_poll_failed");
    expect(failureLogs).toHaveLength(1);
    expect(failureLogs[0][0].message).toContain("calendar_not_connected");
    expect(failureLogs[0][0].payload).toMatchObject({ failures: 3 });
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  it("still alerts when every pinned account has failed for three polls", async () => {
    const otherRow = "44444444-4444-4444-8444-444444444444";
    vi.mocked(resolvePinnedCalendarAccount).mockResolvedValue(null);
    await pollCalendarTriggers(
      dbWith(
        [
          flowRow("f-a", createdTrigger({ connectionId: PINNED_ROW })),
          flowRow("f-b", createdTrigger({ connectionId: otherRow }))
        ],
        null,
        [
          { data: [], error: null },
          { data: [{ id: 1 }, { id: 2 }], error: null },
          { data: [], error: null }
        ]
      )
    );
    const failureLogs = vi
      .mocked(recordSystemLog)
      .mock.calls.filter(([input]) => input.event === "ai_flow_calendar_poll_failed");
    expect(failureLogs).toHaveLength(1);
    expect(dispatchUrgentNotification).toHaveBeenCalledTimes(1);
  });

  it("does not tell the owner every calendar stopped when another account still polled", async () => {
    vi.mocked(resolvePinnedCalendarAccount).mockResolvedValue(null);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { items: [] } } as never);
    await pollCalendarTriggers(
      dbWith(
        [
          flowRow("f-auto", createdTrigger()),
          flowRow("f-pin", createdTrigger({ connectionId: PINNED_ROW }))
        ],
        null,
        [
          { data: [], error: null },
          { data: [{ id: 1 }, { id: 2 }], error: null }
        ]
      )
    );
    const failureLogs = vi
      .mocked(recordSystemLog)
      .mock.calls.filter(([input]) => input.event === "ai_flow_calendar_poll_failed");
    expect(failureLogs).toHaveLength(1);
    expect(failureLogs[0][0].message).toContain("calendar_not_connected");
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  it("folds a failed fetch and a dead pin into the same failure row", async () => {
    vi.mocked(resolvePinnedCalendarAccount).mockResolvedValue(null);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue(null as never);
    await pollCalendarTriggers(
      dbWith([
        flowRow("f-auto", createdTrigger()),
        flowRow("f-pin", createdTrigger({ connectionId: PINNED_ROW }))
      ])
    );
    const failureLogs = vi
      .mocked(recordSystemLog)
      .mock.calls.filter(([input]) => input.event === "ai_flow_calendar_poll_failed");
    expect(failureLogs).toHaveLength(1);
    expect(failureLogs[0][0].message).toContain("workspace_connection_rejected");
    expect(failureLogs[0][0].message).toContain("calendar_not_connected");
    expect(failureLogs[0][0].payload).toMatchObject({
      calendars: ["primary"],
      failures: 2
    });
  });

  it("folds two accounts whose calendars both failed into one failure row", async () => {
    vi.mocked(resolvePinnedCalendarAccount).mockResolvedValue(pinnedProvider);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue(null as never);
    await pollCalendarTriggers(
      dbWith([
        flowRow("f-auto", createdTrigger()),
        flowRow("f-pin", createdTrigger({ connectionId: PINNED_ROW }))
      ])
    );
    const failureLogs = vi
      .mocked(recordSystemLog)
      .mock.calls.filter(([input]) => input.event === "ai_flow_calendar_poll_failed");
    expect(failureLogs).toHaveLength(1);
    expect(failureLogs[0][0].payload).toMatchObject({
      calendars: ["primary", "primary"],
      failures: 2
    });
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  it("does not alert when Cal.com bookings still arrive beside a dead pin", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "cal",
      providerConfigKey: "cal",
      connectionId: "cx-cal"
    } as never);
    vi.mocked(resolvePinnedCalendarAccount).mockResolvedValue(null);
    await pollCalendarTriggers(
      dbWith(
        [
          flowRow("f-auto", createdTrigger()),
          flowRow("f-pin", createdTrigger({ connectionId: PINNED_ROW }))
        ],
        null,
        [
          { data: [], error: null },
          { data: [{ id: 1 }, { id: 2 }], error: null }
        ]
      )
    );
    const failureLogs = vi
      .mocked(recordSystemLog)
      .mock.calls.filter(([input]) => input.event === "ai_flow_calendar_poll_failed");
    expect(failureLogs).toHaveLength(1);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  it("still alerts when the other bucket never read a calendar", async () => {
    vi.mocked(resolvePinnedCalendarAccount).mockResolvedValue(null);
    await pollCalendarTriggers(
      dbWith(
        [
          flowRow("f-auto", createdTrigger({ calendar: "shared" })),
          flowRow("f-pin", createdTrigger({ connectionId: PINNED_ROW }))
        ],
        null,
        [
          { data: [], error: null },
          { data: [{ id: 1 }, { id: 2 }], error: null },
          { data: [], error: null }
        ]
      )
    );
    expect(dispatchUrgentNotification).toHaveBeenCalledTimes(1);
  });

  it("still alerts when Calendly is paused and a pinned account is dead", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "calendly",
      providerConfigKey: "calendly-direct",
      connectionId: "cx-dead"
    } as never);
    vi.mocked(listCalendlyCalendarConnections).mockResolvedValue([]);
    vi.mocked(calendlyCalendarPauseState).mockResolvedValue({
      pausedCopy: "Paused until Calendly is reconnected.",
      needingReauth: [{ id: "cx-dead" }] as never
    });
    vi.mocked(resolvePinnedCalendarAccount).mockResolvedValue(null);
    await pollCalendarTriggers(
      dbWith(
        [
          flowRow("f-auto", createdTrigger()),
          flowRow("f-pin", createdTrigger({ connectionId: PINNED_ROW }))
        ],
        null,
        [
          { data: [], error: null },
          { data: [{ id: 1 }, { id: 2 }], error: null },
          { data: [], error: null }
        ]
      )
    );
    expect(fetchCalendlyCandidateEvents).not.toHaveBeenCalled();
    expect(dispatchUrgentNotification).toHaveBeenCalledTimes(1);
  });
});

describe("poll failure escalation + owner alert", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetGuestAccountMocks();
    vi.mocked(resolveCalendarConnection).mockResolvedValue(googleConn);
    vi.mocked(getSharedCalendar).mockResolvedValue(null);
    vi.mocked(enqueueAiFlowRun).mockResolvedValue(null as never);
    vi.mocked(calendlyCalendarPauseState).mockResolvedValue({
      pausedCopy: null,
      needingReauth: []
    });
  });

  it("logs the FIRST failure at warn (a one-off blip stays out of the error feed)", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValueOnce(null);
    await pollCalendarTriggers(dbWith([flowRow("f1", createdTrigger())]));
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_calendar_poll_failed",
        level: "warn",
        message: expect.stringContaining("calendar_not_connected")
      })
    );
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  it("a null lookback payload reads as no prior failures (warn)", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValueOnce(null);
    await pollCalendarTriggers(
      dbWith([flowRow("f1", createdTrigger())], null, [
        { data: [], error: null }, // cadence gate: no recent tick
        { data: null, error: null }
      ])
    );
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_calendar_poll_failed", level: "warn" })
    );
  });

  it("logs a REPEAT failure inside the window at error, but one prior is not enough to alert", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValueOnce(null);
    await pollCalendarTriggers(
      dbWith([flowRow("f1", createdTrigger())], null, [
        { data: [], error: null }, // cadence gate: no recent tick
        { data: [{ id: 1 }], error: null }
      ])
    );
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_calendar_poll_failed", level: "error" })
    );
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  it("alerts the owner on the third consecutive connection failure, marker first", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValueOnce(null);
    await pollCalendarTriggers(
      dbWith([flowRow("f1", createdTrigger())], null, [
        { data: [], error: null }, // cadence gate: no recent tick
        { data: [{ id: 1 }, { id: 2 }], error: null }, // failure lookback: 2 priors
        { data: null, error: null } // 24h alert dedupe: none yet (null payload arm)
      ])
    );
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: CALENDAR_POLL_OWNER_ALERT_EVENT, level: "info" })
    );
    expect(dispatchUrgentNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        kind: "calendar_connection_broken",
        summary: expect.stringContaining("calendar connection")
      })
    );
  });

  it("dedupes the owner alert to once per day", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValueOnce(null);
    await pollCalendarTriggers(
      dbWith([flowRow("f1", createdTrigger())], null, [
        { data: [], error: null }, // cadence gate: no recent tick
        { data: [{ id: 1 }, { id: 2 }], error: null },
        { data: [{ id: 99 }], error: null } // alerted within the last 24h
      ])
    );
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
    expect(recordSystemLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: CALENDAR_POLL_OWNER_ALERT_EVENT })
    );
  });

  it("a partial-calendar failure (healthy primary, dead shared) never alerts the owner", async () => {
    vi.mocked(getSharedCalendar).mockResolvedValue({
      calendarId: "shared-cal-x",
      conn: googleConn
    } as never);
    vi.mocked(workspaceProxyForBusiness).mockImplementation((async (
      _biz: string,
      _link: unknown,
      cfg: { endpoint: string }
    ) => {
      if (cfg.endpoint.includes("shared-cal-x")) return null; // connection-class detail
      return { data: { items: [] } };
    }) as never);
    await pollCalendarTriggers(
      dbWith([flowRow("f1", createdTrigger())], null, [
        { data: [], error: null }, // cadence gate: no recent tick
        { data: [{ id: 1 }, { id: 2 }], error: null } // 2 priors, third strike
      ])
    );
    // Persistent, so it logs at error, but flows on the primary calendar
    // kept firing, so "your automations are paused" must NOT go out.
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_calendar_poll_failed", level: "error" })
    );
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  it("alerts when EVERY polled calendar fails with a connection-class detail (third strike)", async () => {
    vi.mocked(getSharedCalendar).mockResolvedValue({
      calendarId: "shared-cal-x",
      conn: googleConn
    } as never);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue(null as never); // both dead
    await pollCalendarTriggers(
      dbWith([flowRow("f1", createdTrigger())], null, [
        { data: [], error: null }, // cadence gate
        { data: [{ id: 1 }, { id: 2 }], error: null }, // 2 priors
        { data: [], error: null } // alert dedupe: none yet
      ])
    );
    expect(dispatchUrgentNotification).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "calendar_connection_broken" })
    );
  });

  it("a persistent NON-connection failure logs error but never alerts the owner", async () => {
    vi.mocked(resolveCalendarConnection).mockRejectedValueOnce(new Error("provider 500"));
    await pollCalendarTriggers(
      dbWith([flowRow("f1", createdTrigger())], null, [
        { data: [], error: null }, // cadence gate: no recent tick
        { data: [{ id: 1 }, { id: 2 }], error: null }
      ])
    );
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_calendar_poll_failed", level: "error" })
    );
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  it("a failed lookback logs as persistent but NEVER alerts (an assumed count is not evidence)", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    // Connection-class failure, exactly the kind that would alert with two
    // real priors. A lookback read error must not synthesize them.
    vi.mocked(resolveCalendarConnection).mockResolvedValueOnce(null);
    await pollCalendarTriggers(
      dbWith([flowRow("f1", createdTrigger())], null, [
        { data: [], error: null }, // cadence gate: no recent tick
        { data: null, error: { message: "logs unavailable" } }
      ])
    );
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_calendar_poll_failed", level: "error" })
    );
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it("an alert-dedupe read failure suppresses the dispatch (at-most-once bias)", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.mocked(resolveCalendarConnection).mockResolvedValueOnce(null);
    await pollCalendarTriggers(
      dbWith([flowRow("f1", createdTrigger())], null, [
        { data: [], error: null }, // cadence gate: no recent tick
        { data: [{ id: 1 }, { id: 2 }], error: null },
        { data: null, error: { message: "logs unavailable" } }
      ])
    );
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });
});

describe("poll cadence gate (inside pollCalendarTriggers)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetGuestAccountMocks();
    vi.mocked(resolveCalendarConnection).mockResolvedValue(googleConn);
    vi.mocked(getSharedCalendar).mockResolvedValue(null);
    vi.mocked(enqueueAiFlowRun).mockResolvedValue(null as never);
    vi.mocked(calendlyCalendarPauseState).mockResolvedValue({
      pausedCopy: null,
      needingReauth: []
    });
  });

  it("skips the provider calls when a real poll ran inside the interval", async () => {
    const res = await pollCalendarTriggers(
      dbWith([flowRow("f1", createdTrigger())], null, [
        { data: [{ id: 7 }], error: null } // recent cadence tick
      ])
    );
    expect(res).toMatchObject({ flows: 1, businesses: 0, skipped: true });
    expect(workspaceProxyForBusiness).not.toHaveBeenCalled();
    expect(recordSystemLog).not.toHaveBeenCalled();
  });

  it("a short event_start lead disables the gate, the poll runs every tick", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { items: [] } } as never);
    const res = await pollCalendarTriggers(
      // leadMinutes 3 < the gate threshold: its due window could fit
      // entirely between two gated polls, so the gate must stand down.
      dbWith([flowRow("f-short", startTrigger(3))], null, [
        { data: [{ id: 7 }], error: null } // recent tick would gate otherwise
      ])
    );
    expect(res.skipped).toBeUndefined();
    expect(res.businesses).toBe(1);
    // Short-lead deployments never stamp the marker either.
    expect(recordSystemLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: CALENDAR_POLL_TICK_EVENT })
    );
  });

  it("a completed gated poll stamps the marker AFTER the work", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { items: [] } } as never);
    await pollCalendarTriggers(
      dbWith([flowRow("f1", createdTrigger())], null, [{ data: [], error: null }])
    );
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: null,
        level: "debug",
        event: CALENDAR_POLL_TICK_EVENT
      }),
      expect.anything()
    );
  });
});

describe("shouldRunCalendarPoll / stampCalendarPollTick", () => {
  beforeEach(() => vi.clearAllMocks());

  it("runs when no recent poll exists, the marker is NOT written by the check", async () => {
    const should = await shouldRunCalendarPoll(
      dbWith([], null, [{ data: null, error: null }]) as never
    );
    expect(should).toBe(true);
    expect(recordSystemLog).not.toHaveBeenCalled();
  });

  it("skips when a real poll ran inside the interval", async () => {
    const should = await shouldRunCalendarPoll(
      dbWith([], null, [{ data: [{ id: 7 }], error: null }]) as never
    );
    expect(should).toBe(false);
  });

  it("fails OPEN when the marker read errors, gate trouble must never stall triggers", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const should = await shouldRunCalendarPoll(
      dbWith([], null, [{ data: null, error: { message: "denied" } }]) as never
    );
    expect(should).toBe(true);
    errSpy.mockRestore();
  });

  it("lazily creates a service client when none is supplied", async () => {
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(
      dbWith([], null, [{ data: [{ id: 7 }], error: null }]) as never
    );
    expect(await shouldRunCalendarPoll()).toBe(false);
    expect(createSupabaseServiceClient).toHaveBeenCalled();
  });

  it("stampCalendarPollTick writes the platform-level debug marker", async () => {
    await stampCalendarPollTick(dbWith([]) as never);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: null,
        level: "debug",
        event: CALENDAR_POLL_TICK_EVENT
      }),
      expect.anything()
    );
  });
});

describe("fireCalendarTriggersForPushedEvent", () => {
  /**
   * Fake service client for the pushed-event path: the business-scoped,
   * PAGED ai_flows listing (.select().eq().eq().or().order().range()
   * awaited; each call consumes the next queued page). Any other table read
   * (the from_matches ref resolution) throws off the incomplete chain,
   * exercising the fail-closed ref arm.
   */
  function pushedPagesDb(
    pages: Array<{ data: unknown[] | null; error?: { message: string } | null }>
  ) {
    let call = 0;
    const range = vi.fn(() => {
      const r = pages[Math.min(call, pages.length - 1)] ?? { data: [], error: null };
      call += 1;
      return Promise.resolve({ data: r.data, error: r.error ?? null });
    });
    const order = vi.fn(() => ({ range }));
    const or = vi.fn(() => ({ order }));
    const isDeleted = vi.fn(() => ({ or }));
    const eq2 = vi.fn(() => ({ is: isDeleted }));
    const eq1 = vi.fn(() => ({ eq: eq2 }));
    const select = vi.fn(() => ({ eq: eq1 }));
    return { from: vi.fn(() => ({ select })) } as never;
  }

  /** Single-page convenience (fewer rows than one page ends the loop). */
  function pushedDb(rows: unknown[] | null, error: { message: string } | null = null) {
    return pushedPagesDb([{ data: rows, error }]);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    resetGuestAccountMocks();
    vi.mocked(enqueueAiFlowRun).mockResolvedValue({ id: "run-1" } as never);
  });

  it("fires event_created flows for a pushed created event (canceled flows skipped)", async () => {
    const db = pushedDb([
      flowRow("f-created", createdTrigger()),
      flowRow("f-canceled", { channel: "calendar", on: "event_canceled", conditions: [] }),
      flowRow("f-sms", { channel: "sms", conditions: [] })
    ]);
    const enqueued = await fireCalendarTriggersForPushedEvent(
      db,
      BIZ,
      {
        id: "APPT1",
        title: "Gel Manicure",
        description: "customer phone: +16025550000",
        startIso: isoIn(120),
        createdIso: isoIn(-1),
        cancelled: false,
        calendar: "primary"
      },
      Date.now()
    );
    expect(enqueued).toBe(1);
    expect(enqueueAiFlowRun).toHaveBeenCalledTimes(1);
    const enq = vi.mocked(enqueueAiFlowRun).mock.calls[0][0];
    expect(enq).toMatchObject({ flowId: "f-created", dedupeKey: "cal:APPT1" });
    expect((enq.trigger as { windowText: string }).windowText).toContain(
      "customer phone: +16025550000"
    );
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "ai_flow_run_enqueued_calendar",
        message: expect.stringContaining("New calendar event")
      })
    );
  });

  it("fires event_canceled flows for a pushed cancellation with the cancelled dedupe key", async () => {
    const db = pushedDb([
      flowRow("f-created", createdTrigger()),
      flowRow("f-canceled", { channel: "calendar", on: "event_canceled", conditions: [] })
    ]);
    const enqueued = await fireCalendarTriggersForPushedEvent(
      db,
      BIZ,
      {
        id: "APPT1",
        title: "Gel Manicure",
        startIso: isoIn(120),
        updatedIso: isoIn(-1),
        cancelled: true,
        calendar: "primary"
      },
      Date.now()
    );
    expect(enqueued).toBe(1);
    expect(vi.mocked(enqueueAiFlowRun).mock.calls[0][0]).toMatchObject({
      flowId: "f-canceled",
      dedupeKey: "cal:APPT1:cancelled"
    });
  });

  it("returns 0 when the dedupe key was already claimed by an earlier observation", async () => {
    vi.mocked(enqueueAiFlowRun).mockResolvedValue(null as never);
    const db = pushedDb([flowRow("f-created", createdTrigger())]);
    const enqueued = await fireCalendarTriggersForPushedEvent(
      db,
      BIZ,
      { id: "APPT1", title: "t", createdIso: isoIn(-1), cancelled: false, calendar: "primary" },
      Date.now()
    );
    expect(enqueued).toBe(0);
    expect(recordSystemLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "ai_flow_run_enqueued_calendar" })
    );
  });

  it("fails CLOSED for a flow whose from_matches ref cannot be resolved", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const db = pushedDb([
      flowRow("f-ref", {
        channel: "calendar",
        on: "event_created",
        conditions: [
          { type: "from_matches", ref: { source: "employee", id: "emp-1" } }
        ]
      })
    ]);
    const enqueued = await fireCalendarTriggersForPushedEvent(
      db,
      BIZ,
      { id: "APPT1", title: "t", createdIso: isoIn(-1), cancelled: false, calendar: "primary" },
      Date.now()
    );
    expect(enqueued).toBe(0);
    expect(errSpy).toHaveBeenCalledWith(
      "pushed calendar from_matches ref resolution",
      expect.anything()
    );
    expect(enqueueAiFlowRun).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it("propagates a flow-listing failure to the caller (webhook half logs it)", async () => {
    await expect(
      fireCalendarTriggersForPushedEvent(
        pushedDb(null, { message: "listing down" }),
        BIZ,
        { id: "APPT1", title: "t", createdIso: isoIn(-1), cancelled: false, calendar: "primary" },
        Date.now()
      )
    ).rejects.toThrow("fireCalendarTriggersForPushedEvent: listing down");
  });

  it("treats a null flow listing (no error) as zero matching flows", async () => {
    const enqueued = await fireCalendarTriggersForPushedEvent(
      pushedDb(null),
      BIZ,
      { id: "APPT1", title: "t", createdIso: isoIn(-1), cancelled: false, calendar: "primary" },
      Date.now()
    );
    expect(enqueued).toBe(0);
    expect(enqueueAiFlowRun).not.toHaveBeenCalled();
  });

  it("pages the flow listing so a 100+-flow tenant loses nothing", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) =>
      flowRow(`f-${String(i).padStart(3, "0")}`, createdTrigger())
    );
    const page2 = [flowRow("f-100", createdTrigger())];
    const enqueued = await fireCalendarTriggersForPushedEvent(
      pushedPagesDb([{ data: page1 }, { data: page2 }]),
      BIZ,
      { id: "APPT1", title: "t", createdIso: isoIn(-1), cancelled: false, calendar: "primary" },
      Date.now()
    );
    expect(enqueued).toBe(101);
  });

  it("keeps the flows already listed when a LATER page fails", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const page1 = Array.from({ length: 100 }, (_, i) =>
      flowRow(`f-${String(i).padStart(3, "0")}`, createdTrigger())
    );
    const enqueued = await fireCalendarTriggersForPushedEvent(
      pushedPagesDb([{ data: page1 }, { data: null, error: { message: "later page" } }]),
      BIZ,
      { id: "APPT1", title: "t", createdIso: isoIn(-1), cancelled: false, calendar: "primary" },
      Date.now()
    );
    expect(enqueued).toBe(100);
    expect(errSpy).toHaveBeenCalledWith(
      "fireCalendarTriggersForPushedEvent flow listing page",
      "later page"
    );
    errSpy.mockRestore();
  });

  it("does not fire a pinned flow from a push that names no account", async () => {
    const enqueued = await fireCalendarTriggersForPushedEvent(
      pushedDb([flowRow("f1", createdTrigger({ connectionId: PINNED_ROW }))]),
      BIZ,
      { id: "APPT1", title: "t", createdIso: isoIn(-1), cancelled: false, calendar: "primary" },
      Date.now()
    );
    expect(enqueued).toBe(0);
    expect(enqueueAiFlowRun).not.toHaveBeenCalled();
  });

  it("fires a pinned flow when the push names that account", async () => {
    const enqueued = await fireCalendarTriggersForPushedEvent(
      pushedDb([flowRow("f1", createdTrigger({ connectionId: PINNED_ROW }))]),
      BIZ,
      { id: "APPT1", title: "t", createdIso: isoIn(-1), cancelled: false, calendar: "primary" },
      Date.now(),
      PINNED_ROW
    );
    expect(enqueued).toBe(1);
  });

  it("skips a pinned flow when the push names a different account", async () => {
    const enqueued = await fireCalendarTriggersForPushedEvent(
      pushedDb([flowRow("f1", createdTrigger({ connectionId: PINNED_ROW }))]),
      BIZ,
      { id: "APPT1", title: "t", createdIso: isoIn(-1), cancelled: false, calendar: "primary" },
      Date.now(),
      "99999999-9999-4999-8999-999999999999"
    );
    expect(enqueued).toBe(0);
    expect(enqueueAiFlowRun).not.toHaveBeenCalled();
  });

  it("resolves guest phones on a per-guest push", async () => {
    vi.mocked(listBusinessAccountEmails).mockResolvedValue(["redacted05@example.com"]);
    vi.mocked(findContactsByEmails).mockResolvedValue(
      new Map([["pat@guest.co", { customerE164: "+15555550991", displayName: "Pat Guest" }]])
    );
    const enqueued = await fireCalendarTriggersForPushedEvent(
      pushedDb([flowRow("f1", createdTrigger({ perGuest: true, connectionId: PINNED_ROW }))]),
      BIZ,
      {
        id: "APPT1",
        title: "Session",
        createdIso: isoIn(-1),
        cancelled: false,
        calendar: "primary",
        organizerEmail: "redacted05@example.com",
        attendees: ["Brett <redacted05@example.com>", "Pat <pat@guest.co>"]
      },
      Date.now(),
      PINNED_ROW
    );
    expect(enqueued).toBe(1);
    expect(listBusinessAccountEmails).toHaveBeenCalledWith(BIZ);
    expect(enqueueAiFlowRun).toHaveBeenCalledWith(
      expect.objectContaining({
        vars: {
          guest_email: "pat@guest.co",
          guest_name: "Pat Guest",
          guest_phone: "+15555550991",
          client_first_name: "Pat"
        }
      }),
      expect.anything()
    );
  });
});
