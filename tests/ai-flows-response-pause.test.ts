import { describe, expect, it, vi } from "vitest";
import {
  PAUSE_ON_RESPONSE_PAUSED_BY,
  pauseRunsOnEmailResponse,
  pauseRunsOnResponse
} from "../supabase/functions/_shared/ai_flows/response_stop";
import { stopRunsOnResponse } from "../supabase/functions/_shared/ai_flows/response_stop";
import {
  RESPONSE_PAUSE_TRIGGER_VAR,
  RESPONSE_PAUSE_VAR,
  RESPONSE_PAUSE_DAY_MS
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
    for (const m of ["select", "update", "eq", "is", "or", "in", "limit", "filter"]) {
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
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, ["r-consumed"], NOW)).toEqual({
      pausedRuns: 0
    });
    expect(calls.filter((c) => c.table === "ai_flows")).toHaveLength(0);
  });

  it("a run awaiting THIS sender's reply is exempt even when its resume lost the race", async () => {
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
    expect(await pauseRunsOnResponse(db, BIZ, LEAD, [], NOW)).toEqual({ pausedRuns: 0 });
    expect(calls.filter((c) => c.table === "ai_flows")).toHaveLength(0);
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
