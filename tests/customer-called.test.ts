import { describe, expect, it, vi } from "vitest";
import {
  CUSTOMER_CALLED_AT_VAR,
  CUSTOMER_CALLED_DEFER_MINUTES,
  CUSTOMER_CALLED_FROM_VAR,
  CUSTOMER_CALLED_SENTINEL,
  CUSTOMER_CALLED_TAG,
  customerCalledBranchVars,
  flowHandlesCustomerCalled,
  flowIsLeadPursuit,
  isCustomerCalledRun,
  pauseLeadAutomationOnCall
} from "../supabase/functions/_shared/ai_flows/customer_called";
import { RESUME_STEP_ID_VAR } from "../supabase/functions/_shared/ai_flows/branching";
import type { AiFlowDefinition, FlowStep } from "../supabase/functions/_shared/ai_flows/types";

/**
 * "Customer Called" pause: a lead who phones in must stop receiving automated
 * texts, parked waits resolve with the customer_called sentinel, queued
 * follow-ups defer, and the contact is tagged. All best-effort.
 */

const BIZ = "00000000-0000-0000-0000-000000000001";
const CALLER = "+16474494244";
const NOW = Date.parse("2026-07-10T12:00:00Z");

type Scripted = { data?: unknown; error?: unknown };

/**
 * Chainable builder: pops one scripted result per terminal await, records
 * every call for wire-shape assertions.
 */
function makeDb(results: Scripted[]) {
  const calls: Array<{ table: string; name: string; args: unknown[] }> = [];
  let idx = 0;
  const next = () => results[idx++] ?? { data: null, error: null };
  const from = (table: string) => {
    const builder: Record<string, unknown> = {};
    for (const m of ["select", "update", "eq", "or", "in", "limit"]) {
      builder[m] = (...args: unknown[]) => {
        calls.push({ table, name: m, args });
        return builder;
      };
    }
    builder["maybeSingle"] = async () => {
      calls.push({ table, name: "maybeSingle", args: [] });
      return next();
    };
    builder["then"] = (resolve: (v: unknown) => unknown) => Promise.resolve(next()).then(resolve);
    return builder;
  };
  return { db: { from }, calls };
}

describe("pauseLeadAutomationOnCall", () => {
  it("no caller → noop without touching the db", async () => {
    const { db, calls } = makeDb([]);
    const res = await pauseLeadAutomationOnCall(db, BIZ, "");
    expect(res).toEqual({ resumedWaits: 0, deferredRuns: 0, tagged: false });
    expect(calls).toHaveLength(0);
  });

  it("never throws: a client blow-up returns the noop result", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = {
      from: () => {
        throw new Error("boom");
      }
    };
    const res = await pauseLeadAutomationOnCall(db, BIZ, CALLER);
    expect(res).toEqual({ resumedWaits: 0, deferredRuns: 0, tagged: false });
    err.mockRestore();
  });

  it("resumes parked waits with the sentinel (default + custom saveAs, marker stamped)", async () => {
    const { db, calls } = makeDb([
      { data: [], error: null }, // queued defer runs FIRST (see pauseLeadAutomationOnCall): none
      {
        data: [
          { id: "r1", context: { vars: { lead_phone: CALLER }, waiting_reply: { from: CALLER } }, revision: 3 },
          {
            id: "r2",
            context: { waiting_reply: { from: CALLER, save_as: "answer", marker: "__waited_w1" } },
            revision: 1
          }
        ],
        error: null
      },
      { data: [{ id: "r1" }], error: null }, // r1 resume landed
      { data: [], error: null }, // r2 lost the revision race
      // resumed > 0 → contact tag path
      { data: { id: "c1", tags: [] }, error: null },
      { data: null, error: null } // tag update
    ]);
    const res = await pauseLeadAutomationOnCall(db, BIZ, CALLER, NOW);
    expect(res).toEqual({ resumedWaits: 1, deferredRuns: 0, tagged: true });

    // r1: default saveAs (reply_text), existing vars preserved, and the
    // run-level stamp alongside the sentinel (the worker gate reads it).
    const firstUpdate = calls.filter((c) => c.name === "update")[0]
      .args[0] as Record<string, unknown>;
    const ctx1 = firstUpdate.context as {
      vars: Record<string, unknown>;
      waiting_reply: Record<string, unknown>;
    };
    expect(firstUpdate.status).toBe("queued");
    expect(ctx1.vars.reply_text).toBe(CUSTOMER_CALLED_SENTINEL);
    expect(ctx1.vars[CUSTOMER_CALLED_AT_VAR]).toBe(new Date(NOW).toISOString());
    expect(ctx1.vars[CUSTOMER_CALLED_FROM_VAR]).toBe(CALLER);
    expect(ctx1.vars.lead_phone).toBe(CALLER);
    expect(ctx1.waiting_reply.result).toBe(CUSTOMER_CALLED_SENTINEL);

    // r2: custom saveAs + per-step marker stamped alongside, plus the
    // run-level stamp.
    const secondUpdate = calls.filter((c) => c.name === "update")[1]
      .args[0] as Record<string, unknown>;
    const ctx2 = secondUpdate.context as { vars: Record<string, unknown> };
    expect(ctx2.vars.answer).toBe(CUSTOMER_CALLED_SENTINEL);
    expect(ctx2.vars.__waited_w1).toBe("1");
    expect(ctx2.vars[CUSTOMER_CALLED_AT_VAR]).toBe(new Date(NOW).toISOString());
    expect(ctx2.vars[CUSTOMER_CALLED_FROM_VAR]).toBe(CALLER);
  });

  it("defers only the caller's queued runs that would wake sooner, then tags the contact", async () => {
    const resumeIso = new Date(NOW + CUSTOMER_CALLED_DEFER_MINUTES * 60_000).toISOString();
    const { db, calls } = makeDb([
      {
        // Queued lookup runs FIRST: q1 (never deferred) and q2 (wakes sooner)
        // get pushed; q3 already sleeps PAST the window and must keep its
        // later time.
        data: [
          { id: "q1", context: { vars: { lead_phone: CALLER } }, earliest_claim_at: null },
          { id: "q2", context: { vars: {} }, earliest_claim_at: new Date(NOW + 10 * 60_000).toISOString() },
          { id: "q3", context: null, earliest_claim_at: new Date(NOW + 10 * 60 * 60_000).toISOString() }
        ],
        error: null
      },
      { data: [{ id: "q1" }], error: null }, // q1 defer update landed
      { data: [{ id: "q2" }], error: null }, // q2 defer update landed
      { data: [], error: null }, // no parked waits
      { data: { id: "c1", tags: ["New Lead"] }, error: null },
      { data: null, error: null } // tag update
    ]);
    const res = await pauseLeadAutomationOnCall(db, BIZ, CALLER, NOW);
    expect(res).toEqual({ resumedWaits: 0, deferredRuns: 2, tagged: true });

    // Lead matching (sender OR extracted phone) is the ONLY .or(), the
    // wake-sooner guard is applied client-side (Bugbot 17abe4a0: two chained
    // .or() trees on one PostgREST update clobber each other).
    const ors = calls.filter((c) => c.name === "or" && c.table === "ai_flow_runs");
    expect(ors).toHaveLength(1);
    expect(String(ors[0].args[0])).toContain("context->trigger->>from");
    expect(String(ors[0].args[0])).toContain("lead_phone");
    // Per-run updates (not one bulk `.in("id", ...)`): each run's context
    // carries its own vars, so the stamp cannot ride a bulk update.
    expect(calls.some((c) => c.name === "in")).toBe(false);
    const deferUpdates = calls.filter((c) => c.name === "update" && c.table === "ai_flow_runs");
    expect(deferUpdates).toHaveLength(2);
    for (const update of deferUpdates) {
      const args = update.args[0] as Record<string, unknown>;
      expect(args.earliest_claim_at).toBe(resumeIso);
      const ctx = args.context as { vars: Record<string, unknown> };
      expect(ctx.vars[CUSTOMER_CALLED_AT_VAR]).toBe(new Date(NOW).toISOString());
      expect(ctx.vars[CUSTOMER_CALLED_FROM_VAR]).toBe(CALLER);
    }
    // q1 keeps its existing vars under the stamp; q2 starts from empty.
    const q1Ctx = (deferUpdates[0].args[0] as Record<string, unknown>).context as {
      vars: Record<string, unknown>;
    };
    expect(q1Ctx.vars.lead_phone).toBe(CALLER);
    // q3 was never touched: no third update.
    expect(calls.filter((c) => c.name === "eq" && c.args[0] === "id" && c.args[1] === "q3")).toHaveLength(0);

    const tagUpdate = calls.filter((c) => c.table === "contacts" && c.name === "update")[0];
    expect((tagUpdate.args[0] as Record<string, unknown>).tags).toEqual([
      "New Lead",
      CUSTOMER_CALLED_TAG
    ]);
  });

  it("defers before it resumes, so a just-woken wait is never re-deferred (CI: itest (i)/(ii) parked queued)", async () => {
    // The resume flips a parked wait back to "queued", and the defer scan
    // matches queued runs by lead phone. If the resume ran first, the defer
    // would push the run it just woke out by CUSTOMER_CALLED_DEFER_MINUTES
    // and the worker could not claim it until then, so the diversion and
    // the owner alert would arrive two hours late. The defer must run
    // first; the resumed run keeps a null earliest_claim_at and is
    // claimable on the next tick.
    const resumeIso = new Date(NOW + CUSTOMER_CALLED_DEFER_MINUTES * 60_000).toISOString();
    const { db, calls } = makeDb([
      {
        data: [{ id: "q1", context: { vars: { lead_phone: CALLER } }, earliest_claim_at: null }],
        error: null
      },
      { data: [{ id: "q1" }], error: null }, // q1 defer update landed
      {
        data: [
          { id: "r1", context: { vars: { lead_phone: CALLER }, waiting_reply: { from: CALLER } }, revision: 3 }
        ],
        error: null
      },
      { data: [{ id: "r1" }], error: null }, // r1 resume landed
      { data: { id: "c1", tags: [] }, error: null },
      { data: null, error: null } // tag update
    ]);
    const res = await pauseLeadAutomationOnCall(db, BIZ, CALLER, NOW);
    expect(res).toEqual({ resumedWaits: 1, deferredRuns: 1, tagged: true });

    // The defer's queued scan precedes the resume's awaiting_reply scan.
    const queuedScan = calls.findIndex(
      (c) => c.name === "eq" && c.args[0] === "status" && c.args[1] === "queued"
    );
    const waitScan = calls.findIndex(
      (c) => c.name === "eq" && c.args[0] === "status" && c.args[1] === "awaiting_reply"
    );
    expect(queuedScan).toBeGreaterThanOrEqual(0);
    expect(waitScan).toBeGreaterThanOrEqual(0);
    expect(queuedScan).toBeLessThan(waitScan);

    // The defer update pushes q1 out; the resume update carries no
    // earliest_claim_at, so r1 is claimable immediately.
    const runUpdates = calls.filter((c) => c.name === "update" && c.table === "ai_flow_runs");
    expect(runUpdates).toHaveLength(2);
    const deferUpdate = runUpdates.find(
      (c) => (c.args[0] as Record<string, unknown>).earliest_claim_at === resumeIso
    );
    expect(deferUpdate).toBeDefined();
    const resumeUpdate = runUpdates.find(
      (c) => (c.args[0] as Record<string, unknown>).status === "queued"
    );
    expect(resumeUpdate).toBeDefined();
    expect("earliest_claim_at" in (resumeUpdate!.args[0] as Record<string, unknown>)).toBe(false);
  });

  it("revision race: a lost defer re-reads once and re-applies against the fresh context (D2)", async () => {
    // The defer writes the WHOLE context, so without the revision guard a
    // worker that claimed, stepped and re-queued the run in between would
    // have its newer context overwritten, including RESUME_STEP_ID_VAR,
    // and a lead text could repeat. The first update loses the race (0
    // rows), the re-read returns the worker's newer context, and the
    // second update carries THAT context forward at the fresh revision.
    const { db, calls } = makeDb([
      {
        data: [
          {
            id: "q1",
            flow_id: "f1",
            context: {
              vars: { lead_phone: CALLER, [RESUME_STEP_ID_VAR]: "s_nudge", step_marker: "old" }
            },
            earliest_claim_at: null,
            revision: 5
          }
        ],
        error: null
      },
      {
        data: [
          {
            id: "f1",
            definition: {
              version: 1,
              trigger: { channel: "sms", conditions: [] },
              steps: [
                { id: "w", type: "wait_for_reply", phoneVar: "lead_phone", saveAs: "reply_1" }
              ]
            }
          }
        ],
        error: null
      },
      { data: [], error: null }, // first defer update loses the revision race
      {
        data: {
          id: "q1",
          context: {
            vars: {
              lead_phone: CALLER,
              [RESUME_STEP_ID_VAR]: "s_nudge",
              step_marker: "new",
              fresh_var: "kept"
            }
          },
          earliest_claim_at: null,
          revision: 6,
          status: "queued"
        },
        error: null
      },
      { data: [{ id: "q1" }], error: null }, // re-applied update lands
      { data: [], error: null }, // no parked waits
      { data: { id: "c1", tags: [] }, error: null },
      { data: null, error: null } // tag update
    ]);
    const res = await pauseLeadAutomationOnCall(db, BIZ, CALLER, NOW);
    expect(res).toEqual({ resumedWaits: 0, deferredRuns: 1, tagged: true });

    // Both attempts are revision-guarded, the second at the fresh revision.
    const revisionEqs = calls.filter(
      (c) => c.name === "eq" && c.args[0] === "revision" && c.table === "ai_flow_runs"
    );
    expect(revisionEqs.map((c) => c.args[1])).toEqual([5, 6]);
    // The re-read happened (one maybeSingle on the run row).
    expect(calls.filter((c) => c.name === "maybeSingle" && c.table === "ai_flow_runs")).toHaveLength(1);

    const runUpdates = calls.filter((c) => c.name === "update" && c.table === "ai_flow_runs");
    expect(runUpdates).toHaveLength(2);
    // The second update carries the FRESH context, not the stale one: the
    // worker's newer marker and vars survive, and the stamp lands on top.
    const secondCtx = (runUpdates[1].args[0] as Record<string, unknown>).context as {
      vars: Record<string, unknown>;
    };
    expect(secondCtx.vars.step_marker).toBe("new");
    expect(secondCtx.vars.fresh_var).toBe("kept");
    expect(secondCtx.vars[RESUME_STEP_ID_VAR]).toBe("s_nudge");
    expect(secondCtx.vars[CUSTOMER_CALLED_AT_VAR]).toBe(new Date(NOW).toISOString());
    expect(secondCtx.vars[CUSTOMER_CALLED_FROM_VAR]).toBe(CALLER);
  });

  it("revision race: gives up when the re-read shows the run moved on (D2)", async () => {
    const pursuitFlow = (id: string) => ({
      id,
      definition: {
        version: 1,
        trigger: { channel: "sms", conditions: [] },
        steps: [{ id: "w", type: "wait_for_reply", phoneVar: "lead_phone", saveAs: "reply_1" }]
      }
    });
    // The run left queued between the scan and the update: no second
    // update, no defer counted, no tag (nothing was paused).
    const movedOn = makeDb([
      {
        data: [{ id: "q1", flow_id: "f1", context: { vars: {} }, earliest_claim_at: null, revision: 5 }],
        error: null
      },
      { data: [pursuitFlow("f1")], error: null },
      { data: [], error: null }, // first defer update loses the race
      {
        data: { id: "q1", context: { vars: {} }, earliest_claim_at: null, revision: 6, status: "done" },
        error: null
      },
      { data: [], error: null } // no parked waits
    ]);
    const res = await pauseLeadAutomationOnCall(movedOn.db, BIZ, CALLER, NOW);
    expect(res).toEqual({ resumedWaits: 0, deferredRuns: 0, tagged: false });
    expect(
      movedOn.calls.filter((c) => c.name === "update" && c.table === "ai_flow_runs")
    ).toHaveLength(1);

    // The run already sleeps past the window on re-read: same give-up.
    const pastWindow = makeDb([
      {
        data: [{ id: "q1", flow_id: "f1", context: { vars: {} }, earliest_claim_at: null, revision: 5 }],
        error: null
      },
      { data: [pursuitFlow("f1")], error: null },
      { data: [], error: null }, // first defer update loses the race
      {
        data: {
          id: "q1",
          context: { vars: {} },
          earliest_claim_at: new Date(NOW + 10 * 60 * 60_000).toISOString(),
          revision: 6,
          status: "queued"
        },
        error: null
      },
      { data: [], error: null } // no parked waits
    ]);
    expect(await pauseLeadAutomationOnCall(pastWindow.db, BIZ, CALLER, NOW)).toEqual({
      resumedWaits: 0,
      deferredRuns: 0,
      tagged: false
    });
    expect(
      pastWindow.calls.filter((c) => c.name === "update" && c.table === "ai_flow_runs")
    ).toHaveLength(1);
  });

  it("lead-pursuit scope: a non-lead-pursuit queued run is left alone, a lead-pursuit one is stamped (D1)", async () => {
    const sendOnlyFlow = {
      id: "f1",
      definition: {
        version: 1,
        trigger: { channel: "sms", conditions: [] },
        steps: [{ id: "nudge", type: "send_sms", to: "{{vars.lead_phone}}", body: "Hi" }]
      }
    };
    // The flow never chases the lead (no wait, no call): no defer, no
    // stamp, no tag. The run keeps its resume time and its vars.
    const { db, calls } = makeDb([
      {
        data: [{ id: "q1", flow_id: "f1", context: { vars: { lead_phone: CALLER } }, earliest_claim_at: null, revision: 2 }],
        error: null
      },
      { data: [sendOnlyFlow], error: null },
      { data: [], error: null } // no parked waits
    ]);
    const res = await pauseLeadAutomationOnCall(db, BIZ, CALLER, NOW);
    expect(res).toEqual({ resumedWaits: 0, deferredRuns: 0, tagged: false });
    expect(calls.some((c) => c.name === "update" && c.table === "ai_flow_runs")).toBe(false);
    expect(calls.some((c) => c.table === "contacts")).toBe(false);
  });

  it("lead-pursuit scope: lookup failure and missing flow row fail open toward pausing (D1)", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const queuedRow = {
      id: "q1",
      flow_id: "f1",
      context: { vars: { lead_phone: CALLER } },
      earliest_claim_at: null,
      revision: 2
    };
    // The ai_flows read itself errors: the run is paused anyway, the old
    // behavior, because a missed stamp is a lead texted mid-call.
    const lookupErr = makeDb([
      { data: [queuedRow], error: null },
      { data: null, error: { message: "flows down" } },
      { data: [{ id: "q1" }], error: null },
      { data: [], error: null },
      { data: { id: "c1", tags: [] }, error: null },
      { data: null, error: null }
    ]);
    expect(await pauseLeadAutomationOnCall(lookupErr.db, BIZ, CALLER, NOW)).toEqual({
      resumedWaits: 0,
      deferredRuns: 1,
      tagged: true
    });

    // The flow row is gone (deleted after the run queued): same fail-open.
    const missingRow = makeDb([
      { data: [queuedRow], error: null },
      { data: [], error: null },
      { data: [{ id: "q1" }], error: null },
      { data: [], error: null },
      { data: { id: "c1", tags: [] }, error: null },
      { data: null, error: null }
    ]);
    expect(await pauseLeadAutomationOnCall(missingRow.db, BIZ, CALLER, NOW)).toEqual({
      resumedWaits: 0,
      deferredRuns: 1,
      tagged: true
    });

    // A row with no flow_id cannot be scoped either: fail open.
    const noFlowId = makeDb([
      { data: [{ id: "q1", context: { vars: { lead_phone: CALLER } }, earliest_claim_at: null, revision: 2 }], error: null },
      { data: [{ id: "q1" }], error: null },
      { data: [], error: null },
      { data: { id: "c1", tags: [] }, error: null },
      { data: null, error: null }
    ]);
    expect(await pauseLeadAutomationOnCall(noFlowId.db, BIZ, CALLER, NOW)).toEqual({
      resumedWaits: 0,
      deferredRuns: 1,
      tagged: true
    });
    err.mockRestore();
  });

  it("lead-pursuit scope: null flow data and a malformed definition fail open toward pausing (D1)", async () => {
    const queuedRow = {
      id: "q1",
      flow_id: "f1",
      context: { vars: { lead_phone: CALLER } },
      earliest_claim_at: null,
      revision: 2
    };
    // The ai_flows read returns null data with no error: the loop runs
    // over an empty list and the run is paused anyway.
    const nullData = makeDb([
      { data: [queuedRow], error: null },
      { data: null, error: null },
      { data: [{ id: "q1" }], error: null },
      { data: [], error: null },
      { data: { id: "c1", tags: [] }, error: null },
      { data: null, error: null }
    ]);
    expect(await pauseLeadAutomationOnCall(nullData.db, BIZ, CALLER, NOW)).toEqual({
      resumedWaits: 0,
      deferredRuns: 1,
      tagged: true
    });

    // The flow row exists but its definition has no steps array: it
    // cannot be scoped, so the run is paused rather than skipped.
    const malformed = makeDb([
      { data: [queuedRow], error: null },
      { data: [{ id: "f1", definition: { version: 1 } }], error: null },
      { data: [{ id: "q1" }], error: null },
      { data: [], error: null },
      { data: { id: "c1", tags: [] }, error: null },
      { data: null, error: null }
    ]);
    expect(await pauseLeadAutomationOnCall(malformed.db, BIZ, CALLER, NOW)).toEqual({
      resumedWaits: 0,
      deferredRuns: 1,
      tagged: true
    });
  });

  it("revision race: a re-read error gives up without a second update (D2)", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db, calls } = makeDb([
      {
        data: [
          {
            id: "q1",
            flow_id: "f1",
            context: { vars: { lead_phone: CALLER } },
            earliest_claim_at: null,
            revision: 5
          }
        ],
        error: null
      },
      {
        data: [
          {
            id: "f1",
            definition: {
              version: 1,
              trigger: { channel: "sms", conditions: [] },
              steps: [{ id: "w", type: "wait_for_reply", phoneVar: "lead_phone", saveAs: "reply_1" }]
            }
          }
        ],
        error: null
      },
      { data: [], error: null }, // first defer update loses the revision race
      { data: null, error: { message: "re-read down" } }, // re-read fails
      { data: [], error: null } // no parked waits
    ]);
    const res = await pauseLeadAutomationOnCall(db, BIZ, CALLER, NOW);
    expect(res).toEqual({ resumedWaits: 0, deferredRuns: 0, tagged: false });
    expect(calls.filter((c) => c.name === "update" && c.table === "ai_flow_runs")).toHaveLength(1);
    err.mockRestore();
  });

  it("revision race: a null fresh context re-applies with empty vars (D2)", async () => {
    // The worker's newer context can be null (the run was re-queued
    // without one): the stamp still lands, on empty vars, and the
    // second update does not resurrect the stale context.
    const { db, calls } = makeDb([
      {
        data: [
          {
            id: "q1",
            flow_id: "f1",
            context: { vars: { lead_phone: CALLER, stale_var: "old" } },
            earliest_claim_at: null,
            revision: 5
          }
        ],
        error: null
      },
      {
        data: [
          {
            id: "f1",
            definition: {
              version: 1,
              trigger: { channel: "sms", conditions: [] },
              steps: [{ id: "w", type: "wait_for_reply", phoneVar: "lead_phone", saveAs: "reply_1" }]
            }
          }
        ],
        error: null
      },
      { data: [], error: null }, // first defer update loses the revision race
      {
        data: { id: "q1", context: null, earliest_claim_at: null, revision: 6, status: "queued" },
        error: null
      },
      { data: [{ id: "q1" }], error: null }, // re-applied update lands
      { data: [], error: null }, // no parked waits
      { data: { id: "c1", tags: [] }, error: null },
      { data: null, error: null } // tag update
    ]);
    const res = await pauseLeadAutomationOnCall(db, BIZ, CALLER, NOW);
    expect(res).toEqual({ resumedWaits: 0, deferredRuns: 1, tagged: true });
    const runUpdates = calls.filter((c) => c.name === "update" && c.table === "ai_flow_runs");
    expect(runUpdates).toHaveLength(2);
    const secondCtx = (runUpdates[1].args[0] as Record<string, unknown>).context as {
      vars: Record<string, unknown>;
    };
    expect(secondCtx.vars).toEqual({
      [CUSTOMER_CALLED_AT_VAR]: new Date(NOW).toISOString(),
      [CUSTOMER_CALLED_FROM_VAR]: CALLER
    });
  });

  it("skips the defer update entirely when every queued run already sleeps past the window", async () => {
    const { db, calls } = makeDb([
      {
        data: [{ id: "q1", context: { vars: {} }, earliest_claim_at: new Date(NOW + 24 * 60 * 60_000).toISOString() }],
        error: null
      },
      { data: [], error: null } // no parked waits
    ]);
    const res = await pauseLeadAutomationOnCall(db, BIZ, CALLER, NOW);
    expect(res).toEqual({ resumedWaits: 0, deferredRuns: 0, tagged: false });
    expect(calls.some((c) => c.name === "update" && c.table === "ai_flow_runs")).toBe(false);
  });

  it("treats null data pages as empty (lookup, resume, defer)", async () => {
    const nullLookup = makeDb([
      { data: null, error: null }, // defer returns null
      { data: null, error: null } // waits lookup returns null
    ]);
    expect(await pauseLeadAutomationOnCall(nullLookup.db, BIZ, CALLER, NOW)).toEqual({
      resumedWaits: 0,
      deferredRuns: 0,
      tagged: false
    });

    const nullResume = makeDb([
      { data: null, error: null }, // defer returns null
      { data: [{ id: "r1", context: null, revision: 1 }], error: null },
      { data: null, error: null } // resume update returns null data
    ]);
    expect(await pauseLeadAutomationOnCall(nullResume.db, BIZ, CALLER, NOW)).toEqual({
      resumedWaits: 0,
      deferredRuns: 0,
      tagged: false
    });

    const nullDeferUpdate = makeDb([
      { data: [{ id: "q1", earliest_claim_at: null }], error: null },
      { data: null, error: null }, // defer update returns null data
      { data: [], error: null } // waits lookup: none
    ]);
    expect(await pauseLeadAutomationOnCall(nullDeferUpdate.db, BIZ, CALLER, NOW)).toEqual({
      resumedWaits: 0,
      deferredRuns: 0,
      tagged: false
    });
  });

  it("skips tagging entirely when the call touched no active automation", async () => {
    const { db, calls } = makeDb([
      { data: [], error: null }, // defer: none
      { data: [], error: null } // waits: none
    ]);
    const res = await pauseLeadAutomationOnCall(db, BIZ, CALLER, NOW);
    expect(res).toEqual({ resumedWaits: 0, deferredRuns: 0, tagged: false });
    expect(calls.some((c) => c.table === "contacts")).toBe(false);
  });

  it("tag path: missing contact, already tagged (case-insensitive), and full tag list all no-op", async () => {
    // Common prefix: one never-deferred queued run that updates (defer runs
    // first), no parked waits.
    const queuedPrefix: Scripted[] = [
      { data: [{ id: "q1", earliest_claim_at: null }], error: null },
      { data: [{ id: "q1" }], error: null },
      { data: [], error: null }
    ];
    const missing = makeDb([...queuedPrefix, { data: null, error: null }]); // no contact row
    expect((await pauseLeadAutomationOnCall(missing.db, BIZ, CALLER, NOW)).tagged).toBe(false);

    const already = makeDb([
      ...queuedPrefix,
      { data: { id: "c1", tags: ["customer called"] }, error: null }
    ]);
    expect((await pauseLeadAutomationOnCall(already.db, BIZ, CALLER, NOW)).tagged).toBe(false);

    const full = makeDb([
      ...queuedPrefix,
      { data: { id: "c1", tags: Array.from({ length: 25 }, (_, i) => `t${i}`) }, error: null }
    ]);
    expect((await pauseLeadAutomationOnCall(full.db, BIZ, CALLER, NOW)).tagged).toBe(false);

    // Null tags column treated as empty list.
    const nullTags = makeDb([
      ...queuedPrefix,
      { data: { id: "c1", tags: null }, error: null },
      { data: null, error: null }
    ]);
    expect((await pauseLeadAutomationOnCall(nullTags.db, BIZ, CALLER, NOW)).tagged).toBe(true);
  });

  it("swallows per-query errors (lookup, resume, defer select/update, contact, tag write)", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const lookupErr = makeDb([
      { data: null, error: { message: "defer lookup down" } },
      { data: null, error: { message: "waits down" } }
    ]);
    expect(await pauseLeadAutomationOnCall(lookupErr.db, BIZ, CALLER, NOW)).toEqual({
      resumedWaits: 0,
      deferredRuns: 0,
      tagged: false
    });

    const resumeErr = makeDb([
      { data: [{ id: "q1", earliest_claim_at: null }], error: null },
      { data: [{ id: "q1" }], error: null }, // defer update ok
      { data: [{ id: "r1", context: null, revision: 1 }], error: null },
      { data: null, error: { message: "resume down" } }, // r1 update fails
      { data: null, error: { message: "contact down" } } // contact lookup fails
    ]);
    expect(await pauseLeadAutomationOnCall(resumeErr.db, BIZ, CALLER, NOW)).toEqual({
      resumedWaits: 0,
      deferredRuns: 1,
      tagged: false
    });

    const deferUpdateErr = makeDb([
      { data: [{ id: "q1", earliest_claim_at: null }], error: null },
      { data: null, error: { message: "defer update down" } },
      { data: [], error: null } // waits lookup: none
    ]);
    expect(await pauseLeadAutomationOnCall(deferUpdateErr.db, BIZ, CALLER, NOW)).toEqual({
      resumedWaits: 0,
      deferredRuns: 0,
      tagged: false
    });

    const tagErr = makeDb([
      { data: [{ id: "q1", earliest_claim_at: null }], error: null },
      { data: [{ id: "q1" }], error: null },
      { data: [], error: null }, // waits lookup: none
      { data: { id: "c1", tags: [] }, error: null },
      { data: null, error: { message: "tag write down" } }
    ]);
    expect((await pauseLeadAutomationOnCall(tagErr.db, BIZ, CALLER, NOW)).tagged).toBe(false);
    err.mockRestore();
  });
});

/**
 * The branch-diversion trigger: when a branch falls through to "else", the
 * worker asks whether a var THIS branch reads holds the customer_called
 * sentinel. Gail Schuler (Nov 17 2026) called in mid-run; her wait resolved
 * with the sentinel, the classify pre-resolved the intent to it, and the
 * r1 gate (declined-only arm) fell to else and sent the "still open" nudge.
 * The sentinel must divert that gate, and only that gate.
 */
describe("customerCalledBranchVars", () => {
  type BranchStep = Extract<FlowStep, { type: "branch" }>;
  const gate = (arms: Array<{ var?: string } | null>): BranchStep =>
    ({
      id: "s_text_mountain_r1_gate",
      type: "branch",
      branches: arms.map((a, i) => ({
        id: `arm_${i}`,
        ...(a?.var ? { condition: { var: a.var, equals: "declined" } } : {})
      }))
    }) as BranchStep;

  it("returns the condition var holding the sentinel (the Gail shape)", () => {
    expect(
      customerCalledBranchVars(gate([{ var: "s_text_mountain_intent_1" }]), {
        s_text_mountain_reply_1: CUSTOMER_CALLED_SENTINEL,
        s_text_mountain_intent_1: CUSTOMER_CALLED_SENTINEL
      })
    ).toEqual(["s_text_mountain_intent_1"]);
  });

  it("is empty when no condition var holds the sentinel", () => {
    expect(
      customerCalledBranchVars(gate([{ var: "s_text_mountain_intent_1" }]), {
        s_text_mountain_intent_1: "declined"
      })
    ).toEqual([]);
    expect(
      customerCalledBranchVars(gate([{ var: "s_text_mountain_intent_1" }]), {})
    ).toEqual([]);
  });

  it("ignores a sentinel parked in a var this branch never reads", () => {
    // The sentinel lingers in the r1 reply/intent vars after the r1 gate.
    // A later gate (r2, reading intent_2) must NOT divert on it.
    expect(
      customerCalledBranchVars(gate([{ var: "s_text_mountain_intent_2" }]), {
        s_text_mountain_reply_1: CUSTOMER_CALLED_SENTINEL,
        s_text_mountain_intent_1: CUSTOMER_CALLED_SENTINEL,
        s_text_mountain_intent_2: "still_open"
      })
    ).toEqual([]);
  });

  it("dedupes a var read by two arms and tolerates malformed arms", () => {
    expect(
      customerCalledBranchVars(
        gate([{ var: "intent_1" }, { var: "intent_1" }, null, {}]),
        { intent_1: CUSTOMER_CALLED_SENTINEL }
      )
    ).toEqual(["intent_1"]);
    expect(customerCalledBranchVars(gate([]), { intent_1: CUSTOMER_CALLED_SENTINEL })).toEqual(
      []
    );
  });

  it("ignores an empty condition var (a malformed stored arm)", () => {
    expect(customerCalledBranchVars(gate([{ var: "" }]), { "": CUSTOMER_CALLED_SENTINEL })).toEqual(
      []
    );
  });

  it("tolerates a branch step with no branches array at all", () => {
    const noBranches = { id: "g", type: "branch" } as unknown as BranchStep;
    expect(customerCalledBranchVars(noBranches, { intent_1: CUSTOMER_CALLED_SENTINEL })).toEqual(
      []
    );
  });
});

describe("isCustomerCalledRun", () => {
  it("is true only for a non-empty __customer_called_at stamp", () => {
    expect(isCustomerCalledRun({ [CUSTOMER_CALLED_AT_VAR]: "2026-11-17T18:52:00.000Z" })).toBe(
      true
    );
    expect(isCustomerCalledRun({})).toBe(false);
    expect(isCustomerCalledRun(undefined)).toBe(false);
    expect(isCustomerCalledRun({ [CUSTOMER_CALLED_AT_VAR]: "" })).toBe(false);
    expect(isCustomerCalledRun({ [CUSTOMER_CALLED_AT_VAR]: "   " })).toBe(false);
    expect(isCustomerCalledRun({ [CUSTOMER_CALLED_AT_VAR]: 123 })).toBe(false);
  });
});

/**
 * The run-level gate's opt-out: a flow that authors its own
 * customer_called handling owns the call, and the platform gate stays out.
 * Only an explicit `equals: "customer_called"` condition counts; a
 * notEquals arm MATCHES the sentinel (it is not "declined"), and a
 * contains arm can match it incidentally, so neither is handling.
 */
describe("flowHandlesCustomerCalled", () => {
  const def = (steps: unknown[]): AiFlowDefinition =>
    ({
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      steps
    }) as AiFlowDefinition;

  it("is false for the Gail shape (declined-only gate, no customer_called arm)", () => {
    expect(
      flowHandlesCustomerCalled(
        def([
          { id: "w", type: "wait_for_reply", phoneVar: "lead_phone", saveAs: "reply_1" },
          {
            id: "g",
            type: "branch",
            branches: [
              {
                id: "arm_declined",
                condition: { var: "intent_1", equals: "declined" },
                steps: [{ id: "closed", type: "notify_owner", message: "Closed" }]
              }
            ],
            else: [{ id: "nudge", type: "send_sms", to: "{{vars.lead_phone}}", body: "Hi" }]
          }
        ])
      )
    ).toBe(false);
  });

  it("is true for a branch arm that explicitly equals customer_called", () => {
    expect(
      flowHandlesCustomerCalled(
        def([
          {
            id: "g",
            type: "branch",
            branches: [
              {
                id: "arm_called",
                condition: { var: "intent_1", equals: "customer_called" },
                steps: [{ id: "alert", type: "notify_owner", message: "They called" }]
              },
              {
                id: "arm_declined",
                condition: { var: "intent_1", equals: "declined" },
                steps: []
              }
            ],
            else: []
          }
        ])
      )
    ).toBe(true);
  });

  it("is true for a per-step when guard that explicitly equals customer_called", () => {
    expect(
      flowHandlesCustomerCalled(
        def([
          {
            id: "alert",
            type: "notify_owner",
            when: { var: "reply_1", equals: "customer_called" },
            message: "They called"
          }
        ])
      )
    ).toBe(true);
  });

  it("is false for notEquals and contains arms (they match the sentinel, not handle it)", () => {
    expect(
      flowHandlesCustomerCalled(
        def([
          {
            id: "last",
            type: "send_sms",
            to: "{{vars.lead_phone}}",
            body: "Last note",
            when: { var: "intent_2", notEquals: "declined" }
          }
        ])
      )
    ).toBe(false);
    expect(
      flowHandlesCustomerCalled(
        def([
          {
            id: "g",
            type: "branch",
            branches: [
              {
                id: "arm_contains",
                condition: { var: "intent_1", contains: "called" },
                steps: []
              }
            ],
            else: []
          }
        ])
      )
    ).toBe(false);
  });

  it("finds the arm nested in an else path, and is case-insensitive on the value", () => {
    expect(
      flowHandlesCustomerCalled(
        def([
          {
            id: "outer",
            type: "branch",
            branches: [
              {
                id: "arm_wlc",
                condition: { var: "clinic_name", contains: "champion" },
                steps: [
                  {
                    id: "inner",
                    type: "branch",
                    branches: [
                      {
                        id: "arm_called",
                        condition: { var: "intent_1", equals: "Customer_Called" },
                        steps: []
                      }
                    ],
                    else: []
                  }
                ]
              }
            ],
            else: []
          }
        ])
      )
    ).toBe(true);
  });

  it("finds the handling in a branch's else steps", () => {
    // The else path is its own walk: a flow whose else arm alerts on an
    // explicit equals customer_called handles the call, so the run-level
    // gate must stand down for it.
    expect(
      flowHandlesCustomerCalled(
        def([
          {
            id: "g",
            type: "branch",
            branches: [
              {
                id: "arm_declined",
                condition: { var: "intent_1", equals: "declined" },
                steps: []
              }
            ],
            else: [
              {
                id: "alert",
                type: "notify_owner",
                when: { var: "reply_1", equals: "customer_called" },
                message: "They called"
              }
            ]
          }
        ])
      )
    ).toBe(true);
  });

  it("skips a malformed arm in the branches array instead of throwing", () => {
    expect(
      flowHandlesCustomerCalled(
        def([
          {
            id: "g",
            type: "branch",
            branches: [
              null,
              {
                id: "arm_declined",
                condition: { var: "intent_1", equals: "declined" },
                steps: []
              }
            ],
            else: []
          }
        ])
      )
    ).toBe(false);
  });

  it("tolerates malformed steps and an empty definition", () => {
    expect(flowHandlesCustomerCalled(def([]))).toBe(false);
    expect(flowHandlesCustomerCalled({} as AiFlowDefinition)).toBe(false);
    expect(
      flowHandlesCustomerCalled(
        def([{ id: "g", type: "branch" }, null, { id: "s", type: "send_sms", body: "x" }])
      )
    ).toBe(false);
  });
});

/**
 * The stamp-scope default (NCPO #2290 round 2, D1): the customer-called
 * stamp lands only on lead-pursuit flows, flows with a wait_for_reply or
 * a place_ai_call step anywhere in the tree. A send-only flow has no lead
 * texts to stop, so its queued runs are left alone.
 */
describe("flowIsLeadPursuit", () => {
  const def = (steps: unknown[]): AiFlowDefinition =>
    ({
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      steps
    }) as AiFlowDefinition;

  it("is false for a send-only flow", () => {
    expect(
      flowIsLeadPursuit(
        def([{ id: "nudge", type: "send_sms", to: "{{vars.lead_phone}}", body: "Hi" }])
      )
    ).toBe(false);
  });

  it("is true for a top-level wait_for_reply or place_ai_call", () => {
    expect(
      flowIsLeadPursuit(
        def([{ id: "w", type: "wait_for_reply", phoneVar: "lead_phone", saveAs: "reply_1" }])
      )
    ).toBe(true);
    expect(
      flowIsLeadPursuit(
        def([{ id: "c", type: "place_ai_call", phoneVar: "lead_phone" }])
      )
    ).toBe(true);
  });

  it("finds the pursuit step nested in a branch arm or an else path", () => {
    expect(
      flowIsLeadPursuit(
        def([
          {
            id: "g",
            type: "branch",
            branches: [
              {
                id: "arm",
                condition: { var: "intent_1", equals: "declined" },
                steps: [{ id: "w", type: "wait_for_reply", phoneVar: "lead_phone" }]
              }
            ],
            else: []
          }
        ])
      )
    ).toBe(true);
    expect(
      flowIsLeadPursuit(
        def([
          {
            id: "g",
            type: "branch",
            branches: [
              { id: "arm", condition: { var: "intent_1", equals: "declined" }, steps: [] }
            ],
            else: [{ id: "c", type: "place_ai_call", phoneVar: "lead_phone" }]
          }
        ])
      )
    ).toBe(true);
  });

  it("skips a malformed arm in the branches array instead of throwing", () => {
    expect(
      flowIsLeadPursuit(
        def([
          {
            id: "g",
            type: "branch",
            branches: [
              null,
              {
                id: "arm",
                condition: { var: "intent_1", equals: "declined" },
                steps: [{ id: "w", type: "wait_for_reply", phoneVar: "lead_phone" }]
              }
            ],
            else: []
          }
        ])
      )
    ).toBe(true);
  });

  it("is false for a branch whose arms never pursue the lead, and tolerates malformed input", () => {
    expect(
      flowIsLeadPursuit(
        def([
          {
            id: "g",
            type: "branch",
            branches: [
              {
                id: "arm",
                condition: { var: "intent_1", equals: "declined" },
                steps: [{ id: "alert", type: "notify_owner", message: "Closed" }]
              }
            ],
            else: []
          }
        ])
      )
    ).toBe(false);
    expect(flowIsLeadPursuit(def([]))).toBe(false);
    expect(flowIsLeadPursuit({} as AiFlowDefinition)).toBe(false);
    expect(
      flowIsLeadPursuit(def([{ id: "g", type: "branch" }, null, { id: "s", type: "send_sms", body: "x" }]))
    ).toBe(false);
  });
});
