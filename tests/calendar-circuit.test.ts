/**
 * Calendar circuit breaker: repeated failures open it, bulk runs wait
 * together, and a live run is not given that backoff.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }
}));
vi.mock("@/lib/supabase/server", () => ({ createSupabaseServiceClient: vi.fn() }));
vi.mock("@/lib/db/system-logs", () => ({ recordSystemLog: vi.fn(async () => undefined) }));

import { logger } from "@/lib/logger";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { recordSystemLog } from "@/lib/db/system-logs";
import { noteCalendarCircuitOutcome } from "@/lib/calendar-tools/calendar-circuit-store";
import {
  bulkCircuitDecision,
  calendarRunClass,
  circuitViewFromRow,
  emptyCircuit,
  noteCircuitFailure,
  noteCircuitSuccess
} from "../supabase/functions/_shared/ai_flows/calendar_circuit";

const NOW = Date.parse("2026-10-31T15:00:00.000Z");
const OPEN_MS = 5 * 60 * 1000;
const WINDOW_MS = 2 * 60 * 1000;

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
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
  it("opens on the fifth failure inside the window and ignores more while open", () => {
    let row = emptyCircuit();
    for (let i = 0; i < 4; i += 1) {
      const next = noteCircuitFailure(row, NOW + i * 1000);
      expect(next.opened).toBe(false);
      expect(next.row.state).toBe("closed");
      row = next.row;
    }
    expect(row.failureCount).toBe(4);
    const opened = noteCircuitFailure(row, NOW + 4000);
    expect(opened.opened).toBe(true);
    expect(opened.row.state).toBe("open");
    expect(opened.row.openUntilMs).toBe(NOW + 4000 + OPEN_MS);
    const held = noteCircuitFailure(opened.row, NOW + 5000);
    expect(held.opened).toBe(false);
    expect(held.row.openUntilMs).toBe(opened.row.openUntilMs);
  });

  it("starts a new window after the old one expires, and a half-open failure reopens", () => {
    const stale = noteCircuitFailure(
      { ...emptyCircuit(), failureCount: 4, windowStartedAtMs: NOW - WINDOW_MS - 1 },
      NOW
    );
    expect(stale.opened).toBe(false);
    expect(stale.row.failureCount).toBe(1);
    expect(stale.row.windowStartedAtMs).toBe(NOW);

    const missingUntil = noteCircuitFailure(
      { ...emptyCircuit(), state: "open", failureCount: 5, openUntilMs: null, windowStartedAtMs: NOW },
      NOW
    );
    expect(missingUntil.row.failureCount).toBe(6);

    const expiredOpen = noteCircuitFailure(
      { ...emptyCircuit(), state: "open", failureCount: 5, openUntilMs: NOW - 1, windowStartedAtMs: NOW },
      NOW
    );
    expect(expiredOpen.opened).toBe(true);

    const reopened = noteCircuitFailure(
      { ...emptyCircuit(), state: "half_open", probeId: "run-1", probeUntilMs: NOW + 1000 },
      NOW
    );
    expect(reopened.opened).toBe(true);
    expect(reopened.row.state).toBe("open");
    expect(reopened.row.probeId).toBeNull();
    expect(reopened.row.openUntilMs).toBe(NOW + OPEN_MS);
  });
});

describe("noteCircuitSuccess and bulk decisions", () => {
  it("closes an open breaker and leaves a closed one quiet", () => {
    const fromOpen = noteCircuitSuccess({ ...emptyCircuit(), state: "open", failureCount: 5 });
    expect(fromOpen.closed).toBe(true);
    expect(fromOpen.row).toEqual(emptyCircuit());
    const fromHalf = noteCircuitSuccess({ ...emptyCircuit(), state: "half_open" });
    expect(fromHalf.closed).toBe(true);
    expect(noteCircuitSuccess(emptyCircuit()).closed).toBe(false);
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
    expect(bulkCircuitDecision(half, "run-a", NOW)).toEqual({ action: "proceed" });
    const other = bulkCircuitDecision(half, "run-b", NOW);
    expect(other.action).toBe("backoff");
    expect(bulkCircuitDecision({ ...half, probeUntilMs: NOW }, "run-b", NOW)).toEqual({ action: "probe" });
    expect(bulkCircuitDecision({ ...half, probeUntilMs: null, probeId: "run-a" }, "run-b", NOW)).toEqual({
      action: "probe"
    });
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

  it("does nothing without service credentials", async () => {
    await noteCalendarCircuitOutcome(BIZ, false, new Date(NOW));
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
  });

  it("opens once, stays quiet while open, then closes on a good read", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54321";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-test";
    const closed = db({ data: null, error: null });
    vi.mocked(createSupabaseServiceClient).mockResolvedValueOnce(closed.client as never);
    await noteCalendarCircuitOutcome(BIZ, false, new Date(NOW));
    expect(closed.upserts[0]).toMatchObject({ state: "closed", failure_count: 1, opened_at: null });
    expect(recordSystemLog).not.toHaveBeenCalled();

    const almost = db({
      data: {
        state: "closed",
        failure_count: 4,
        window_started_at: new Date(NOW).toISOString(),
        open_until: null,
        probe_id: null,
        probe_until: null
      },
      error: null
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValueOnce(almost.client as never);
    await noteCalendarCircuitOutcome(BIZ, false, new Date(NOW + 1000));
    expect(almost.upserts[0]).toMatchObject({ state: "open", failure_count: 5 });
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
    await noteCalendarCircuitOutcome(BIZ, false, new Date(NOW + 2000));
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
    await noteCalendarCircuitOutcome(BIZ, true, new Date(NOW + 3000));
    expect(healed.upserts[0]).toMatchObject({ state: "closed", failure_count: 0, opened_at: null });
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "calendar_circuit_closed", level: "info" })
    );
  });

  it("warns when the table or the client fails", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54321";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "   ";
    await noteCalendarCircuitOutcome(BIZ, true, new Date(NOW));
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();

    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-test";
    const denied = db({ data: null, error: { message: "denied" } });
    vi.mocked(createSupabaseServiceClient).mockResolvedValueOnce(denied.client as never);
    await noteCalendarCircuitOutcome(BIZ, false, new Date(NOW));
    expect(logger.warn).toHaveBeenCalledWith(
      "calendar circuit: record failed",
      expect.objectContaining({ error: "denied" })
    );

    const writeDenied = db({ data: null, error: null }, { message: "upsert denied" });
    vi.mocked(createSupabaseServiceClient).mockResolvedValueOnce(writeDenied.client as never);
    await noteCalendarCircuitOutcome(BIZ, true, new Date(NOW));
    expect(logger.warn).toHaveBeenCalledWith(
      "calendar circuit: record failed",
      expect.objectContaining({ error: "upsert denied" })
    );

    vi.mocked(createSupabaseServiceClient).mockRejectedValueOnce("factory down");
    await noteCalendarCircuitOutcome(BIZ, false, new Date(NOW));
    expect(logger.warn).toHaveBeenCalledWith(
      "calendar circuit: record failed",
      expect.objectContaining({ error: "factory down" })
    );
  });
});
