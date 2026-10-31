/**
 * Calendar circuit breaker: repeated failures open it, bulk runs wait
 * together, and a live run is not given that backoff.
 */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }
}));
vi.mock("@/lib/supabase/server", () => ({ createSupabaseServiceClient: vi.fn() }));
vi.mock("@/lib/db/system-logs", () => ({ recordSystemLog: vi.fn(async () => undefined) }));

import { logger } from "@/lib/logger";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { recordSystemLog } from "@/lib/db/system-logs";
import {
  finishCalendarCircuitProbe,
  noteCalendarCircuitOutcome
} from "@/lib/calendar-tools/calendar-circuit-store";
import {
  bulkCircuitDecision,
  calendarRunClass,
  circuitBreakerRow,
  circuitViewFromRow,
  emptyCircuit,
  noteCircuitFailure,
  noteCircuitSuccess,
  noteProbeFinished,
  noteWorkerPrecheckTimeout,
  recordWorkerPrecheckTimeout,
  WORKER_PRECHECK_TIMEOUT_KEY
} from "../supabase/functions/_shared/ai_flows/calendar_circuit";

const NOW = Date.parse("2026-10-31T15:00:00.000Z");
const OPEN_MS = 5 * 60 * 1000;
const WINDOW_MS = 30 * 60 * 1000;

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
});

describe("worker backoff keeps the drip marker", () => {
  it("writes the rebuilt context through contextKeepingDripFields", () => {
    const src = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");
    const start = src.indexOf("const bulkWait = await bulkCalendarBackoff");
    const end = src.indexOf("const read = await readBookingPrecheck");
    const backoff = src.slice(start, end);
    expect(backoff).toContain("contextKeepingDripFields");
    expect(src).toContain('readBookingPrecheck(supabase, run, bulkWait === "probe")');
    expect(src).toContain("recordWorkerPrecheckTimeout");
    expect(src).toContain('read.kind === "unread" && read.cause === "timeout"');
    expect(src).toContain("precheck_latency_ms");
    expect(src).toContain("ai_flow_booking_precheck");
    const holdAt = src.indexOf('if (decision.action === "hold")');
    expect(src.slice(holdAt, holdAt + 700)).toContain("contextKeepingDripFields");
    expect(src).toContain("probe: true");
    expect(backoff).toContain("buildContext(scope, approval, routing)");
    expect(backoff).toContain("run.context");
    expect(src).toContain("contextKeepingDripFields");
  });
});

describe("calendar run class", () => {
  it("treats drip and bulk enrollments as bulk, and live channels as live", () => {
    expect(calendarRunClass({ channel: "sms", drip: true })).toBe("bulk");
    expect(calendarRunClass({ channel: "contact_created", drip: false })).toBe("bulk");
    expect(calendarRunClass({ channel: "tag_changed", drip: false })).toBe("bulk");
    expect(calendarRunClass({ channel: "birthday", drip: false })).toBe("bulk");
    expect(calendarRunClass({ channel: "schedule", drip: false })).toBe("bulk");
    expect(calendarRunClass({ channel: "sms", drip: false })).toBe("live");
    expect(calendarRunClass({ channel: "email", drip: false })).toBe("live");
    expect(calendarRunClass({ channel: "tenant_email", drip: false })).toBe("live");
    expect(calendarRunClass({ channel: "webhook", drip: false })).toBe("live");
    expect(calendarRunClass({ channel: "inbound_call_completed", drip: false })).toBe("live");
    expect(calendarRunClass({ channel: null, drip: false })).toBe("live");
    expect(calendarRunClass({ channel: "", drip: false })).toBe("live");
  });
});

describe("noteCircuitFailure", () => {
  it("opens on the third failure inside the window and ignores more while open", () => {
    let row = emptyCircuit();
    for (let i = 0; i < 2; i += 1) {
      const next = noteCircuitFailure(row, NOW + i * 1000, "events:primary");
      expect(next.opened).toBe(false);
      expect(next.row.state).toBe("closed");
      row = next.row;
    }
    expect(row.failureCount).toBe(2);
    const opened = noteCircuitFailure(row, NOW + 4000, "events:primary");
    expect(opened.opened).toBe(true);
    expect(opened.row.state).toBe("open");
    expect(opened.row.openUntilMs).toBe(NOW + 4000 + OPEN_MS);
    const held = noteCircuitFailure(opened.row, NOW + 5000, "events:primary");
    expect(held.opened).toBe(false);
    expect(held.row.openUntilMs).toBe(opened.row.openUntilMs);
  });

  it("does not add one calendar's failure onto another calendar's streak", () => {
    let row = emptyCircuit();
    row = noteCircuitFailure(row, NOW, "events:primary").row;
    row = noteCircuitFailure(row, NOW + 1000, "events:primary").row;
    expect(row.failureCount).toBe(2);
    const other = noteCircuitFailure(row, NOW + 2000, "events:other");
    expect(other.opened).toBe(false);
    expect(other.changed).toBe(false);
    expect(other.row.failureCount).toBe(2);
    expect(other.row.failingKey).toBe("events:primary");
    const third = noteCircuitFailure(other.row, NOW + 3000, "events:primary");
    expect(third.opened).toBe(true);
    expect(third.row.failingKey).toBe("events:primary");
    const afterWindow = noteCircuitFailure(
      { ...row, windowStartedAtMs: NOW - WINDOW_MS - 1 },
      NOW,
      "events:other"
    );
    expect(afterWindow.opened).toBe(false);
    expect(afterWindow.row.failureCount).toBe(1);
    expect(afterWindow.row.failingKey).toBe("events:other");
  });

  it("starts a new window after the old one expires, and a half-open failure reopens", () => {
    const stale = noteCircuitFailure(
      { ...emptyCircuit(), failureCount: 4, windowStartedAtMs: NOW - WINDOW_MS - 1 },
      NOW,
      "events:primary"
    );
    expect(stale.opened).toBe(false);
    expect(stale.row.failureCount).toBe(1);
    expect(stale.row.windowStartedAtMs).toBe(NOW);

    const missingUntil = noteCircuitFailure(
      { ...emptyCircuit(), state: "open", failureCount: 5, openUntilMs: null, windowStartedAtMs: NOW },
      NOW,
      "events:primary"
    );
    expect(missingUntil.opened).toBe(true);
    expect(missingUntil.row.state).toBe("open");
    expect(missingUntil.row.openUntilMs).toBe(NOW + OPEN_MS);

    const expiredOpen = noteCircuitFailure(
      {
        ...emptyCircuit(),
        state: "open",
        failureCount: 3,
        openUntilMs: NOW - 60_000,
        windowStartedAtMs: NOW - 2 * 60 * 60 * 1000,
        failingKey: "events:primary"
      },
      NOW,
      "events:primary"
    );
    expect(expiredOpen.opened).toBe(true);
    expect(expiredOpen.row.state).toBe("open");
    expect(expiredOpen.row.failureCount).toBe(3);
    expect(expiredOpen.row.openUntilMs).toBe(NOW + OPEN_MS);

    const reopened = noteCircuitFailure(
      { ...emptyCircuit(), state: "half_open", probeId: "run-1", probeUntilMs: NOW + 1000 },
      NOW,
      "events:primary"
    );
    expect(reopened.opened).toBe(true);
    expect(reopened.row.state).toBe("open");
    expect(reopened.row.probeId).toBeNull();
    expect(reopened.row.openUntilMs).toBe(NOW + OPEN_MS);
  });
});

describe("noteCircuitSuccess and bulk decisions", () => {
  it("closes an open breaker and leaves a closed one quiet", () => {
    const fromOpen = noteCircuitSuccess(
      { ...emptyCircuit(), state: "open", failureCount: 3, failingKey: "events:primary" },
      "events:primary"
    );
    expect(fromOpen.closed).toBe(true);
    expect(fromOpen.row).toEqual(emptyCircuit());
    const fromHalf = noteCircuitSuccess(
      { ...emptyCircuit(), state: "half_open", failingKey: "events:primary" },
      "events:primary"
    );
    expect(fromHalf.closed).toBe(true);
    expect(noteCircuitSuccess(emptyCircuit(), "events:primary").closed).toBe(false);
    const gap = 6 * 60 * 1000;
    let spaced = emptyCircuit();
    spaced = noteCircuitFailure(spaced, NOW, "events:primary").row;
    spaced = noteCircuitFailure(spaced, NOW + gap, "events:primary").row;
    expect(spaced.failureCount).toBe(2);
    expect(noteCircuitFailure(spaced, NOW + gap * 2, "events:primary").opened).toBe(true);
    const streak = noteCircuitFailure(emptyCircuit(), NOW, "events:primary").row;
    const other = noteCircuitSuccess(
      noteCircuitFailure(streak, NOW + 1000, "events:primary").row,
      "events:other"
    );
    expect(other.changed).toBe(false);
    expect(other.row.failureCount).toBe(2);
    const same = noteCircuitSuccess(other.row, "events:primary");
    expect(same.changed).toBe(true);
    expect(same.row.failureCount).toBe(0);
    const openOther = noteCircuitSuccess(
      { ...emptyCircuit(), state: "open", failureCount: 3, failingKey: "events:primary", openUntilMs: NOW + 1000 },
      "events:other"
    );
    expect(openOther.closed).toBe(false);
    expect(openOther.changed).toBe(false);
    expect(openOther.row.failingKey).toBe("events:primary");
    const expiredOpen = noteCircuitSuccess(
      { ...emptyCircuit(), state: "open", failureCount: 3, failingKey: "events:primary", openUntilMs: NOW - 1000 },
      "events:other"
    );
    expect(expiredOpen.closed).toBe(false);
    expect(expiredOpen.changed).toBe(false);
    const halfOther = noteCircuitSuccess(
      { ...emptyCircuit(), state: "half_open", failingKey: "events:primary" },
      "events:other"
    );
    expect(halfOther.closed).toBe(false);
    expect(halfOther.changed).toBe(false);
    expect(halfOther.row.failingKey).toBe("events:primary");
    expect(
      noteCircuitSuccess(
        { ...emptyCircuit(), state: "half_open", failingKey: "events:primary" },
        "events:primary"
      ).closed
    ).toBe(true);
  });

  it("backs off bulk runs with stable jitter and lets one probe through", () => {
    expect(bulkCircuitDecision(null, "run-a", NOW)).toEqual({ action: "proceed" });
    expect(bulkCircuitDecision(emptyCircuit(), "run-a", NOW)).toEqual({ action: "proceed" });
    const open = {
      ...emptyCircuit(),
      state: "open" as const,
      openUntilMs: NOW + 60_000,
      failureCount: 5
    };
    const a = bulkCircuitDecision(open, "run-a", NOW);
    const b = bulkCircuitDecision(open, "run-b", NOW);
    const again = bulkCircuitDecision(open, "run-a", NOW);
    expect(a.action).toBe("backoff");
    expect(b.action).toBe("backoff");
    if (a.action === "backoff" && b.action === "backoff" && again.action === "backoff") {
      expect(a.resumeAtMs).toBeGreaterThanOrEqual(open.openUntilMs!);
      expect(a.resumeAtMs).toBe(again.resumeAtMs);
      expect(a.resumeAtMs).not.toBe(b.resumeAtMs);
    }
    expect(bulkCircuitDecision({ ...open, openUntilMs: null }, "run-a", NOW)).toEqual({ action: "probe" });
    expect(bulkCircuitDecision({ ...open, openUntilMs: NOW }, "run-a", NOW)).toEqual({ action: "probe" });
    expect(bulkCircuitDecision(open, "run-a", NOW, 0)).toEqual({
      action: "backoff",
      resumeAtMs: open.openUntilMs!
    });
    expect(bulkCircuitDecision(open, "run-a", NOW, Number.NaN).action).toBe("backoff");

    const half = {
      ...emptyCircuit(),
      state: "half_open" as const,
      probeId: "run-a",
      probeUntilMs: NOW + 10_000
    };
    expect(bulkCircuitDecision(half, "run-a", NOW)).toEqual({ action: "probe" });
    const other = bulkCircuitDecision(half, "run-b", NOW);
    expect(other.action).toBe("backoff");
    expect(bulkCircuitDecision({ ...half, probeUntilMs: NOW }, "run-b", NOW)).toEqual({ action: "probe" });
    expect(bulkCircuitDecision({ ...half, probeUntilMs: null, probeId: "run-a" }, "run-b", NOW)).toEqual({
      action: "probe"
    });
  });
});

describe("noteProbeFinished", () => {
  it("closes only a half-open probe", () => {
    const half = noteProbeFinished({ ...emptyCircuit(), state: "half_open", failingKey: "events:primary" });
    expect(half.closed).toBe(true);
    expect(half.row).toEqual(emptyCircuit());
    expect(noteProbeFinished({ ...emptyCircuit(), state: "open", failingKey: "events:primary" }).changed).toBe(
      false
    );
    expect(noteProbeFinished(emptyCircuit()).changed).toBe(false);
  });
});

describe("circuitViewFromRow", () => {
  it("reads a row and rejects junk", () => {
    expect(circuitViewFromRow(null)).toBeNull();
    expect(circuitViewFromRow("nope")).toBeNull();
    expect(circuitViewFromRow({ state: "open", failure_count: 2.9 })).toMatchObject({
      state: "open",
      failureCount: 2
    });
    expect(circuitViewFromRow({ state: "half_open", failure_count: 0, probe_id: "" })).toMatchObject({
      state: "half_open",
      failureCount: 0,
      probeId: null
    });
    expect(circuitViewFromRow({ state: "half_open", failure_count: -3, probe_id: "run-1" })).toMatchObject({
      failureCount: 0,
      probeId: "run-1"
    });
    expect(circuitViewFromRow({ failing_key: "events:primary" })?.failingKey).toBe("events:primary");
    expect(circuitViewFromRow({ failing_key: "" })?.failingKey).toBeNull();
    expect(
      circuitViewFromRow({
        state: "nope",
        failure_count: "5",
        window_started_at: "",
        open_until: "nope",
        probe_id: 4,
        probe_until: "2026-10-31T15:00:00.000Z"
      })
    ).toMatchObject({
      state: "closed",
      failureCount: 0,
      windowStartedAtMs: null,
      openUntilMs: null,
      probeId: null,
      probeUntilMs: NOW
    });
  });
});

describe("noteCalendarCircuitOutcome", () => {
  const BIZ = "11111111-1111-4111-8111-111111111111";

  function db(read: { data: unknown; error: { message: string } | null }, upsertError: { message: string } | null = null) {
    const upserts: Array<Record<string, unknown>> = [];
    const maybeSingle = vi.fn().mockResolvedValue(read);
    const eq = vi.fn(() => ({ maybeSingle }));
    const select = vi.fn(() => ({ eq }));
    const upsert = vi.fn(async (row: Record<string, unknown>) => {
      upserts.push(row);
      return { error: upsertError };
    });
    return { client: { from: vi.fn(() => ({ select, upsert })) }, upserts };
  }

  it("closes a half-open probe that never saw its failing calendar", async () => {
    await finishCalendarCircuitProbe(BIZ, new Date(NOW));
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();

    process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54321";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-test";
    const half = db({
      data: {
        state: "half_open",
        failure_count: 3,
        window_started_at: new Date(NOW).toISOString(),
        open_until: new Date(NOW + OPEN_MS).toISOString(),
        probe_id: "run-a",
        probe_until: new Date(NOW + 1000).toISOString(),
        failing_key: "events:primary"
      },
      error: null
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValueOnce(half.client as never);
    await finishCalendarCircuitProbe(BIZ, new Date(NOW));
    expect(half.upserts[0]).toMatchObject({ state: "closed", failure_count: 0 });
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "calendar_circuit_closed", businessId: BIZ })
    );

    const stillOpen = db({
      data: {
        state: "open",
        failure_count: 3,
        failing_key: "events:primary"
      },
      error: null
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValueOnce(stillOpen.client as never);
    await finishCalendarCircuitProbe(BIZ, new Date(NOW));
    expect(stillOpen.upserts).toHaveLength(0);

    vi.mocked(createSupabaseServiceClient).mockRejectedValueOnce("finish down");
    await finishCalendarCircuitProbe(BIZ, new Date(NOW));
    expect(logger.warn).toHaveBeenCalledWith(
      "calendar circuit: probe finish failed",
      expect.objectContaining({ error: "finish down" })
    );
    vi.mocked(createSupabaseServiceClient).mockRejectedValueOnce(new Error("finish boom"));
    await finishCalendarCircuitProbe(BIZ, new Date(NOW));
    expect(logger.warn).toHaveBeenCalledWith(
      "calendar circuit: probe finish failed",
      expect.objectContaining({ error: "finish boom" })
    );
  });

  it("does nothing without service credentials", async () => {
    await noteCalendarCircuitOutcome(BIZ, false, "events:primary", new Date(NOW));
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
  });

  it("opens once, stays quiet while open, then closes on a good read", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54321";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-test";
    const closed = db({ data: null, error: null });
    vi.mocked(createSupabaseServiceClient).mockResolvedValueOnce(closed.client as never);
    await noteCalendarCircuitOutcome(BIZ, false, "events:primary", new Date(NOW));
    expect(closed.upserts[0]).toMatchObject({ state: "closed", failure_count: 1, opened_at: null });
    expect(recordSystemLog).not.toHaveBeenCalled();

    const almost = db({
      data: {
        state: "closed",
        failure_count: 2,
        window_started_at: new Date(NOW).toISOString(),
        open_until: null,
        probe_id: null,
        probe_until: null
      },
      error: null
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValueOnce(almost.client as never);
    await noteCalendarCircuitOutcome(BIZ, false, "events:primary", new Date(NOW + 1000));
    expect(almost.upserts[0]).toMatchObject({ state: "open", failure_count: 3, failing_key: "events:primary" });
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "calendar_circuit_opened", level: "error", businessId: BIZ })
    );

    const stillOpen = db({
      data: {
        state: "open",
        failure_count: 5,
        window_started_at: new Date(NOW).toISOString(),
        open_until: new Date(NOW + OPEN_MS).toISOString(),
        probe_id: null,
        probe_until: null
      },
      error: null
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValueOnce(stillOpen.client as never);
    await noteCalendarCircuitOutcome(BIZ, false, "events:primary", new Date(NOW + 2000));
    expect(stillOpen.upserts).toHaveLength(0);

    const healed = db({
      data: {
        state: "open",
        failure_count: 5,
        window_started_at: new Date(NOW).toISOString(),
        open_until: new Date(NOW + OPEN_MS).toISOString(),
        probe_id: null,
        probe_until: null
      },
      error: null
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValueOnce(healed.client as never);
    await noteCalendarCircuitOutcome(BIZ, true, "events:primary", new Date(NOW + 3000));
    expect(healed.upserts[0]).toMatchObject({ state: "closed", failure_count: 0, opened_at: null });
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "calendar_circuit_closed", level: "info" })
    );
  });

  it("does not write when a success leaves a closed breaker unchanged", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54321";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-test";
    const idle = db({ data: null, error: null });
    vi.mocked(createSupabaseServiceClient).mockResolvedValueOnce(idle.client as never);
    await noteCalendarCircuitOutcome(BIZ, true, "events:primary", new Date(NOW));
    expect(idle.upserts).toHaveLength(0);
    expect(recordSystemLog).not.toHaveBeenCalled();
  });

  it("warns when the table or the client fails", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54321";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "   ";
    await noteCalendarCircuitOutcome(BIZ, true, "events:primary", new Date(NOW));
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();

    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-test";
    const denied = db({ data: null, error: { message: "denied" } });
    vi.mocked(createSupabaseServiceClient).mockResolvedValueOnce(denied.client as never);
    await noteCalendarCircuitOutcome(BIZ, false, "events:primary", new Date(NOW));
    expect(logger.warn).toHaveBeenCalledWith(
      "calendar circuit: record failed",
      expect.objectContaining({ error: "denied" })
    );

    const writeDenied = db({ data: null, error: null }, { message: "upsert denied" });
    vi.mocked(createSupabaseServiceClient).mockResolvedValueOnce(writeDenied.client as never);
    await noteCalendarCircuitOutcome(BIZ, false, "events:primary", new Date(NOW));
    expect(logger.warn).toHaveBeenCalledWith(
      "calendar circuit: record failed",
      expect.objectContaining({ error: "upsert denied" })
    );

    vi.mocked(createSupabaseServiceClient).mockRejectedValueOnce("factory down");
    await noteCalendarCircuitOutcome(BIZ, false, "events:primary", new Date(NOW));
    expect(logger.warn).toHaveBeenCalledWith(
      "calendar circuit: record failed",
      expect.objectContaining({ error: "factory down" })
    );
  });
});

describe("worker precheck timeout", () => {
  const BIZ = "11111111-1111-4111-8111-111111111111";

  function timeoutDb(opts: {
    data?: unknown;
    readError?: { message: string } | null;
    writeError?: { message: string } | null;
    throwValue?: unknown;
  } = {}) {
    const upserts: Array<Record<string, unknown>> = [];
    const db = {
      from(table: string) {
        expect(table).toBe("calendar_circuit_breakers");
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => {
                if ("throwValue" in opts && opts.readError === undefined && opts.data === undefined) {
                  throw opts.throwValue;
                }
                return { data: opts.data ?? null, error: opts.readError ?? null };
              }
            })
          }),
          upsert: async (row: Record<string, unknown>) => {
            if (opts.writeError && opts.throwValue !== undefined) throw opts.throwValue;
            upserts.push(row);
            return { error: opts.writeError ?? null };
          }
        };
      }
    };
    return { db, upserts };
  }

  it("counts timeouts on one key and does not let another calendar's success clear them", () => {
    const first = noteWorkerPrecheckTimeout(emptyCircuit(), NOW);
    expect(first.opened).toBe(false);
    expect(first.row.failingKey).toBe(WORKER_PRECHECK_TIMEOUT_KEY);
    expect(first.row.failureCount).toBe(1);
    const second = noteWorkerPrecheckTimeout(first.row, NOW + 1000);
    const third = noteWorkerPrecheckTimeout(second.row, NOW + 2000);
    expect(third.opened).toBe(true);
    expect(third.row.state).toBe("open");
    expect(third.row.failingKey).toBe(WORKER_PRECHECK_TIMEOUT_KEY);

    const other = noteCircuitSuccess(first.row, "events:other");
    expect(other.changed).toBe(false);
    expect(other.row.failureCount).toBe(1);

    const busy = noteCircuitFailure(emptyCircuit(), NOW, "events:primary").row;
    const added = noteWorkerPrecheckTimeout(busy, NOW + 1000);
    expect(added.row.failingKey).toBe("events:primary");
    expect(added.row.failureCount).toBe(2);

    const open = third.row;
    expect(noteWorkerPrecheckTimeout(open, NOW + 3000).changed).toBe(false);
  });

  it("writes the same row shape the Node store uses", () => {
    const opened = noteWorkerPrecheckTimeout(
      noteWorkerPrecheckTimeout(noteWorkerPrecheckTimeout(emptyCircuit(), NOW).row, NOW + 1).row,
      NOW + 2
    );
    expect(circuitBreakerRow(BIZ, opened.row, NOW + 2)).toMatchObject({
      business_id: BIZ,
      state: "open",
      failure_count: 3,
      failing_key: WORKER_PRECHECK_TIMEOUT_KEY,
      opened_at: new Date(NOW + 2).toISOString(),
      open_until: new Date(NOW + 2 + 5 * 60 * 1000).toISOString()
    });
    expect(circuitBreakerRow(BIZ, emptyCircuit(), NOW).opened_at).toBeNull();
  });

  it("persists a timeout and reports when the breaker opens", async () => {
    const first = timeoutDb();
    const recorded = await recordWorkerPrecheckTimeout(first.db, BIZ, NOW);
    expect(recorded).toMatchObject({ opened: false, error: null, failureCount: 1 });
    expect(first.upserts[0]).toMatchObject({
      failure_count: 1,
      failing_key: WORKER_PRECHECK_TIMEOUT_KEY,
      state: "closed"
    });

    const seeded = timeoutDb({
      data: {
        state: "closed",
        failure_count: 2,
        window_started_at: new Date(NOW).toISOString(),
        failing_key: WORKER_PRECHECK_TIMEOUT_KEY
      }
    });
    const opened = await recordWorkerPrecheckTimeout(seeded.db, BIZ, NOW + 1000);
    expect(opened.opened).toBe(true);
    expect(opened.failureCount).toBe(3);
    expect(opened.openUntil).toBe(new Date(NOW + 1000 + 5 * 60 * 1000).toISOString());

    const held = timeoutDb({
      data: {
        state: "open",
        failure_count: 3,
        window_started_at: new Date(NOW).toISOString(),
        open_until: new Date(NOW + 60_000).toISOString(),
        failing_key: WORKER_PRECHECK_TIMEOUT_KEY
      }
    });
    const still = await recordWorkerPrecheckTimeout(held.db, BIZ, NOW + 2000);
    expect(still.opened).toBe(false);
    expect(held.upserts).toHaveLength(0);

    const unread = timeoutDb({ readError: { message: "read down" } });
    expect(await recordWorkerPrecheckTimeout(unread.db, BIZ, NOW)).toMatchObject({
      opened: false,
      error: "read down"
    });
    expect(unread.upserts).toHaveLength(0);

    const unwrite = timeoutDb({ writeError: { message: "write down" } });
    expect(await recordWorkerPrecheckTimeout(unwrite.db, BIZ, NOW)).toMatchObject({
      opened: false,
      error: "write down"
    });

    const boom = timeoutDb({ throwValue: new Error("socket") });
    expect(await recordWorkerPrecheckTimeout(boom.db, BIZ, NOW)).toMatchObject({
      error: "socket"
    });
    const text = timeoutDb({ throwValue: "nope" });
    expect(await recordWorkerPrecheckTimeout(text.db, BIZ, NOW)).toMatchObject({
      error: "nope"
    });
  });
});
