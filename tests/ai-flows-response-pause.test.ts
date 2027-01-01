import { describe, expect, it, vi } from "vitest";
import {
  PAUSE_ON_RESPONSE_PAUSED_BY,
  isSubstantiveReplyText,
  isWaitSequenceHoldFlow,
  pauseRunsOnEmailResponse,
  pauseRunsOnResponse
} from "../supabase/functions/_shared/ai_flows/response_stop";
import { stopRunsOnResponse } from "../supabase/functions/_shared/ai_flows/response_stop";
import {
  RESPONSE_PAUSE_TRIGGER_VAR,
  RESPONSE_PAUSE_VAR,
  RESPONSE_PAUSE_DAY_MS,
  WAIT_SEQUENCE_HOLD_VAR,
  WAIT_SEQUENCE_PAUSE_LEAD_VAR,
  WAIT_SEQUENCE_PAUSE_VAR,
  readWaitSequencePauseMs,
  waitSequenceLeadHoldUntilMs
} from "../supabase/functions/_shared/follow_up_cadence";

/**
 * Pause-on-response: a lead's inbound text parks their pending runs of
 * flows whose options.pauseOnResponse is set, until the reply plus the
 * flow's pause days, instead of canceling them. Mirrors the stop guarantees:
 * machine-parked states only, wait-consuming runs exempt, test runs exempt,
 * revision-gated writes, best-effort everywhere. A second reply during the
 * pause extends it; the run is never canceled and resumes at its next step.
 */

const BIZ = "00000000-0000-0000-0000-000000000001";
const LEAD = "+16025550111";
const NOW = Date.parse("2026-11-16T15:00:00.000Z");
const FIVE_DAYS_MS = 5 * RESPONSE_PAUSE_DAY_MS;

type Scripted = { data?: unknown; error?: unknown };

/**
 * Chainable builder: pops one scripted result per terminal await, records
 * every call for wire-shape assertions (mirrors ai-flows-response-stop.test.ts).
 */
function makeDb(results: Scripted[]) {
  const calls: Array<{ table: string; name: string; args: unknown[] }> = [];
  let idx = 0;
  const next = () => results[idx++] ?? { data: null, error: null };
  const from = (table: string) => {
    const builder: Record<string, unknown> = {};
    for (const m of [
      "select",
      "update",
      "eq",
      "is",
      "or",
      "in",
      "limit",
      "filter",
      "maybeSingle",
      "order",
      "gt",
      "ilike",
      "neq"
    ]) {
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
    earliest_claim_at: null,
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

function pauseUpdate(calls: Array<{ table: string; name: string; args: unknown[] }>) {
  const update = calls.find((c) => c.name === "update")!.args[0] as Record<string, unknown>;
  return update;
}

describe("pauseRunsOnResponse", () => {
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
    expect(await pauseRunsOnResponse(db, BIZ, LEAD)).toEqual({ pausedRuns: 0 });
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("run lookup error → noop (logged, never thrown)", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db } = makeDb([{ data: null, error: { message: "down" } }]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD)).toEqual({ pausedRuns: 0 });
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("no candidate runs → noop before any flow lookup (null data too)", async () => {
    const { db, calls } = makeDb([{ data: [], error: null }]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 0 });
    expect(calls.filter((c) => c.table === "ai_flows")).toHaveLength(0);

    const nullData = makeDb([{ data: null, error: null }]);
    expect(await pauseRunsOnResponse(nullData.db, BIZ, LEAD, [], NOW)).toEqual({
      pausedRuns: 0
    });
  });

  it("wait-consuming runs of a pauseOnResponse flow and test runs never pause", async () => {
    // The flow lookup now runs for consumed runs too: whether they pause
    // depends on the definition (a wait-for-reply sequence pauses its
    // waiting run, an explicit pauseOnResponse flow does not).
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

  it("a wait parked on a DIFFERENT number stays pausable", async () => {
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
      { data: [flowRow("f1", { pauseOnResponse: { days: 5 } })], error: null },
      { data: [{ id: "r1" }], error: null }
    ]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 1 });
  });

  it("flow lookup error → noop (candidates in hand but no days to trust)", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db, calls } = makeDb([
      { data: [runRow()], error: null },
      { data: null, error: { message: "flows down" } }
    ]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 0 });
    expect(calls.some((c) => c.name === "update")).toBe(false);
    err.mockRestore();
  });

  it("a flow without pauseOnResponse is left alone (including a stop-only flow)", async () => {
    const { db, calls } = makeDb([
      { data: [runRow()], error: null },
      { data: [flowRow("f1", { stopOnResponse: true })], error: null }
    ]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 0 });
    expect(calls.some((c) => c.name === "update")).toBe(false);

    const noOptions = makeDb([
      { data: [runRow()], error: null },
      { data: [flowRow("f1", undefined)], error: null }
    ]);
    expect(await pauseRunsOnResponse(noOptions.db, BIZ, LEAD, [], NOW)).toEqual({
      pausedRuns: 0
    });
    expect(noOptions.calls.some((c) => c.name === "update")).toBe(false);
  });

  it("a flow with invalid pause days is skipped, never paused", async () => {
    for (const bad of [{ days: 0 }, { days: 31 }, { days: "5" }, { days: 2.5 }, {}]) {
      const { db, calls } = makeDb([
        { data: [runRow()], error: null },
        { data: [flowRow("f1", { pauseOnResponse: bad })], error: null }
      ]);
      expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 0 });
      expect(calls.some((c) => c.name === "update")).toBe(false);
    }
  });

  it("parks a pause-flow run for 5 days: status untouched, claim pushed out, no cancel", async () => {
    const { db, calls } = makeDb([
      { data: [runRow({ status: "queued" })], error: null },
      { data: [flowRow("f1", { pauseOnResponse: { days: 5 } })], error: null },
      { data: [{ id: "r1" }], error: null } // guarded update landed
    ]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 1 });

    const update = pauseUpdate(calls);
    // The run is NOT canceled: no status in the update at all.
    expect(update.status).toBeUndefined();
    expect(update.claimed_at).toBeUndefined();
    expect(update.earliest_claim_at).toBe(new Date(NOW + FIVE_DAYS_MS).toISOString());
    const vars = (update.context as Record<string, unknown>).vars as Record<string, unknown>;
    expect(vars[RESPONSE_PAUSE_VAR]).toBe(String(NOW + FIVE_DAYS_MS));
    const pause = (update.context as Record<string, unknown>).response_pause as Record<
      string,
      unknown
    >;
    expect(pause.by).toBe(PAUSE_ON_RESPONSE_PAUSED_BY);
    expect(pause.until).toBe(new Date(NOW + FIVE_DAYS_MS).toISOString());
    expect(pause.days).toBe(5);
    expect(pause.from_status).toBe("queued");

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

  it("a second reply during the pause extends it to the later end", async () => {
    const firstPauseEnd = NOW + 3 * RESPONSE_PAUSE_DAY_MS;
    const secondReplyAt = NOW + 2 * RESPONSE_PAUSE_DAY_MS;
    const { db, calls } = makeDb([
      {
        data: [
          runRow({
            context: {
              vars: { [RESPONSE_PAUSE_VAR]: String(firstPauseEnd) },
              trigger: { from: LEAD }
            },
            earliest_claim_at: new Date(firstPauseEnd).toISOString()
          })
        ],
        error: null
      },
      { data: [flowRow("f1", { pauseOnResponse: { days: 5 } })], error: null },
      { data: [{ id: "r1" }], error: null }
    ]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], secondReplyAt)).toEqual({
      pausedRuns: 1
    });
    const update = pauseUpdate(calls);
    const expectedEnd = secondReplyAt + FIVE_DAYS_MS;
    const vars = (update.context as Record<string, unknown>).vars as Record<string, unknown>;
    expect(vars[RESPONSE_PAUSE_VAR]).toBe(String(expectedEnd));
    expect(update.earliest_claim_at).toBe(new Date(expectedEnd).toISOString());
  });

  it("an existing later pause is kept, and a later claim is never pulled earlier", async () => {
    const laterEnd = NOW + 10 * RESPONSE_PAUSE_DAY_MS;
    const { db, calls } = makeDb([
      {
        data: [
          runRow({
            context: {
              vars: { [RESPONSE_PAUSE_VAR]: String(laterEnd) },
              trigger: { from: LEAD }
            },
            earliest_claim_at: new Date(laterEnd).toISOString()
          })
        ],
        error: null
      },
      { data: [flowRow("f1", { pauseOnResponse: { days: 5 } })], error: null },
      { data: [{ id: "r1" }], error: null }
    ]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 1 });
    const update = pauseUpdate(calls);
    const vars = (update.context as Record<string, unknown>).vars as Record<string, unknown>;
    expect(vars[RESPONSE_PAUSE_VAR]).toBe(String(laterEnd));
    expect(update.earliest_claim_at).toBe(new Date(laterEnd).toISOString());
  });

  it("only the pause flow's runs pause when a lead has several flows pending", async () => {
    const { db, calls } = makeDb([
      {
        data: [
          runRow({ id: "r-pause", flow_id: "f-pause" }),
          runRow({ id: "r-keep", flow_id: "f-keep" })
        ],
        error: null
      },
      {
        data: [
          flowRow("f-pause", { pauseOnResponse: { days: 5 } }),
          flowRow("f-keep", { stopOnResponse: true })
        ],
        error: null
      },
      { data: [{ id: "r-pause" }], error: null }
    ]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 1 });
    const idGuards = calls.filter((c) => c.name === "eq" && c.args[0] === "id");
    expect(idGuards.map((c) => c.args[1])).toEqual(["r-pause"]);
  });

  it("the stop path never cancels a pause-only flow run", async () => {
    const { db, calls } = makeDb([
      { data: [runRow()], error: null },
      { data: [flowRow("f1", { pauseOnResponse: { days: 5 } })], error: null }
    ]);
    expect(await stopRunsOnResponse(db, BIZ, LEAD)).toEqual({ stoppedRuns: 0 });
    expect(calls.some((c) => c.name === "update")).toBe(false);
  });

  it("a run with a null context still pauses (vars built from scratch)", async () => {
    const { db, calls } = makeDb([
      { data: [runRow({ context: null })], error: null },
      { data: [flowRow("f1", { pauseOnResponse: { days: 5 } })], error: null },
      { data: [{ id: "r1" }], error: null }
    ]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 1 });
    const update = pauseUpdate(calls);
    const vars = (update.context as Record<string, unknown>).vars as Record<string, unknown>;
    expect(vars[RESPONSE_PAUSE_VAR]).toBe(String(NOW + FIVE_DAYS_MS));
  });

  it("a lost revision race or a write error counts nothing (and never throws)", async () => {
    const raced = makeDb([
      { data: [runRow()], error: null },
      { data: [flowRow("f1", { pauseOnResponse: { days: 5 } })], error: null },
      { data: [], error: null } // guarded update matched zero rows
    ]);
    expect(await pauseRunsOnResponse(raced.db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 0 });

    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = makeDb([
      { data: [runRow()], error: null },
      { data: [flowRow("f1", { pauseOnResponse: { days: 5 } })], error: null },
      { data: null, error: { message: "write down" } }
    ]);
    expect(await pauseRunsOnResponse(failed.db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 0 });
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
});

describe("pauseRunsOnEmailResponse", () => {
  it("ignores a blank or non-email sender", async () => {
    const { db, calls } = makeDb([]);
    expect(await pauseRunsOnEmailResponse(db, BIZ, "  ")).toEqual({ pausedRuns: 0 });
    expect(await pauseRunsOnEmailResponse(db, BIZ, "not-an-email")).toEqual({ pausedRuns: 0 });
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
      { data: [flowRow("f1", { pauseOnResponse: { days: 5 } })], error: null },
      { data: [{ id: "r1" }], error: null }
    ]);
    expect(await pauseRunsOnEmailResponse(db, BIZ, "  Jane@Example.com ", NOW)).toEqual({
      pausedRuns: 1
    });
    const filter = calls.find((c) => c.name === "filter");
    expect(filter?.args).toEqual(["context->vars->>lead_email", "ilike", "jane@example.com"]);
    expect(calls.some((c) => c.table === "ai_flow_runs" && c.name === "or")).toBe(false);
    const update = pauseUpdate(calls);
    expect(update.status).toBeUndefined();
    expect(update.earliest_claim_at).toBe(new Date(NOW + FIVE_DAYS_MS).toISOString());
  });

  it("only the pause flow's runs pause when a lead emails back with several flows pending", async () => {
    const { db, calls } = makeDb([
      {
        data: [
          runRow({
            id: "r-pause",
            flow_id: "f-pause",
            context: { vars: { lead_email: "jane@example.com" }, trigger: { from: "meta" } }
          }),
          runRow({
            id: "r-keep",
            flow_id: "f-keep",
            context: { vars: { lead_email: "jane@example.com" }, trigger: { from: "meta" } }
          })
        ],
        error: null
      },
      {
        data: [
          flowRow("f-pause", { pauseOnResponse: { days: 5 } }),
          flowRow("f-keep", { stopOnResponse: true })
        ],
        error: null
      },
      { data: [{ id: "r-pause" }], error: null }
    ]);
    expect(await pauseRunsOnEmailResponse(db, BIZ, "jane@example.com", NOW)).toEqual({
      pausedRuns: 1
    });
    const idGuards = calls.filter((c) => c.name === "eq" && c.args[0] === "id");
    expect(idGuards.map((c) => c.args[1])).toEqual(["r-pause"]);
  });

  it("a lost revision race on the email path counts nothing", async () => {
    const raced = makeDb([
      {
        data: [
          runRow({
            context: { vars: { lead_email: "jane@example.com" }, trigger: { from: "meta" } }
          })
        ],
        error: null
      },
      { data: [flowRow("f1", { pauseOnResponse: { days: 5 } })], error: null },
      { data: [], error: null } // guarded update matched zero rows
    ]);
    expect(await pauseRunsOnEmailResponse(raced.db, BIZ, "jane@example.com", NOW)).toEqual({
      pausedRuns: 0
    });

    // A null updated payload (no rows selected back) is the same lost race.
    const nullUpdated = makeDb([
      {
        data: [
          runRow({
            context: { vars: { lead_email: "jane@example.com" }, trigger: { from: "meta" } }
          })
        ],
        error: null
      },
      { data: [flowRow("f1", { pauseOnResponse: { days: 5 } })], error: null },
      { data: null, error: null }
    ]);
    expect(await pauseRunsOnEmailResponse(nullUpdated.db, BIZ, "jane@example.com", NOW)).toEqual({
      pausedRuns: 0
    });
  });

  it("a null flow page pauses nothing", async () => {
    const { db, calls } = makeDb([
      { data: [runRow()], error: null },
      { data: null, error: null }
    ]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 0 });
    expect(calls.some((c) => c.name === "update")).toBe(false);
  });

  it("never throws when the client blows up", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = {
      from: () => {
        throw new Error("boom");
      }
    };
    expect(await pauseRunsOnEmailResponse(db, BIZ, "jane@example.com")).toEqual({
      pausedRuns: 0
    });
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("an email lookup error pauses nothing (logged, never thrown)", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const down = makeDb([{ data: null, error: { message: "down" } }]);
    expect(await pauseRunsOnEmailResponse(down.db, BIZ, "jane@example.com", NOW)).toEqual({
      pausedRuns: 0
    });
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("a null page, a flow that does not pause, and a test run pause nothing", async () => {
    const empty = makeDb([{ data: null, error: null }]);
    expect(await pauseRunsOnEmailResponse(empty.db, BIZ, "jane@example.com", NOW)).toEqual({
      pausedRuns: 0
    });

    const noFlag = makeDb([
      { data: [runRow()], error: null },
      { data: [flowRow("f1", { stopOnResponse: true })], error: null }
    ]);
    expect(await pauseRunsOnEmailResponse(noFlag.db, BIZ, "jane@example.com", NOW)).toEqual({
      pausedRuns: 0
    });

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
    expect(await pauseRunsOnEmailResponse(testRun.db, BIZ, "jane@example.com", NOW)).toEqual({
      pausedRuns: 0
    });
  });
});

describe("pause trigger recording", () => {
  it("records the SMS trigger id on the run vars and the pause record", async () => {
    const { db, calls } = makeDb([
      { data: [runRow({ status: "queued" })], error: null },
      { data: [flowRow("f1", { pauseOnResponse: { days: 5 } })], error: null },
      { data: [{ id: "r1" }], error: null }
    ]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW, "job-1")).toEqual({ pausedRuns: 1 });
    const update = pauseUpdate(calls);
    const vars = (update.context as Record<string, unknown>).vars as Record<string, unknown>;
    expect(vars[RESPONSE_PAUSE_TRIGGER_VAR]).toBe(JSON.stringify({ sms: "job-1" }));
    const pause = (update.context as Record<string, unknown>).response_pause as Record<
      string,
      unknown
    >;
    expect(pause.trigger).toEqual({ channel: "sms", id: "job-1" });
  });

  it("records the email trigger id on the email path", async () => {
    const { db, calls } = makeDb([
      {
        data: [
          runRow({
            context: { vars: { lead_email: "jane@example.com" }, trigger: { from: "meta" } }
          })
        ],
        error: null
      },
      { data: [flowRow("f1", { pauseOnResponse: { days: 5 } })], error: null },
      { data: [{ id: "r1" }], error: null }
    ]);
    expect(await pauseRunsOnEmailResponse(db, BIZ, "jane@example.com", NOW, "log-1")).toEqual({
      pausedRuns: 1
    });
    const update = pauseUpdate(calls);
    const vars = (update.context as Record<string, unknown>).vars as Record<string, unknown>;
    expect(vars[RESPONSE_PAUSE_TRIGGER_VAR]).toBe(JSON.stringify({ email: "log-1" }));
    const pause = (update.context as Record<string, unknown>).response_pause as Record<
      string,
      unknown
    >;
    expect(pause.trigger).toEqual({ channel: "email", id: "log-1" });
  });

  it("a pause without a trigger keeps the recorded trigger, never clears it", async () => {
    const { db, calls } = makeDb([
      {
        data: [
          runRow({
            status: "queued",
            context: {
              vars: {
                [RESPONSE_PAUSE_VAR]: String(NOW + FIVE_DAYS_MS),
                [RESPONSE_PAUSE_TRIGGER_VAR]: JSON.stringify({ sms: "job-0" })
              },
              trigger: { from: LEAD }
            }
          })
        ],
        error: null
      },
      { data: [flowRow("f1", { pauseOnResponse: { days: 5 } })], error: null },
      { data: [{ id: "r1" }], error: null }
    ]);
    // A retried webhook whose insert deduped has no id to pass: the pause
    // still extends, and the first attempt's trigger stays recorded.
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW + 60_000)).toEqual({ pausedRuns: 1 });
    const update = pauseUpdate(calls);
    const vars = (update.context as Record<string, unknown>).vars as Record<string, unknown>;
    expect(vars[RESPONSE_PAUSE_TRIGGER_VAR]).toBe(JSON.stringify({ sms: "job-0" }));
    const pause = (update.context as Record<string, unknown>).response_pause as Record<
      string,
      unknown
    >;
    expect(pause.trigger).toBeUndefined();
  });

  it("a second pause on the other channel merges triggers, it does not replace", async () => {
    const { db, calls } = makeDb([
      {
        data: [
          runRow({
            context: {
              vars: {
                lead_email: "jane@example.com",
                [RESPONSE_PAUSE_TRIGGER_VAR]: JSON.stringify({ sms: "job-0" })
              },
              trigger: { from: "meta" }
            }
          })
        ],
        error: null
      },
      { data: [flowRow("f1", { pauseOnResponse: { days: 5 } })], error: null },
      { data: [{ id: "r1" }], error: null }
    ]);
    expect(await pauseRunsOnEmailResponse(db, BIZ, "jane@example.com", NOW, "log-1")).toEqual({
      pausedRuns: 1
    });
    const update = pauseUpdate(calls);
    const vars = (update.context as Record<string, unknown>).vars as Record<string, unknown>;
    expect(vars[RESPONSE_PAUSE_TRIGGER_VAR]).toBe(
      JSON.stringify({ sms: "job-0", email: "log-1" })
    );
    const pause = (update.context as Record<string, unknown>).response_pause as Record<
      string,
      unknown
    >;
    expect(pause.trigger).toEqual({ channel: "email", id: "log-1" });
  });
});

/**
 * Item E (BA Fitness, Sam Morrill): a follow-up sequence built from
 * wait_for_reply steps pauses its canned nudges for 5 days on any
 * substantive inbound reply, even when the flow never set pauseOnResponse
 * and even when the reply just resumed the waiting run. Agent claim waits,
 * owner approvals, and booked-call reminders never pause.
 */
describe("wait-for-reply sequence pause (Item E)", () => {
  const SAM_REPLY = "We are in NYC for the holidays but my weight and exercise is going well.";

  function waitFlowRow(
    id: string,
    over: {
      options?: Record<string, unknown>;
      triggerChannel?: string;
      extraSteps?: Array<Record<string, unknown>>;
      steps?: Array<Record<string, unknown>>;
    } = {}
  ) {
    return {
      id,
      definition: {
        version: 1,
        trigger: { channel: over.triggerChannel ?? "webhook", conditions: [] },
        steps: over.steps ?? [
          { id: "s1", type: "send_sms" },
          { id: "s2", type: "wait_for_reply", phoneVar: "lead_phone" },
          { id: "s3", type: "classify" },
          ...(over.extraSteps ?? []),
          { id: "s4", type: "send_sms" }
        ],
        ...(over.options ? { options: over.options } : {})
      }
    };
  }

  it("Sam case: the run the reply just resumed pauses 5 days instead of nudging", async () => {
    const { db, calls } = makeDb([
      {
        data: [
          runRow({
            id: "r-sam",
            status: "queued",
            context: {
              vars: { lead_phone: LEAD, reply_text: SAM_REPLY },
              trigger: { from: "clinic-sheet" },
              waiting_reply: { from: LEAD, result: "reply" }
            }
          })
        ],
        error: null
      },
      { data: [waitFlowRow("f1")], error: null },
      { data: [{ id: "r-sam" }], error: null }
    ]);
    // excludeRunIds carries the resumed run, exactly as the inbound webhook
    // passes it. The wait-sequence pause must still park it.
    expect(
      await pauseRunsOnResponse(db, BIZ, LEAD, ["r-sam"], NOW, "job-sam", SAM_REPLY)
    ).toEqual({ pausedRuns: 1 });
    const update = pauseUpdate(calls);
    expect(update.status).toBeUndefined();
    // Round 2: the reply resumes the run at once. The stamp must NOT push
    // earliest_claim_at, or every authored step after the wait (branch,
    // classify, notify_owner) would sit for 5 days. Only a lead-facing
    // send reached before the pause end is held, by the worker.
    expect(update.earliest_claim_at).toBeNull();
    const vars = (update.context as Record<string, unknown>).vars as Record<string, unknown>;
    expect(vars[WAIT_SEQUENCE_PAUSE_VAR]).toBe(String(NOW + FIVE_DAYS_MS));
    expect(vars[WAIT_SEQUENCE_PAUSE_LEAD_VAR]).toBe(LEAD);
    // The explicit pauseOnResponse var stays untouched: the worker hold
    // keys on the wait-sequence var alone, so an explicit pause keeps its
    // exact old behavior.
    expect(vars[RESPONSE_PAUSE_VAR]).toBeUndefined();
    expect(vars.reply_text).toBe(SAM_REPLY);
    const pause = (update.context as Record<string, unknown>).response_pause as Record<
      string,
      unknown
    >;
    expect(pause.days).toBe(5);
  });

  it("a run still awaiting this sender's reply pauses too", async () => {
    const { db } = makeDb([
      {
        data: [
          runRow({
            status: "awaiting_reply",
            context: { vars: {}, trigger: { from: LEAD }, waiting_reply: { from: LEAD } }
          })
        ],
        error: null
      },
      { data: [waitFlowRow("f1")], error: null },
      { data: [{ id: "r1" }], error: null }
    ]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW, undefined, SAM_REPLY)).toEqual({
      pausedRuns: 1
    });
  });

  it("a queued run between nudges pauses, and a nested wait step counts", async () => {
    const { db } = makeDb([
      { data: [runRow({ status: "queued" })], error: null },
      {
        data: [
          waitFlowRow("f1", {
            steps: [
              {
                id: "b1",
                type: "branch",
                branches: [
                  { id: "a1", steps: [{ id: "s2", type: "wait_for_reply", phoneVar: "lead_phone" }] }
                ],
                else: [{ id: "s3", type: "send_sms" }]
              }
            ]
          })
        ],
        error: null
      },
      { data: [{ id: "r1" }], error: null }
    ]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW, undefined, SAM_REPLY)).toEqual({
      pausedRuns: 1
    });
  });

  it("a new reply during the hold extends a run reparked before a lead send", async () => {
    // The worker reparked this run right before its canned nudge:
    // earliest_claim_at is the old pause end and the hold marker is set.
    // The extension must push the claim to the new end too, or the run
    // wakes at the old end and the worker just reparks it (correct but a
    // wasted claim), and any path that reads the claim alone
    // would think the hold is over.
    const firstEnd = NOW + 3 * RESPONSE_PAUSE_DAY_MS;
    const secondAt = NOW + 2 * RESPONSE_PAUSE_DAY_MS;
    const { db, calls } = makeDb([
      {
        data: [
          runRow({
            context: {
              vars: {
                [WAIT_SEQUENCE_PAUSE_VAR]: String(firstEnd),
                [WAIT_SEQUENCE_PAUSE_LEAD_VAR]: LEAD,
                [WAIT_SEQUENCE_HOLD_VAR]: String(firstEnd)
              },
              trigger: { from: LEAD }
            },
            earliest_claim_at: new Date(firstEnd).toISOString()
          })
        ],
        error: null
      },
      { data: [waitFlowRow("f1")], error: null },
      { data: [{ id: "r1" }], error: null }
    ]);
    expect(
      await pauseRunsOnResponse(db, BIZ, LEAD, [], secondAt, undefined, "Back home next week")
    ).toEqual({ pausedRuns: 1 });
    const update = pauseUpdate(calls);
    expect(update.earliest_claim_at).toBe(new Date(secondAt + FIVE_DAYS_MS).toISOString());
    const vars = (update.context as Record<string, unknown>).vars as Record<string, unknown>;
    expect(vars[WAIT_SEQUENCE_PAUSE_VAR]).toBe(String(secondAt + FIVE_DAYS_MS));
  });

  it("a new reply extends the stamp without pushing a run that is not reparked", async () => {
    // Queued between nudges on an authored sleep (claim in the future for
    // the sleep, not for the hold): the extension updates the pause var
    // but must not push the claim, or the non-lead steps after the sleep
    // would wait out the whole pause.
    const firstEnd = NOW + 3 * RESPONSE_PAUSE_DAY_MS;
    const sleepUntil = NOW + RESPONSE_PAUSE_DAY_MS;
    const secondAt = NOW + 60_000;
    const { db, calls } = makeDb([
      {
        data: [
          runRow({
            context: {
              vars: {
                [WAIT_SEQUENCE_PAUSE_VAR]: String(firstEnd),
                [WAIT_SEQUENCE_PAUSE_LEAD_VAR]: LEAD
              },
              trigger: { from: LEAD }
            },
            earliest_claim_at: new Date(sleepUntil).toISOString()
          })
        ],
        error: null
      },
      { data: [waitFlowRow("f1")], error: null },
      { data: [{ id: "r1" }], error: null }
    ]);
    expect(
      await pauseRunsOnResponse(db, BIZ, LEAD, [], secondAt, undefined, "Back home next week")
    ).toEqual({ pausedRuns: 1 });
    const update = pauseUpdate(calls);
    expect(update.earliest_claim_at).toBe(new Date(sleepUntil).toISOString());
    const vars = (update.context as Record<string, unknown>).vars as Record<string, unknown>;
    expect(vars[WAIT_SEQUENCE_PAUSE_VAR]).toBe(String(secondAt + FIVE_DAYS_MS));
  });

  it("a run parked on a later wait keeps its claim; the hold applies when it resumes", async () => {
    const { db, calls } = makeDb([
      {
        data: [
          runRow({
            status: "awaiting_reply",
            context: {
              vars: { lead_phone: LEAD },
              trigger: { from: "clinic-sheet" },
              waiting_reply: { from: LEAD }
            },
            earliest_claim_at: null
          })
        ],
        error: null
      },
      { data: [waitFlowRow("f1")], error: null },
      { data: [{ id: "r1" }], error: null }
    ]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW, undefined, SAM_REPLY)).toEqual({
      pausedRuns: 1
    });
    const update = pauseUpdate(calls);
    expect(update.status).toBeUndefined();
    expect(update.earliest_claim_at).toBeNull();
    const vars = (update.context as Record<string, unknown>).vars as Record<string, unknown>;
    expect(vars[WAIT_SEQUENCE_PAUSE_VAR]).toBe(String(NOW + FIVE_DAYS_MS));
  });

  it("an extension never delays a run a goal jump already freed from the hold", async () => {
    // The run was reparked before its nudge, then a booking goal jump
    // moved it to the goal step and cleared earliest_claim_at. The stale
    // hold marker remains in vars, but the claim no longer matches the
    // old hold end, so the extension stamps the var and leaves the claim
    // null: the goal step runs at once.
    const firstEnd = NOW + 3 * RESPONSE_PAUSE_DAY_MS;
    const { db, calls } = makeDb([
      {
        data: [
          runRow({
            context: {
              vars: {
                [WAIT_SEQUENCE_PAUSE_VAR]: String(firstEnd),
                [WAIT_SEQUENCE_PAUSE_LEAD_VAR]: LEAD,
                [WAIT_SEQUENCE_HOLD_VAR]: String(firstEnd)
              },
              trigger: { from: LEAD }
            },
            earliest_claim_at: null
          })
        ],
        error: null
      },
      { data: [waitFlowRow("f1")], error: null },
      { data: [{ id: "r1" }], error: null }
    ]);
    expect(
      await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW, undefined, "Booked, see you then")
    ).toEqual({ pausedRuns: 1 });
    expect(pauseUpdate(calls).earliest_claim_at).toBeNull();
  });

  it("claim, approval, and booked-call reminder flows never pause", async () => {
    const flows = [
      waitFlowRow("f-route", { extraSteps: [{ id: "x", type: "route_to_team" }] }),
      waitFlowRow("f-warm", { extraSteps: [{ id: "x", type: "warm_call" }] }),
      waitFlowRow("f-approve", { extraSteps: [{ id: "x", type: "approval_gate" }] }),
      waitFlowRow("f-cal", { triggerChannel: "calendar" }),
      waitFlowRow("f-stop", { options: { stopOnResponse: true } })
    ];
    for (const flow of flows) {
      const { db, calls } = makeDb([
        { data: [runRow({ flow_id: flow.id })], error: null },
        { data: [flow], error: null }
      ]);
      expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW, undefined, SAM_REPLY)).toEqual({
        pausedRuns: 0
      });
      expect(calls.some((c) => c.name === "update")).toBe(false);
    }
  });

  it("human-parked runs (claim wait, owner approval) are never paused", async () => {
    for (const status of ["awaiting_agent", "awaiting_approval"]) {
      const { db, calls } = makeDb([
        { data: [runRow({ status })], error: null },
        { data: [waitFlowRow("f1")], error: null }
      ]);
      expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW, undefined, SAM_REPLY)).toEqual({
        pausedRuns: 0
      });
      expect(calls.some((c) => c.name === "update")).toBe(false);
    }
  });

  it("non-substantive replies do not pause a wait sequence", async () => {
    for (const body of ["", "   ", "1", "STOP", "Liked \"Your intro call is still open\"", "\u{1F44D}"]) {
      const { db, calls } = makeDb([
        { data: [runRow()], error: null },
        { data: [waitFlowRow("f1")], error: null }
      ]);
      expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW, undefined, body)).toEqual({
        pausedRuns: 0
      });
      expect(calls.some((c) => c.name === "update")).toBe(false);
    }
  });

  it("an explicit pauseOnResponse keeps its days and its wait exemption", async () => {
    // Consumed run of a pauseOnResponse flow: still exempt, as before.
    const consumed = makeDb([
      { data: [runRow({ id: "r-consumed" })], error: null },
      { data: [waitFlowRow("f1", { options: { pauseOnResponse: { days: 3 } } })], error: null }
    ]);
    expect(
      await pauseRunsOnResponse(consumed.db, BIZ, LEAD, ["r-consumed"], NOW, undefined, SAM_REPLY)
    ).toEqual({ pausedRuns: 0 });

    // A non-consumed run pauses for the flow's own 3 days, not the default 5.
    const { db, calls } = makeDb([
      { data: [runRow()], error: null },
      { data: [waitFlowRow("f1", { options: { pauseOnResponse: { days: 3 } } })], error: null },
      { data: [{ id: "r1" }], error: null }
    ]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW, undefined, SAM_REPLY)).toEqual({
      pausedRuns: 1
    });
    expect(pauseUpdate(calls).earliest_claim_at).toBe(
      new Date(NOW + 3 * RESPONSE_PAUSE_DAY_MS).toISOString()
    );
  });

  it("an invalid pauseOnResponse is never guessed into the default pause", async () => {
    const { db, calls } = makeDb([
      { data: [runRow()], error: null },
      { data: [waitFlowRow("f1", { options: { pauseOnResponse: { days: 0 } } })], error: null }
    ]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW, undefined, SAM_REPLY)).toEqual({
      pausedRuns: 0
    });
    expect(calls.some((c) => c.name === "update")).toBe(false);
  });

  it("a substantive email reply pauses a wait sequence; a tapback-style one does not", async () => {
    const emailRun = () =>
      runRow({
        context: { vars: { lead_email: "sam@example.com" }, trigger: { from: "clinic-sheet" } }
      });
    const { db, calls } = makeDb([
      { data: [emailRun()], error: null },
      { data: [waitFlowRow("f1")], error: null },
      { data: [{ id: "r1" }], error: null }
    ]);
    expect(
      await pauseRunsOnEmailResponse(db, BIZ, "sam@example.com", NOW, "log-1", SAM_REPLY)
    ).toEqual({ pausedRuns: 1 });
    // Same round-2 shape on the email path: hold var plus lead identity,
    // claim untouched, explicit pause var untouched.
    const update = pauseUpdate(calls);
    expect(update.earliest_claim_at).toBeNull();
    const vars = (update.context as Record<string, unknown>).vars as Record<string, unknown>;
    expect(vars[WAIT_SEQUENCE_PAUSE_VAR]).toBe(String(NOW + FIVE_DAYS_MS));
    expect(vars[WAIT_SEQUENCE_PAUSE_LEAD_VAR]).toBe("sam@example.com");
    expect(vars[RESPONSE_PAUSE_VAR]).toBeUndefined();

    const quiet = makeDb([
      { data: [emailRun()], error: null },
      { data: [waitFlowRow("f1")], error: null }
    ]);
    expect(
      await pauseRunsOnEmailResponse(quiet.db, BIZ, "sam@example.com", NOW, "log-2", "1")
    ).toEqual({ pausedRuns: 0 });
  });

  it("quoted email history does not make a digit answer substantive", async () => {
    const emailRun = () =>
      runRow({
        context: { vars: { lead_email: "sam@example.com" }, trigger: { from: "clinic-sheet" } }
      });
    const quotes = [
      "On Mon, Dec 29, 2026, Sam wrote:\nThanks for reaching out",
      "> Thanks for reaching out",
      "-----Original Message-----\nThanks for reaching out",
      "From: Sam <sam@example.com>\nThanks for reaching out"
    ];
    for (const quote of quotes) {
      const { db, calls } = makeDb([
        { data: [emailRun()], error: null },
        { data: [waitFlowRow("f1")], error: null }
      ]);
      expect(
        await pauseRunsOnEmailResponse(
          db,
          BIZ,
          "sam@example.com",
          NOW,
          "log-digit",
          `1\n\n${quote}`
        )
      ).toEqual({ pausedRuns: 0 });
      expect(calls.some((c) => c.name === "update")).toBe(false);
    }

    const { db } = makeDb([
      { data: [emailRun()], error: null },
      { data: [waitFlowRow("f1")], error: null },
      { data: [{ id: "r1" }], error: null }
    ]);
    expect(
      await pauseRunsOnEmailResponse(
        db,
        BIZ,
        "sam@example.com",
        NOW,
        "log-thanks",
        "Thanks, sounds good\n\nOn Mon, Dec 29, 2026, Sam wrote:\nEarlier text"
      )
    ).toEqual({ pausedRuns: 1 });
  });
});

describe("isSubstantiveReplyText and odd definition shapes", () => {
  it("unknown body counts as substantive; reactions and keywords do not", () => {
    expect(isSubstantiveReplyText(undefined)).toBe(true);
    expect(isSubstantiveReplyText(null)).toBe(true);
    expect(isSubstantiveReplyText("Back home next week")).toBe(true);
    expect(isSubstantiveReplyText("")).toBe(false);
    expect(isSubstantiveReplyText("2")).toBe(false);
    expect(isSubstantiveReplyText("unsubscribe")).toBe(false);
  });

  it("odd definitions never pause and never throw", async () => {
    const definitions: unknown[] = [
      null,
      "nope",
      { steps: "nope" },
      { trigger: "sms", steps: [null, "x", { type: 7 }] },
      {
        trigger: { channel: "webhook" },
        triggers: [{ channel: "calendar" }],
        steps: [{ id: "s", type: "wait_for_reply" }]
      },
      {
        trigger: { channel: "webhook" },
        steps: [
          {
            id: "b",
            type: "branch",
            branches: [null, { steps: "nope" }],
            else: [{ id: "s", type: "send_sms" }]
          }
        ]
      }
    ];
    for (const definition of definitions) {
      const { db, calls } = makeDb([
        { data: [runRow()], error: null },
        { data: [{ id: "f1", definition }], error: null }
      ]);
      expect(
        await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW, undefined, "Back home next week")
      ).toEqual({ pausedRuns: 0 });
      expect(calls.some((c) => c.name === "update")).toBe(false);
    }
  });

  it("a non-object options value does not block the wait-sequence pause", async () => {
    const { db } = makeDb([
      { data: [runRow()], error: null },
      {
        data: [
          {
            id: "f1",
            definition: {
              trigger: { channel: 7 },
              triggers: "nope",
              options: "nope",
              steps: [{ id: "s", type: "wait_for_reply" }]
            }
          }
        ],
        error: null
      },
      { data: [{ id: "r1" }], error: null }
    ]);
    expect(
      await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW, undefined, "Back home next week")
    ).toEqual({ pausedRuns: 1 });
  });
});

/**
 * Round 2: the wait-sequence pause holds only lead-facing sends. The reply
 * resumes the run at once and every non-lead-facing authored step keeps
 * running immediately; the worker reparks the run right before a
 * lead-facing send reached before the pause end and resumes there,
 * re-checking the step gates. waitSequenceLeadHoldUntilMs is the pure
 * decision the worker gate reads; these walks pin the three live shapes.
 */
describe("wait-sequence lead hold decision (round 2)", () => {
  const PAUSE_END = NOW + FIVE_DAYS_MS;
  const pausedVars = {
    [WAIT_SEQUENCE_PAUSE_VAR]: String(PAUSE_END),
    [WAIT_SEQUENCE_PAUSE_LEAD_VAR]: LEAD
  };

  type WalkStep = { type: string; whenMet?: boolean; leadFacing?: boolean };

  /** Walk authored steps the way the worker loop does: hold or run. */
  function walk(vars: Record<string, unknown>, steps: WalkStep[], nowMs: number) {
    const ran: string[] = [];
    for (const step of steps) {
      const holdUntil = waitSequenceLeadHoldUntilMs(vars, {
        nowMs,
        stepType: step.type,
        whenMet: step.whenMet ?? true,
        leadFacing: step.leadFacing ?? false
      });
      if (holdUntil !== null) return { ran, heldAt: step.type, holdUntil };
      ran.push(step.type);
    }
    return { ran, heldAt: null as string | null, holdUntil: null as number | null };
  }

  it("a. HQ Demo/Webchat: reply then notify_owner runs immediately, nothing held", () => {
    // wait -> branch -> classify -> notify_owner (the reply alert). Round 1
    // parked the whole run, so the alert landed 5 days late.
    const result = walk(
      pausedVars,
      [
        { type: "branch" },
        { type: "classify" },
        { type: "extract_text" },
        { type: "notify_owner" },
        { type: "notify_lead_owner" },
        { type: "update_contact" },
        { type: "upsert_customer" },
        { type: "goal" },
        { type: "wait_for_reply", leadFacing: true }
      ],
      NOW
    );
    expect(result.heldAt).toBeNull();
    expect(result.ran).toHaveLength(9);
  });

  it("b. KYP: gated no_reply sends skip by their when-gate and hold nothing", () => {
    // After a reply the no_reply sends are gated off; the closing
    // update_contact / goal must not slip 5 days, and no lead send goes out.
    const result = walk(
      pausedVars,
      [
        { type: "classify" },
        { type: "branch" },
        { type: "send_sms", whenMet: false, leadFacing: true },
        { type: "send_email", whenMet: false, leadFacing: true },
        { type: "update_contact" },
        { type: "goal" }
      ],
      NOW
    );
    expect(result.heldAt).toBeNull();
    expect(result.ran).toHaveLength(6);
  });

  it("c. Sam unclear: the canned nudge is held to the pause end, then sends", () => {
    const steps: WalkStep[] = [
      { type: "classify" },
      { type: "branch" },
      { type: "send_sms", leadFacing: true },
      { type: "wait_for_reply", leadFacing: true },
      { type: "send_sms", leadFacing: true }
    ];
    const held = walk(pausedVars, steps, NOW + 60_000);
    expect(held.ran).toEqual(["classify", "branch"]);
    expect(held.heldAt).toBe("send_sms");
    expect(held.holdUntil).toBe(PAUSE_END);
    // At the pause end the same step runs: the nudge sends, 5 days on.
    const resumed = walk(pausedVars, steps, PAUSE_END);
    expect(resumed.heldAt).toBeNull();
    expect(resumed.ran).toHaveLength(5);
  });

  it("d. a second reply during the hold extends the held send", () => {
    const extendedEnd = NOW + 2 * RESPONSE_PAUSE_DAY_MS + FIVE_DAYS_MS;
    const extendedVars = {
      [WAIT_SEQUENCE_PAUSE_VAR]: String(extendedEnd),
      [WAIT_SEQUENCE_PAUSE_LEAD_VAR]: LEAD
    };
    // At the ORIGINAL end the nudge is still held, to the extended end.
    const result = walk(extendedVars, [{ type: "send_sms", leadFacing: true }], PAUSE_END);
    expect(result.heldAt).toBe("send_sms");
    expect(result.holdUntil).toBe(extendedEnd);
    expect(readWaitSequencePauseMs(extendedVars)).toBe(extendedEnd);
  });

  it("holds every lead-facing send type, only when it reaches the lead", () => {
    for (const type of [
      "send_sms",
      "send_whatsapp",
      "send_email",
      "reply_to_comment",
      "share_document",
      "place_ai_call",
      "warm_call",
      "follow_up_cadence"
    ]) {
      expect(
        waitSequenceLeadHoldUntilMs(pausedVars, {
          nowMs: NOW,
          stepType: type,
          whenMet: true,
          leadFacing: true
        })
      ).toBe(PAUSE_END);
      // The same step aimed at a teammate / the owner is internal: it runs.
      expect(
        waitSequenceLeadHoldUntilMs(pausedVars, {
          nowMs: NOW,
          stepType: type,
          whenMet: true,
          leadFacing: false
        })
      ).toBeNull();
    }
  });

  it("no pause, an expired pause, and junk vars hold nothing", () => {
    const ask = (vars: Record<string, unknown>, nowMs = NOW) =>
      waitSequenceLeadHoldUntilMs(vars, {
        nowMs,
        stepType: "send_sms",
        whenMet: true,
        leadFacing: true
      });
    expect(ask({})).toBeNull();
    expect(ask(pausedVars, PAUSE_END + 1)).toBeNull();
    expect(ask({ [WAIT_SEQUENCE_PAUSE_VAR]: "garbage" })).toBeNull();
    expect(readWaitSequencePauseMs({})).toBe(0);
    expect(readWaitSequencePauseMs({ [WAIT_SEQUENCE_PAUSE_VAR]: "garbage" })).toBe(0);
    // An explicit pauseOnResponse stamp alone never triggers the hold:
    // those runs are parked by earliest_claim_at exactly as before.
    expect(ask({ [RESPONSE_PAUSE_VAR]: String(PAUSE_END) })).toBeNull();
  });
});

describe("lost stamp retry and hold-flow eligibility (round 3)", () => {
  const waitDefinition = {
    version: 1,
    trigger: { channel: "webhook", conditions: [] },
    steps: [
      { id: "s1", type: "send_sms" },
      { id: "s2", type: "wait_for_reply", phoneVar: "lead_phone" },
      { id: "s3", type: "send_sms" }
    ]
  };
  const waitFlow = { id: "f1", definition: waitDefinition };

  it("a stamp that loses the claim race is retried once after re-reading the run", async () => {
    // The wait reply requeued the run, the candidate read saw revision 5,
    // then another write bumped it to 6 before the stamp landed. The
    // re-read sees the fresh queued row and the retry stamps it, so the
    // canned nudge cannot slip out unstamped.
    const { db, calls } = makeDb([
      { data: [runRow({ revision: 5 })], error: null },
      { data: [waitFlow], error: null },
      { data: [], error: null },
      { data: runRow({ revision: 6 }), error: null },
      { data: [{ id: "r1" }], error: null }
    ]);
    expect(
      await pauseRunsOnResponse(db, BIZ, LEAD, ["r1"], NOW, "job-1", "Back home next week")
    ).toEqual({ pausedRuns: 1 });
    const updates = calls.filter((c) => c.name === "update");
    expect(updates).toHaveLength(2);
    const revisionGuards = calls.filter((c) => c.name === "eq" && c.args[0] === "revision");
    expect(revisionGuards.map((c) => c.args[1])).toEqual([5, 6]);
    const vars = (updates[1].args[0] as Record<string, unknown>).context as Record<
      string,
      unknown
    >;
    expect((vars.vars as Record<string, unknown>)[WAIT_SEQUENCE_PAUSE_VAR]).toBe(
      String(NOW + FIVE_DAYS_MS)
    );
  });

  it("a run the worker already claimed is not stamped on retry (the worker backstop holds it)", async () => {
    const { db, calls } = makeDb([
      { data: [runRow({ revision: 5 })], error: null },
      { data: [waitFlow], error: null },
      { data: [], error: null },
      { data: runRow({ revision: 6, status: "running" }), error: null }
    ]);
    expect(
      await pauseRunsOnResponse(db, BIZ, LEAD, ["r1"], NOW, "job-1", "Back home next week")
    ).toEqual({ pausedRuns: 0 });
    expect(calls.filter((c) => c.name === "update")).toHaveLength(1);
  });

  it("a retry that also misses, a vanished run, and a re-read error all count nothing", async () => {
    const twice = makeDb([
      { data: [runRow({ revision: 5 })], error: null },
      { data: [waitFlow], error: null },
      { data: [], error: null },
      { data: runRow({ revision: 6 }), error: null },
      { data: [], error: null }
    ]);
    expect(
      await pauseRunsOnResponse(twice.db, BIZ, LEAD, [], NOW, undefined, "Back home next week")
    ).toEqual({ pausedRuns: 0 });
    expect(twice.calls.filter((c) => c.name === "update")).toHaveLength(2);

    const vanished = makeDb([
      { data: [runRow()], error: null },
      { data: [waitFlow], error: null },
      { data: [], error: null },
      { data: null, error: null }
    ]);
    expect(
      await pauseRunsOnResponse(vanished.db, BIZ, LEAD, [], NOW, undefined, "Back home")
    ).toEqual({ pausedRuns: 0 });

    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const readDown = makeDb([
      { data: [runRow()], error: null },
      { data: [waitFlow], error: null },
      { data: [], error: null },
      { data: null, error: { message: "read down" } }
    ]);
    expect(
      await pauseRunsOnResponse(readDown.db, BIZ, LEAD, [], NOW, undefined, "Back home")
    ).toEqual({ pausedRuns: 0 });
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("the email path retries a lost stamp the same way", async () => {
    const emailRun = (revision: number) =>
      runRow({
        revision,
        context: { vars: { lead_email: "sam@example.com" }, trigger: { from: "clinic-sheet" } }
      });
    const { db, calls } = makeDb([
      { data: [emailRun(5)], error: null },
      { data: [waitFlow], error: null },
      { data: [], error: null },
      { data: emailRun(7), error: null },
      { data: [{ id: "r1" }], error: null }
    ]);
    expect(
      await pauseRunsOnEmailResponse(db, BIZ, "sam@example.com", NOW, "log-1", "Back home")
    ).toEqual({ pausedRuns: 1 });
    expect(calls.filter((c) => c.name === "update")).toHaveLength(2);
  });

  it("an explicit pause never stamps a run that parked on this sender during the race", async () => {
    const explicit = {
      id: "f1",
      definition: { ...waitDefinition, options: { pauseOnResponse: { days: 3 } } }
    };
    const { db, calls } = makeDb([
      { data: [runRow({ revision: 5 })], error: null },
      { data: [explicit], error: null },
      { data: [], error: null },
      {
        data: runRow({
          revision: 6,
          status: "awaiting_reply",
          context: { vars: {}, trigger: { from: LEAD }, waiting_reply: { from: LEAD } }
        }),
        error: null
      }
    ]);
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 0 });
    expect(calls.filter((c) => c.name === "update")).toHaveLength(1);
  });

  it("only default wait-sequence flows are hold flows for the worker backstop", () => {
    expect(isWaitSequenceHoldFlow(waitDefinition)).toBe(true);
    expect(
      isWaitSequenceHoldFlow({ ...waitDefinition, options: { pauseOnResponse: { days: 3 } } })
    ).toBe(false);
    expect(
      isWaitSequenceHoldFlow({ ...waitDefinition, options: { stopOnResponse: true } })
    ).toBe(false);
    expect(isWaitSequenceHoldFlow(null)).toBe(false);
    expect(
      isWaitSequenceHoldFlow({
        ...waitDefinition,
        steps: [...waitDefinition.steps, { id: "x", type: "route_to_team" }]
      })
    ).toBe(false);
  });
});
