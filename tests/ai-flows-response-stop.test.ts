import { describe, expect, it, vi } from "vitest";
import {
  PAUSE_ON_RESPONSE_PAUSED_BY,
  STOP_ON_RESPONSE_CANCELED_BY,
  pauseRunsOnEmailResponse,
  pauseRunsOnResponse,
  stopRunsOnEmailResponse,
  stopRunsOnResponse
} from "../supabase/functions/_shared/ai_flows/response_stop";
import {
  RESPONSE_PAUSE_VAR,
  pauseOnResponseDays,
  readResponsePauseMs,
  responsePauseUntilMs,
  writeResponsePauseMs
} from "../supabase/functions/_shared/follow_up_cadence";

/**
 * Stop-on-response: a lead's inbound text cancels their pending runs of
 * flows whose options.stopOnResponse is true. Mirrors the goal-events
 * guarantees: machine-parked states only, wait-consuming runs exempt, test
 * runs exempt, revision-gated writes, best-effort everywhere.
 */

const BIZ = "00000000-0000-0000-0000-000000000001";
const LEAD = "+16025550111";

type Scripted = { data?: unknown; error?: unknown };

/**
 * Chainable builder: pops one scripted result per terminal await, records
 * every call for wire-shape assertions (mirrors ai-flows-goal-events.test.ts).
 */
function makeDb(results: Scripted[]) {
  const calls: Array<{ table: string; name: string; args: unknown[] }> = [];
  let idx = 0;
  const next = () => results[idx++] ?? { data: null, error: null };
  const from = (table: string) => {
    const builder: Record<string, unknown> = {};
    for (const m of ["select", "update", "eq", "is", "or", "in", "limit", "filter", "maybeSingle"]) {
      builder[m] = (...args: unknown[]) => {
        calls.push({ table, name: m, args });
        return builder;
      };
    }
    builder["then"] = (resolve: (v: unknown) => unknown) => Promise.resolve(next()).then(resolve);
    return builder;
  };
  return { db: { from }, calls };
}

/** A run row as the candidate lookup returns it. */
function runRow(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: "r1",
    flow_id: "f1",
    status: "queued",
    context: { vars: {}, trigger: { from: LEAD } },
    revision: 5,
    ...over
  };
}

/** An ai_flows row whose definition carries the given options. */
function flowRow(id: string, options: Record<string, unknown> | undefined) {
  return {
    id,
    definition: {
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      steps: [],
      ...(options ? { options } : {})
    }
  };
}

describe("stopRunsOnResponse", () => {
  it("no lead phone → noop without touching the db", async () => {
    const { db, calls } = makeDb([]);
    expect(await stopRunsOnResponse(db, BIZ, "")).toEqual({ stoppedRuns: 0 });
    expect(calls).toHaveLength(0);
  });

  it("never throws: a client blow-up returns the noop result", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = {
      from: () => {
        throw new Error("boom");
      }
    };
    expect(await stopRunsOnResponse(db, BIZ, LEAD)).toEqual({ stoppedRuns: 0 });
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("run lookup error → noop (logged, never thrown)", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db } = makeDb([{ data: null, error: { message: "down" } }]);
    expect(await stopRunsOnResponse(db, BIZ, LEAD)).toEqual({ stoppedRuns: 0 });
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("no candidate runs → noop before any flow lookup (null data too)", async () => {
    const { db, calls } = makeDb([{ data: [], error: null }]);
    expect(await stopRunsOnResponse(db, BIZ, LEAD)).toEqual({ stoppedRuns: 0 });
    expect(calls.filter((c) => c.table === "ai_flows")).toHaveLength(0);

    const nullData = makeDb([{ data: null, error: null }]);
    expect(await stopRunsOnResponse(nullData.db, BIZ, LEAD)).toEqual({ stoppedRuns: 0 });
  });

  it("a null flow page cancels nothing (no options to trust)", async () => {
    const { db, calls } = makeDb([
      { data: [runRow()], error: null },
      { data: null, error: null } // flows read returns no rows
    ]);
    expect(await stopRunsOnResponse(db, BIZ, LEAD)).toEqual({ stoppedRuns: 0 });
    expect(calls.some((c) => c.name === "update")).toBe(false);
  });

  it("wait-consuming runs (excludeRunIds) and test runs never reach the flow lookup", async () => {
    const { db, calls } = makeDb([
      {
        data: [
          runRow({ id: "r-consumed" }),
          runRow({
            id: "r-test",
            context: { vars: {}, trigger: { from: LEAD, test_mode: true } }
          })
        ],
        error: null
      }
    ]);
    expect(await stopRunsOnResponse(db, BIZ, LEAD, ["r-consumed"])).toEqual({
      stoppedRuns: 0
    });
    expect(calls.filter((c) => c.table === "ai_flows")).toHaveLength(0);
  });

  it("a run awaiting THIS sender's reply is exempt even when its resume lost the race", async () => {
    // Not in excludeRunIds (its resume lost the revision race and it is
    // still parked), the guard must still keep the reply out of a cancel.
    const { db, calls } = makeDb([
      {
        data: [
          runRow({
            id: "r-waiting",
            status: "awaiting_reply",
            context: { vars: {}, trigger: { from: LEAD }, waiting_reply: { from: LEAD } }
          })
        ],
        error: null
      }
    ]);
    expect(await stopRunsOnResponse(db, BIZ, LEAD)).toEqual({ stoppedRuns: 0 });
    expect(calls.filter((c) => c.table === "ai_flows")).toHaveLength(0);
  });

  it("a wait parked on a DIFFERENT number stays cancelable", async () => {
    const { db } = makeDb([
      {
        data: [
          runRow({
            status: "awaiting_reply",
            context: {
              vars: { lead_phone: LEAD },
              trigger: { from: LEAD },
              waiting_reply: { from: "+16025559999" }
            }
          })
        ],
        error: null
      },
      { data: [flowRow("f1", { stopOnResponse: true })], error: null },
      { data: [{ id: "r1" }], error: null }
    ]);
    expect(await stopRunsOnResponse(db, BIZ, LEAD)).toEqual({ stoppedRuns: 1 });
  });

  it("a flow without stopOnResponse is left alone", async () => {
    const { db, calls } = makeDb([
      { data: [runRow()], error: null },
      { data: [flowRow("f1", undefined)], error: null }
    ]);
    expect(await stopRunsOnResponse(db, BIZ, LEAD)).toEqual({ stoppedRuns: 0 });
    expect(calls.some((c) => c.name === "update")).toBe(false);
  });

  it("flow lookup error → noop (candidates in hand but no options to trust)", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db, calls } = makeDb([
      { data: [runRow()], error: null },
      { data: null, error: { message: "flows down" } }
    ]);
    expect(await stopRunsOnResponse(db, BIZ, LEAD)).toEqual({ stoppedRuns: 0 });
    expect(calls.some((c) => c.name === "update")).toBe(false);
    err.mockRestore();
  });

  it("cancels a stop-on-response run with the owner-stop shape, revision-gated", async () => {
    const { db, calls } = makeDb([
      { data: [runRow({ status: "awaiting_reply" })], error: null },
      { data: [flowRow("f1", { stopOnResponse: true })], error: null },
      { data: [{ id: "r1" }], error: null } // guarded update landed
    ]);
    expect(await stopRunsOnResponse(db, BIZ, LEAD)).toEqual({ stoppedRuns: 1 });

    const update = calls.find((c) => c.name === "update")!.args[0] as Record<string, unknown>;
    expect(update.status).toBe("canceled");
    expect(update.claimed_at).toBeNull();
    expect(update.respond_by_at).toBeNull();
    const canceled = (update.context as Record<string, unknown>).canceled as Record<
      string,
      unknown
    >;
    expect(canceled.by).toBe(STOP_ON_RESPONSE_CANCELED_BY);
    expect(canceled.from_status).toBe("awaiting_reply");

    // The write is gated on the revision read and the stoppable statuses.
    const updateCallStart = calls.findIndex((c) => c.name === "update");
    const guards = calls.slice(updateCallStart);
    expect(guards.some((c) => c.name === "eq" && c.args[0] === "revision" && c.args[1] === 5)).toBe(
      true
    );
    expect(
      guards.some(
        (c) =>
          c.name === "in" &&
          c.args[0] === "status" &&
          Array.isArray(c.args[1]) &&
          (c.args[1] as string[]).includes("awaiting_call")
      )
    ).toBe(true);
  });

  it("only the stop-on-response flow's runs cancel when a lead has several flows pending", async () => {
    const { db, calls } = makeDb([
      {
        data: [runRow({ id: "r-stop", flow_id: "f-stop" }), runRow({ id: "r-keep", flow_id: "f-keep" })],
        error: null
      },
      {
        data: [flowRow("f-stop", { stopOnResponse: true }), flowRow("f-keep", {})],
        error: null
      },
      { data: [{ id: "r-stop" }], error: null }
    ]);
    expect(await stopRunsOnResponse(db, BIZ, LEAD)).toEqual({ stoppedRuns: 1 });
    const idGuards = calls.filter((c) => c.name === "eq" && c.args[0] === "id");
    expect(idGuards.map((c) => c.args[1])).toEqual(["r-stop"]);
  });

  it("a run with a null context still cancels (audit entry built from scratch)", async () => {
    const { db, calls } = makeDb([
      { data: [runRow({ context: null })], error: null },
      { data: [flowRow("f1", { stopOnResponse: true })], error: null },
      { data: [{ id: "r1" }], error: null }
    ]);
    expect(await stopRunsOnResponse(db, BIZ, LEAD)).toEqual({ stoppedRuns: 1 });
    const update = calls.find((c) => c.name === "update")!.args[0] as Record<string, unknown>;
    expect((update.context as Record<string, unknown>).canceled).toBeDefined();
  });

  it("a lost revision race or a write error counts nothing (and never throws)", async () => {
    const raced = makeDb([
      { data: [runRow()], error: null },
      { data: [flowRow("f1", { stopOnResponse: true })], error: null },
      { data: [], error: null } // guarded update matched zero rows
    ]);
    expect(await stopRunsOnResponse(raced.db, BIZ, LEAD)).toEqual({ stoppedRuns: 0 });

    // A null updated payload (no rows selected back) is the same lost race.
    const nullUpdated = makeDb([
      { data: [runRow()], error: null },
      { data: [flowRow("f1", { stopOnResponse: true })], error: null },
      { data: null, error: null }
    ]);
    expect(await stopRunsOnResponse(nullUpdated.db, BIZ, LEAD)).toEqual({ stoppedRuns: 0 });

    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = makeDb([
      { data: [runRow()], error: null },
      { data: [flowRow("f1", { stopOnResponse: true })], error: null },
      { data: null, error: { message: "write down" } }
    ]);
    expect(await stopRunsOnResponse(failed.db, BIZ, LEAD)).toEqual({ stoppedRuns: 0 });
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
});

describe("stopRunsOnEmailResponse", () => {
  it("ignores a blank or non-email sender", async () => {
    const { db, calls } = makeDb([]);
    expect(await stopRunsOnEmailResponse(db, BIZ, "  ")).toEqual({ stoppedRuns: 0 });
    expect(await stopRunsOnEmailResponse(db, BIZ, "not-an-email")).toEqual({ stoppedRuns: 0 });
    expect(calls).toHaveLength(0);
  });

  it("matches lead_email with a filter and cancels the run", async () => {
    const { db, calls } = makeDb([
      {
        data: [
          runRow({
            context: { vars: { lead_email: "jane@example.com" }, trigger: { from: "meta" } }
          })
        ],
        error: null
      },
      { data: [flowRow("f1", { stopOnResponse: true })], error: null },
      { data: [{ id: "r1" }], error: null }
    ]);
    expect(await stopRunsOnEmailResponse(db, BIZ, "  Jane@Example.com ")).toEqual({
      stoppedRuns: 1
    });
    const filter = calls.find((c) => c.name === "filter");
    expect(filter?.args).toEqual(["context->vars->>lead_email", "ilike", "jane@example.com"]);
    expect(calls.some((c) => c.table === "ai_flow_runs" && c.name === "or")).toBe(false);
  });

  it("escapes like wildcards so an underscore is not another person", async () => {
    const { db, calls } = makeDb([{ data: [], error: null }]);
    expect(await stopRunsOnEmailResponse(db, BIZ, "First_Last%@ex\\ample.com")).toEqual({
      stoppedRuns: 0
    });
    const filter = calls.find((c) => c.name === "filter");
    expect(filter?.args).toEqual([
      "context->vars->>lead_email",
      "ilike",
      "first\\_last\\%@ex\\\\ample.com"
    ]);
  });

  it("never throws when the client blows up", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = {
      from: () => {
        throw new Error("boom");
      }
    };
    expect(await stopRunsOnEmailResponse(db, BIZ, "jane@example.com")).toEqual({ stoppedRuns: 0 });
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("a null page, a flow that does not stop, and a lost cancel count as nothing", async () => {
    const empty = makeDb([{ data: null, error: null }]);
    expect(await stopRunsOnEmailResponse(empty.db, BIZ, "jane@example.com")).toEqual({ stoppedRuns: 0 });

    const mixed = makeDb([
      {
        data: [runRow({ id: "r1", flow_id: "f1" }), runRow({ id: "r2", flow_id: "f2" })],
        error: null
      },
      {
        data: [flowRow("f1", { stopOnResponse: true }), flowRow("f2", undefined)],
        error: null
      },
      { data: [], error: null }
    ]);
    expect(await stopRunsOnEmailResponse(mixed.db, BIZ, "jane@example.com")).toEqual({ stoppedRuns: 0 });

    const noFlag = makeDb([
      { data: [runRow()], error: null },
      { data: [flowRow("f1", undefined)], error: null }
    ]);
    expect(await stopRunsOnEmailResponse(noFlag.db, BIZ, "jane@example.com")).toEqual({ stoppedRuns: 0 });
  });

  it("a lookup error and a test run cancel nothing", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const down = makeDb([{ data: null, error: { message: "down" } }]);
    expect(await stopRunsOnEmailResponse(down.db, BIZ, "jane@example.com")).toEqual({ stoppedRuns: 0 });
    const testRun = makeDb([
      {
        data: [
          runRow({
            context: { vars: { lead_email: "jane@example.com" }, trigger: { test_mode: true } }
          })
        ],
        error: null
      }
    ]);
    expect(await stopRunsOnEmailResponse(testRun.db, BIZ, "jane@example.com")).toEqual({ stoppedRuns: 0 });
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
});

describe("response pause helpers", () => {
  const NOW = Date.parse("2026-06-15T22:00:00.000Z");
  const DAY_MS = 24 * 60 * 60_000;

  it("reads, writes, and computes a pause end", () => {
    expect(readResponsePauseMs({})).toBe(0);
    expect(readResponsePauseMs({ [RESPONSE_PAUSE_VAR]: "5000" })).toBe(5000);
    expect(readResponsePauseMs({ [RESPONSE_PAUSE_VAR]: 5000 })).toBe(5000);
    expect(readResponsePauseMs({ [RESPONSE_PAUSE_VAR]: "garbage" })).toBe(0);
    expect(readResponsePauseMs({ [RESPONSE_PAUSE_VAR]: "-5" })).toBe(0);
    expect(readResponsePauseMs({ [RESPONSE_PAUSE_VAR]: "5.7" })).toBe(5);

    const vars: Record<string, unknown> = {};
    writeResponsePauseMs(vars, NOW + 5 * DAY_MS);
    expect(vars[RESPONSE_PAUSE_VAR]).toBe(String(NOW + 5 * DAY_MS));
    writeResponsePauseMs(vars, -10);
    expect(vars[RESPONSE_PAUSE_VAR]).toBe("0");
    writeResponsePauseMs(vars, 100.9);
    expect(vars[RESPONSE_PAUSE_VAR]).toBe("100");

    expect(responsePauseUntilMs(NOW, 5)).toBe(NOW + 5 * DAY_MS);
    expect(responsePauseUntilMs(NOW, 1)).toBe(NOW + DAY_MS);
  });

  it("validates pause days, rejecting anything outside 1 to 30", () => {
    expect(pauseOnResponseDays(undefined)).toBeNull();
    expect(pauseOnResponseDays(null)).toBeNull();
    expect(pauseOnResponseDays({})).toBeNull();
    expect(pauseOnResponseDays({ pauseOnResponse: null })).toBeNull();
    expect(pauseOnResponseDays({ pauseOnResponse: "5" })).toBeNull();
    expect(pauseOnResponseDays({ pauseOnResponse: {} })).toBeNull();
    expect(pauseOnResponseDays({ pauseOnResponse: { days: 0 } })).toBeNull();
    expect(pauseOnResponseDays({ pauseOnResponse: { days: 31 } })).toBeNull();
    expect(pauseOnResponseDays({ pauseOnResponse: { days: 1.5 } })).toBeNull();
    expect(pauseOnResponseDays({ pauseOnResponse: { days: "5" } })).toBeNull();
    expect(pauseOnResponseDays({ pauseOnResponse: { days: 1 } })).toBe(1);
    expect(pauseOnResponseDays({ pauseOnResponse: { days: 5 } })).toBe(5);
    expect(pauseOnResponseDays({ pauseOnResponse: { days: 30 } })).toBe(30);
  });
});

describe("pauseRunsOnResponse", () => {
  const NOW = Date.parse("2026-06-15T22:00:00.000Z");
  const DAY_MS = 24 * 60 * 60_000;
  const UNTIL = NOW + 5 * DAY_MS;

  /** A pause flow row for the given flow id. */
  const pauseFlow = (id: string, days = 5) => flowRow(id, { pauseOnResponse: { days } });

  it("no lead phone → noop without touching the db", async () => {
    const { db, calls } = makeDb([]);
    expect(await pauseRunsOnResponse(db, BIZ, "")).toEqual({ pausedRuns: 0 });
    expect(calls).toHaveLength(0);
  });

  it("never throws: a client blow-up returns the noop result", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = {
      from: () => {
        throw new Error("boom");
      }
    };
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 0 });
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("run lookup error → noop (logged, never thrown)", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db } = makeDb([{ data: null, error: { message: "down" } }]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 0 });
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("no candidate runs → noop before any flow lookup (null data too)", async () => {
    const { db, calls } = makeDb([{ data: [], error: null }]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 0 });
    expect(calls.filter((c) => c.table === "ai_flows")).toHaveLength(0);

    const nullData = makeDb([{ data: null, error: null }]);
    expect(await pauseRunsOnResponse(nullData.db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 0 });
  });

  it("a null flow page pauses nothing (no options to trust)", async () => {
    const { db, calls } = makeDb([
      { data: [runRow()], error: null },
      { data: null, error: null } // flows read returns no rows
    ]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 0 });
    expect(calls.some((c) => c.name === "update")).toBe(false);
  });

  it("wait-consuming runs of a pauseOnResponse flow and test runs never pause", async () => {
    // The flow lookup runs for consumed runs too: a wait-for-reply
    // sequence pauses its waiting run, an explicit pauseOnResponse flow
    // does not, and only the definition tells them apart.
    const { db, calls } = makeDb([
      {
        data: [
          runRow({ id: "r-consumed" }),
          runRow({
            id: "r-test",
            context: { vars: {}, trigger: { from: LEAD, test_mode: true } }
          })
        ],
        error: null
      },
      { data: [flowRow("f1", { pauseOnResponse: { days: 5 } })], error: null }
    ]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, ["r-consumed"], NOW)).toEqual({
      pausedRuns: 0
    });
    expect(calls.some((c) => c.name === "update")).toBe(false);
  });

  it("a run awaiting THIS sender's reply is exempt for pauseOnResponse, even when its resume lost the race", async () => {
    const { db, calls } = makeDb([
      {
        data: [
          runRow({
            id: "r-waiting",
            status: "awaiting_reply",
            context: { vars: {}, trigger: { from: LEAD }, waiting_reply: { from: LEAD } }
          })
        ],
        error: null
      },
      { data: [flowRow("f1", { pauseOnResponse: { days: 5 } })], error: null }
    ]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 0 });
    expect(calls.some((c) => c.name === "update")).toBe(false);
  });

  it("a wait parked on a DIFFERENT number, or with no waiting record, stays pausable", async () => {
    const { db } = makeDb([
      {
        data: [
          runRow({
            status: "awaiting_reply",
            context: {
              vars: { lead_phone: LEAD },
              trigger: { from: LEAD },
              waiting_reply: { from: "+16025559999" }
            }
          }),
          runRow({
            id: "r-norecord",
            status: "awaiting_reply",
            context: { vars: { lead_phone: LEAD }, trigger: { from: LEAD } }
          })
        ],
        error: null
      },
      { data: [pauseFlow("f1")], error: null },
      { data: [{ id: "r1" }], error: null },
      { data: [{ id: "r-norecord" }], error: null }
    ]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 2 });
  });

  it("a flow without pauseOnResponse is left alone", async () => {
    const { db, calls } = makeDb([
      { data: [runRow()], error: null },
      { data: [flowRow("f1", undefined)], error: null }
    ]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 0 });
    expect(calls.some((c) => c.name === "update")).toBe(false);
  });

  it("flow lookup error → noop (candidates in hand but no options to trust)", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db, calls } = makeDb([
      { data: [runRow()], error: null },
      { data: null, error: { message: "flows down" } }
    ]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 0 });
    expect(calls.some((c) => c.name === "update")).toBe(false);
    err.mockRestore();
  });

  it("pauses a pause-on-response run with the pause shape, revision-gated", async () => {
    const { db, calls } = makeDb([
      { data: [runRow({ status: "awaiting_reply" })], error: null },
      { data: [pauseFlow("f1")], error: null },
      { data: [{ id: "r1" }], error: null } // guarded update landed
    ]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 1 });

    const update = calls.find((c) => c.name === "update")!.args[0] as Record<string, unknown>;
    expect(update.earliest_claim_at).toBe(new Date(UNTIL).toISOString());
    expect(update.updated_at).toBe(new Date(NOW).toISOString());
    const context = update.context as Record<string, unknown>;
    const vars = context.vars as Record<string, unknown>;
    expect(vars[RESPONSE_PAUSE_VAR]).toBe(String(UNTIL));
    const paused = context.response_pause as Record<string, unknown>;
    expect(paused.by).toBe(PAUSE_ON_RESPONSE_PAUSED_BY);
    expect(paused.days).toBe(5);
    expect(paused.at).toBe(new Date(NOW).toISOString());
    expect(paused.until).toBe(new Date(UNTIL).toISOString());
    expect(paused.from_status).toBe("awaiting_reply");

    // The write is gated on the revision read and the stoppable statuses.
    const updateCallStart = calls.findIndex((c) => c.name === "update");
    const guards = calls.slice(updateCallStart);
    expect(guards.some((c) => c.name === "eq" && c.args[0] === "revision" && c.args[1] === 5)).toBe(
      true
    );
    expect(
      guards.some(
        (c) =>
          c.name === "in" &&
          c.args[0] === "status" &&
          Array.isArray(c.args[1]) &&
          (c.args[1] as string[]).includes("awaiting_call")
      )
    ).toBe(true);
  });

  it("only the pause-on-response flow's runs pause when a lead has several flows pending", async () => {
    const { db, calls } = makeDb([
      {
        data: [runRow({ id: "r-pause", flow_id: "f-pause" }), runRow({ id: "r-keep", flow_id: "f-keep" })],
        error: null
      },
      {
        data: [pauseFlow("f-pause"), flowRow("f-keep", {})],
        error: null
      },
      { data: [{ id: "r-pause" }], error: null }
    ]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 1 });
    const idGuards = calls.filter((c) => c.name === "eq" && c.args[0] === "id");
    expect(idGuards.map((c) => c.args[1])).toEqual(["r-pause"]);
  });

  it("a run with a null context still pauses (vars built from scratch)", async () => {
    const { db, calls } = makeDb([
      { data: [runRow({ context: null })], error: null },
      { data: [pauseFlow("f1")], error: null },
      { data: [{ id: "r1" }], error: null }
    ]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 1 });
    const update = calls.find((c) => c.name === "update")!.args[0] as Record<string, unknown>;
    const vars = (update.context as Record<string, unknown>).vars as Record<string, unknown>;
    expect(vars[RESPONSE_PAUSE_VAR]).toBe(String(UNTIL));
  });

  it("a lost revision race or a write error counts nothing (and never throws)", async () => {
    const raced = makeDb([
      { data: [runRow()], error: null },
      { data: [pauseFlow("f1")], error: null },
      { data: [], error: null } // guarded update matched zero rows
    ]);
    expect(await pauseRunsOnResponse(raced.db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 0 });

    // A null updated payload (no rows selected back) is the same lost race.
    const nullUpdated = makeDb([
      { data: [runRow()], error: null },
      { data: [pauseFlow("f1")], error: null },
      { data: null, error: null }
    ]);
    expect(await pauseRunsOnResponse(nullUpdated.db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 0 });

    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = makeDb([
      { data: [runRow()], error: null },
      { data: [pauseFlow("f1")], error: null },
      { data: null, error: { message: "write down" } }
    ]);
    expect(await pauseRunsOnResponse(failed.db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 0 });
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("a second reply during the pause extends it, never shortens it", async () => {
    const later = UNTIL + 2 * DAY_MS;
    const earlier = UNTIL - 2 * DAY_MS;
    const { db, calls } = makeDb([
      {
        data: [
          runRow({
            id: "r-later",
            context: { vars: { [RESPONSE_PAUSE_VAR]: String(later) }, trigger: { from: LEAD } }
          }),
          runRow({
            id: "r-earlier",
            context: { vars: { [RESPONSE_PAUSE_VAR]: String(earlier) }, trigger: { from: LEAD } }
          })
        ],
        error: null
      },
      { data: [pauseFlow("f1")], error: null },
      { data: [{ id: "r-later" }], error: null },
      { data: [{ id: "r-earlier" }], error: null }
    ]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 2 });
    const updates = calls.filter((c) => c.name === "update").map((c) => c.args[0]) as Array<
      Record<string, unknown>
    >;
    const varsOf = (u: Record<string, unknown>) =>
      (u.context as Record<string, unknown>).vars as Record<string, unknown>;
    expect(varsOf(updates[0])[RESPONSE_PAUSE_VAR]).toBe(String(later));
    expect(updates[0].earliest_claim_at).toBe(new Date(later).toISOString());
    expect(varsOf(updates[1])[RESPONSE_PAUSE_VAR]).toBe(String(UNTIL));
    expect(updates[1].earliest_claim_at).toBe(new Date(UNTIL).toISOString());
  });

  it("an existing claim later than the pause end holds the resume", async () => {
    const claim = UNTIL + 3 * DAY_MS;
    const { db, calls } = makeDb([
      {
        data: [runRow({ earliest_claim_at: new Date(claim).toISOString() })],
        error: null
      },
      { data: [pauseFlow("f1")], error: null },
      { data: [{ id: "r1" }], error: null }
    ]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 1 });
    const update = calls.find((c) => c.name === "update")!.args[0] as Record<string, unknown>;
    expect(update.earliest_claim_at).toBe(new Date(claim).toISOString());
    const vars = (update.context as Record<string, unknown>).vars as Record<string, unknown>;
    expect(vars[RESPONSE_PAUSE_VAR]).toBe(String(UNTIL));
  });
});

describe("pauseRunsOnEmailResponse", () => {
  const NOW = Date.parse("2026-06-15T22:00:00.000Z");
  const DAY_MS = 24 * 60 * 60_000;
  const UNTIL = NOW + 5 * DAY_MS;

  const pauseFlow = (id: string, days = 5) => flowRow(id, { pauseOnResponse: { days } });

  it("ignores a blank or non-email sender", async () => {
    const { db, calls } = makeDb([]);
    expect(await pauseRunsOnEmailResponse(db, BIZ, "  ", NOW)).toEqual({ pausedRuns: 0 });
    expect(await pauseRunsOnEmailResponse(db, BIZ, "not-an-email", NOW)).toEqual({ pausedRuns: 0 });
    expect(calls).toHaveLength(0);
  });

  it("matches lead_email with a filter and pauses the run", async () => {
    const { db, calls } = makeDb([
      {
        data: [
          runRow({
            context: { vars: { lead_email: "jane@example.com" }, trigger: { from: "meta" } }
          })
        ],
        error: null
      },
      { data: [pauseFlow("f1")], error: null },
      { data: [{ id: "r1" }], error: null }
    ]);
    expect(await pauseRunsOnEmailResponse(db, BIZ, "  Jane@Example.com ", NOW)).toEqual({
      pausedRuns: 1
    });
    const filter = calls.find((c) => c.name === "filter");
    expect(filter?.args).toEqual(["context->vars->>lead_email", "ilike", "jane@example.com"]);
    expect(calls.some((c) => c.table === "ai_flow_runs" && c.name === "or")).toBe(false);
    const update = calls.find((c) => c.name === "update")!.args[0] as Record<string, unknown>;
    const vars = (update.context as Record<string, unknown>).vars as Record<string, unknown>;
    expect(vars[RESPONSE_PAUSE_VAR]).toBe(String(UNTIL));
  });

  it("escapes like wildcards so an underscore is not another person", async () => {
    const { db, calls } = makeDb([{ data: [], error: null }]);
    expect(await pauseRunsOnEmailResponse(db, BIZ, "First_Last%@ex\\ample.com", NOW)).toEqual({
      pausedRuns: 0
    });
    const filter = calls.find((c) => c.name === "filter");
    expect(filter?.args).toEqual([
      "context->vars->>lead_email",
      "ilike",
      "first\\_last\\%@ex\\\\ample.com"
    ]);
  });

  it("never throws when the client blows up", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = {
      from: () => {
        throw new Error("boom");
      }
    };
    expect(await pauseRunsOnEmailResponse(db, BIZ, "jane@example.com", NOW)).toEqual({ pausedRuns: 0 });
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("a null page, a flow that does not pause, and a lost pause count as nothing", async () => {
    const empty = makeDb([{ data: null, error: null }]);
    expect(await pauseRunsOnEmailResponse(empty.db, BIZ, "jane@example.com", NOW)).toEqual({ pausedRuns: 0 });

    const mixed = makeDb([
      {
        data: [runRow({ id: "r1", flow_id: "f1" }), runRow({ id: "r2", flow_id: "f2" })],
        error: null
      },
      {
        data: [pauseFlow("f1"), flowRow("f2", undefined)],
        error: null
      },
      { data: [], error: null }
    ]);
    expect(await pauseRunsOnEmailResponse(mixed.db, BIZ, "jane@example.com", NOW)).toEqual({ pausedRuns: 0 });

    const noFlag = makeDb([
      { data: [runRow()], error: null },
      { data: [flowRow("f1", undefined)], error: null }
    ]);
    expect(await pauseRunsOnEmailResponse(noFlag.db, BIZ, "jane@example.com", NOW)).toEqual({ pausedRuns: 0 });
  });

  it("a lookup error and a test run pause nothing", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const down = makeDb([{ data: null, error: { message: "down" } }]);
    expect(await pauseRunsOnEmailResponse(down.db, BIZ, "jane@example.com", NOW)).toEqual({ pausedRuns: 0 });
    const testRun = makeDb([
      {
        data: [
          runRow({
            context: { vars: { lead_email: "jane@example.com" }, trigger: { test_mode: true } }
          })
        ]
      }
    ]);
    expect(await pauseRunsOnEmailResponse(testRun.db, BIZ, "jane@example.com", NOW)).toEqual({ pausedRuns: 0 });
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
});
