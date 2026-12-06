import { describe, expect, it, vi } from "vitest";
import {
  CUSTOMER_CALLED_AT_VAR,
  CUSTOMER_CALLED_DEFER_MINUTES,
  CUSTOMER_CALLED_FROM_VAR,
  CUSTOMER_CALLED_SENTINEL,
  CUSTOMER_CALLED_TAG,
  customerCalledBranchVars,
  flowHandlesCustomerCalled,
  flowIsLeadFollowUp,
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
      // Mirror real PostgREST: maybeSingle errors (PGRST116) when the
      // query matches more than one row, instead of returning the
      // first. The routed-partner denylist used to rely on this and
      // read a duplicate row as "not a partner"; it now uses limit(1).
      const result = next();
      if (Array.isArray(result.data) && result.data.length > 1) {
        return {
          data: null,
          error: {
            code: "PGRST116",
            message: "JSON object requested, multiple (or no) rows returned"
          }
        };
      }
      return result;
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
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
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
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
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
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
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
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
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
    // update, no defer counted, no tag (nothing was paused). The run
    // carries a known lead phone (round 5 fail-closed: without one it
    // never reaches the race at all).
    const movedOn = makeDb([
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
      {
        data: [{ id: "q1", flow_id: "f1", context: { vars: { lead_phone: CALLER } }, earliest_claim_at: null, revision: 5 }],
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
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
      {
        data: [{ id: "q1", flow_id: "f1", context: { vars: { lead_phone: CALLER } }, earliest_claim_at: null, revision: 5 }],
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

  it("lead-follow-up scope: a calendar-triggered reminder and a send-only lead cadence are left alone, a wait-based cadence is stamped (P1, round 3)", async () => {
    const reminderFlow = {
      id: "f1",
      definition: {
        version: 1,
        trigger: { channel: "calendar", on: "event_start", leadMinutes: 60, conditions: [] },
        steps: [
          { id: "nudge", type: "send_sms", to: "{{vars.lead_phone}}", body: "Reminder" },
          { id: "wait", type: "wait_for_reply", phoneVar: "lead_phone", saveAs: "reply_1" }
        ]
      }
    };
    const promoFlow = {
      id: "f2",
      definition: {
        version: 1,
        trigger: { channel: "sms", conditions: [] },
        steps: [
          { id: "nudge", type: "send_sms", to: "{{vars.lead_phone}}", body: "Black Friday VIP Early Access" }
        ]
      }
    };
    const cadenceFlow = {
      id: "f3",
      definition: {
        version: 1,
        trigger: { channel: "sms", conditions: [] },
        steps: [
          { id: "nudge", type: "send_sms", to: "{{vars.lead_phone}}", body: "Hi" },
          { id: "wait", type: "wait_for_reply", phoneVar: "lead_phone", saveAs: "reply_1" }
        ]
      }
    };
    // The reminder never chases the lead as a sale (calendar trigger)
    // and the promo is a pure send, not a follow-up: neither defers,
    // neither is stamped. Only the wait-based cadence defers and
    // carries the stamp into its wake.
    const { db, calls } = makeDb([
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
      {
        data: [
          { id: "q1", flow_id: "f1", context: { vars: { lead_phone: CALLER } }, earliest_claim_at: null, revision: 2 },
          { id: "q2", flow_id: "f2", context: { vars: { lead_phone: CALLER } }, earliest_claim_at: null, revision: 2 },
          { id: "q3", flow_id: "f3", context: { vars: { lead_phone: CALLER } }, earliest_claim_at: null, revision: 2 }
        ],
        error: null
      },
      { data: [reminderFlow, promoFlow, cadenceFlow], error: null },
      { data: [{ id: "q3" }], error: null }, // q3 defer update landed
      { data: [], error: null }, // no parked waits
      { data: { id: "c1", tags: [] }, error: null },
      { data: null, error: null } // tag update
    ]);
    const res = await pauseLeadAutomationOnCall(db, BIZ, CALLER, NOW);
    expect(res).toEqual({ resumedWaits: 0, deferredRuns: 1, tagged: true });
    const updates = calls.filter((c) => c.name === "update" && c.table === "ai_flow_runs");
    expect(updates).toHaveLength(1);
    // Only the cadence was stamped: the reminder and the promo were
    // never touched, so they keep their resume times and their vars.
    expect(calls.some((c) => c.name === "eq" && c.args[0] === "id" && c.args[1] === "q1")).toBe(false);
    expect(calls.some((c) => c.name === "eq" && c.args[0] === "id" && c.args[1] === "q2")).toBe(false);
    const ctx = (updates[0].args[0] as Record<string, unknown>).context as {
      vars: Record<string, unknown>;
    };
    expect(ctx.vars[CUSTOMER_CALLED_AT_VAR]).toBe(new Date(NOW).toISOString());
    expect(ctx.vars[CUSTOMER_CALLED_FROM_VAR]).toBe(CALLER);
  });

  it("lead-follow-up scope: a reminder-only pause defers nothing and tags nothing (P1)", async () => {
    const reminderFlow = {
      id: "f1",
      definition: {
        version: 1,
        trigger: { channel: "calendar", on: "event_start", leadMinutes: 60, conditions: [] },
        steps: [
          { id: "nudge", type: "send_sms", to: "{{vars.lead_phone}}", body: "Reminder" },
          { id: "wait", type: "wait_for_reply", phoneVar: "lead_phone", saveAs: "reply_1" }
        ]
      }
    };
    // The only queued run is a reminder: the scope filter empties the
    // defer list, so nothing is stamped and the contact is not tagged.
    const { db, calls } = makeDb([
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
      {
        data: [{ id: "q1", flow_id: "f1", context: { vars: { lead_phone: CALLER } }, earliest_claim_at: null, revision: 2 }],
        error: null
      },
      { data: [reminderFlow], error: null },
      { data: [], error: null } // no parked waits
    ]);
    const res = await pauseLeadAutomationOnCall(db, BIZ, CALLER, NOW);
    expect(res).toEqual({ resumedWaits: 0, deferredRuns: 0, tagged: false });
    expect(calls.some((c) => c.name === "update" && c.table === "ai_flow_runs")).toBe(false);
    expect(calls.some((c) => c.table === "contacts")).toBe(false);
  });

  it("lead-follow-up scope: null flow data in the resume lookup fails open toward resolving (P1)", async () => {
    const { db } = makeDb([
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
      { data: [], error: null }, // no queued runs to defer
      {
        data: [
          { id: "r1", flow_id: "f1", context: { vars: { lead_phone: CALLER }, waiting_reply: { from: CALLER } }, revision: 3 }
        ],
        error: null
      },
      { data: null, error: null }, // resume scope lookup returns null data, no error
      { data: [{ id: "r1" }], error: null }, // r1 resume landed
      { data: { id: "c1", tags: [] }, error: null },
      { data: null, error: null } // tag update
    ]);
    expect(await pauseLeadAutomationOnCall(db, BIZ, CALLER, NOW)).toEqual({
      resumedWaits: 1,
      deferredRuns: 0,
      tagged: true
    });
  });

  it("lead-follow-up scope: a parked reminder wait stays parked, a parked cadence wait resolves (P1)", async () => {
    const leadFlow = {
      id: "f1",
      definition: {
        version: 1,
        trigger: { channel: "sms", conditions: [] },
        steps: [{ id: "w", type: "wait_for_reply", phoneVar: "lead_phone", saveAs: "reply_1" }]
      }
    };
    const reminderFlow = {
      id: "f2",
      definition: {
        version: 1,
        trigger: { channel: "calendar", on: "event_start", leadMinutes: 60, conditions: [] },
        steps: [
          { id: "nudge", type: "send_sms", to: "{{vars.lead_phone}}", body: "Reminder" },
          { id: "w", type: "wait_for_reply", phoneVar: "lead_phone", saveAs: "reply_1" }
        ]
      }
    };
    // Both waits watch the same caller. Only the cadence wait resolves
    // with the sentinel: the reminder wait stays parked on its own
    // timeout, so the confirmation flow still runs.
    const { db, calls } = makeDb([
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
      { data: [], error: null }, // no queued runs to defer
      {
        data: [
          { id: "r1", flow_id: "f1", context: { vars: { lead_phone: CALLER }, waiting_reply: { from: CALLER } }, revision: 3 },
          { id: "r2", flow_id: "f2", context: { vars: { lead_phone: CALLER }, waiting_reply: { from: CALLER } }, revision: 1 }
        ],
        error: null
      },
      { data: [leadFlow, reminderFlow], error: null }, // resume scope lookup
      { data: [{ id: "r1" }], error: null }, // r1 resume landed
      { data: { id: "c1", tags: [] }, error: null },
      { data: null, error: null } // tag update
    ]);
    const res = await pauseLeadAutomationOnCall(db, BIZ, CALLER, NOW);
    expect(res).toEqual({ resumedWaits: 1, deferredRuns: 0, tagged: true });
    const updates = calls.filter((c) => c.name === "update" && c.table === "ai_flow_runs");
    expect(updates).toHaveLength(1);
    expect(calls.some((c) => c.name === "eq" && c.args[0] === "id" && c.args[1] === "r2")).toBe(false);
    const ctx = (updates[0].args[0] as Record<string, unknown>).context as {
      vars: Record<string, unknown>;
    };
    expect(ctx.vars.reply_text).toBe(CUSTOMER_CALLED_SENTINEL);
    expect(ctx.vars[CUSTOMER_CALLED_AT_VAR]).toBe(new Date(NOW).toISOString());
    expect(ctx.vars[CUSTOMER_CALLED_FROM_VAR]).toBe(CALLER);
  });

  it("lead-follow-up scope: a resume scope lookup failure resolves the parked waits anyway (P1)", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db } = makeDb([
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
      { data: [], error: null }, // no queued runs to defer
      {
        data: [
          { id: "r1", flow_id: "f1", context: { vars: { lead_phone: CALLER }, waiting_reply: { from: CALLER } }, revision: 3 }
        ],
        error: null
      },
      { data: null, error: { message: "flows down" } }, // resume scope lookup errors: fail open
      { data: [{ id: "r1" }], error: null }, // r1 resume landed
      { data: { id: "c1", tags: [] }, error: null },
      { data: null, error: null } // tag update
    ]);
    expect(await pauseLeadAutomationOnCall(db, BIZ, CALLER, NOW)).toEqual({
      resumedWaits: 1,
      deferredRuns: 0,
      tagged: true
    });
    err.mockRestore();
  });

  it("lead-follow-up scope: a missing flow row or malformed definition in the resume lookup fails open toward resolving (P1)", async () => {
    const { db, calls } = makeDb([
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
      { data: [], error: null }, // no queued runs to defer
      {
        data: [
          { id: "r1", flow_id: "f1", context: { vars: { lead_phone: CALLER }, waiting_reply: { from: CALLER } }, revision: 3 },
          { id: "r2", flow_id: "f2", context: { vars: { lead_phone: CALLER }, waiting_reply: { from: CALLER } }, revision: 1 }
        ],
        error: null
      },
      // f1's definition has no steps array (cannot be scoped) and f2 has
      // no row at all: both waits resolve, the old behavior.
      { data: [{ id: "f1", definition: { version: 1 } }], error: null },
      { data: [{ id: "r1" }], error: null }, // r1 resume landed
      { data: [{ id: "r2" }], error: null }, // r2 resume landed
      { data: { id: "c1", tags: [] }, error: null },
      { data: null, error: null } // tag update
    ]);
    const res = await pauseLeadAutomationOnCall(db, BIZ, CALLER, NOW);
    expect(res).toEqual({ resumedWaits: 2, deferredRuns: 0, tagged: true });
    const updates = calls.filter((c) => c.name === "update" && c.table === "ai_flow_runs");
    expect(updates).toHaveLength(2);
  });

  it("lead-follow-up scope: lookup failure and missing flow row fail open toward pausing (D1)", async () => {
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
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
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
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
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
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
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

  it("lead-follow-up scope: null flow data and a malformed definition fail open toward pausing (D1)", async () => {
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
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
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
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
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
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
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
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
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
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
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
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
      { data: null, error: null }, // defer returns null
      { data: null, error: null } // waits lookup returns null
    ]);
    expect(await pauseLeadAutomationOnCall(nullLookup.db, BIZ, CALLER, NOW)).toEqual({
      resumedWaits: 0,
      deferredRuns: 0,
      tagged: false
    });

    const nullResume = makeDb([
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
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
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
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
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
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
    const missing = makeDb([
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
      ...queuedPrefix,
      { data: null, error: null } // no contact row
    ]);
    expect((await pauseLeadAutomationOnCall(missing.db, BIZ, CALLER, NOW)).tagged).toBe(false);

    const already = makeDb([
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
      ...queuedPrefix,
      { data: { id: "c1", tags: ["customer called"] }, error: null }
    ]);
    expect((await pauseLeadAutomationOnCall(already.db, BIZ, CALLER, NOW)).tagged).toBe(false);

    const full = makeDb([
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
      ...queuedPrefix,
      { data: { id: "c1", tags: Array.from({ length: 25 }, (_, i) => `t${i}`) }, error: null }
    ]);
    expect((await pauseLeadAutomationOnCall(full.db, BIZ, CALLER, NOW)).tagged).toBe(false);

    // Null tags column treated as empty list.
    const nullTags = makeDb([
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
      ...queuedPrefix,
      { data: { id: "c1", tags: null }, error: null },
      { data: null, error: null }
    ]);
    expect((await pauseLeadAutomationOnCall(nullTags.db, BIZ, CALLER, NOW)).tagged).toBe(true);
  });

  it("swallows per-query errors (lookup, resume, defer select/update, contact, tag write)", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const lookupErr = makeDb([
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
      { data: null, error: { message: "defer lookup down" } },
      { data: null, error: { message: "waits down" } }
    ]);
    expect(await pauseLeadAutomationOnCall(lookupErr.db, BIZ, CALLER, NOW)).toEqual({
      resumedWaits: 0,
      deferredRuns: 0,
      tagged: false
    });

    const resumeErr = makeDb([
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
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
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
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
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
      { data: [{ id: "q1", earliest_claim_at: null }], error: null },
      { data: [{ id: "q1" }], error: null },
      { data: [], error: null }, // waits lookup: none
      { data: { id: "c1", tags: [] }, error: null },
      { data: null, error: { message: "tag write down" } }
    ]);
    expect((await pauseLeadAutomationOnCall(tagErr.db, BIZ, CALLER, NOW)).tagged).toBe(false);
    err.mockRestore();
  });

  it("a routed-partner caller in voice_caller_transfer_rules pauses nothing (round 3: Clever)", async () => {
    // Clever's +18332253837 calls Amy's line often; it is a partner
    // line, not a lead. One call must not cancel the runs it started.
    const { db, calls } = makeDb([
      { data: [{ from_e164: CALLER }], error: null } // transfer rule matches: partner
    ]);
    const res = await pauseLeadAutomationOnCall(db, BIZ, CALLER, NOW);
    expect(res).toEqual({ resumedWaits: 0, deferredRuns: 0, tagged: false });
    // The pause stopped at the denylist: no run scan, no tag lookup.
    expect(calls.some((c) => c.table === "ai_flow_runs")).toBe(false);
    expect(calls.some((c) => c.table === "contacts")).toBe(false);
  });

  it("a routed-partner caller in voice_handoff_chains pauses nothing (round 3: HomeLight)", async () => {
    // HomeLight's call line +14155550107 rings Dave, then Amy, then
    // AI; it is a partner line even though it has no transfer rule.
    // (The texting line +14155550106 is in neither table; see the
    // round 5 fail-closed tests for what happens when it calls.)
    const { db, calls } = makeDb([
      { data: [], error: null }, // no transfer rule for this caller
      { data: [{ from_e164: CALLER }], error: null } // handoff chain matches: partner
    ]);
    const res = await pauseLeadAutomationOnCall(db, BIZ, CALLER, NOW);
    expect(res).toEqual({ resumedWaits: 0, deferredRuns: 0, tagged: false });
    expect(calls.some((c) => c.table === "ai_flow_runs")).toBe(false);
    expect(calls.some((c) => c.table === "contacts")).toBe(false);
  });

  it("a routed-partner lookup with duplicate rows still reads as a partner (round 5: limit(1), not maybeSingle)", async () => {
    // Two rows for the same caller (a duplicate that maybeSingle
    // errors on, PGRST116, falling through to "not a partner"): the
    // denylist must still stop the pause outright. On the round 4
    // head this test fails: the maybeSingle error logs and the
    // queued run below defers.
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db, calls } = makeDb([
      { data: [{ from_e164: CALLER }, { from_e164: CALLER }], error: null },
      // Reached only on the old head, once the denylist misses: a
      // queued run that would defer, then its update, waits, and tag.
      // Null (not []) here: old maybeSingle code reads any truthy
      // data, including an empty array, as a match.
      { data: null, error: null },
      { data: [{ id: "q1", earliest_claim_at: null }], error: null },
      { data: [{ id: "q1" }], error: null },
      { data: [], error: null },
      { data: { id: "c1", tags: [] }, error: null },
      { data: null, error: null }
    ]);
    const res = await pauseLeadAutomationOnCall(db, BIZ, CALLER, NOW);
    expect(res).toEqual({ resumedWaits: 0, deferredRuns: 0, tagged: false });
    expect(calls.some((c) => c.table === "ai_flow_runs")).toBe(false);
    expect(calls.some((c) => c.table === "contacts")).toBe(false);
    err.mockRestore();
  });

  it("a routed-partner lookup error fails open toward pausing (round 3)", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db } = makeDb([
      { data: null, error: { message: "rules down" } },
      { data: null, error: { message: "chains down" } },
      { data: [{ id: "q1", earliest_claim_at: null }], error: null },
      { data: [{ id: "q1" }], error: null },
      { data: [], error: null },
      { data: { id: "c1", tags: [] }, error: null },
      { data: null, error: null }
    ]);
    const res = await pauseLeadAutomationOnCall(db, BIZ, CALLER, NOW);
    expect(res).toEqual({ resumedWaits: 0, deferredRuns: 1, tagged: true });
    err.mockRestore();
  });

  it("a partner-fed run whose lead phone differs from the caller is left alone, while the lead's own run defers and a pre-extraction run does not (round 3, round 5 fail-closed)", async () => {
    // HomeLight-shaped flow: it deals in lead phones (extract + wait),
    // so trigger.from is the partner's line, not the lead's. q1's lead
    // is a different number, so the partner's call leaves it alone;
    // q2's lead IS the caller, so it defers. q3 has not extracted its
    // lead phone yet, so round 5 fails closed and leaves it alone:
    // with no known lead phone the caller cannot be proven to be the
    // lead, and a partner line calling on trigger.from must not stamp
    // every unclaimed run it fed. (Round 3 had q3 defer; the round 5
    // itest (xii) pins the same case end to end.)
    const LEAD = "+14802715202";
    const partnerFlow = {
      id: "f1",
      definition: {
        version: 1,
        trigger: { channel: "sms", conditions: [] },
        steps: [
          { id: "x", type: "extract", outputVar: "lead_phone" },
          { id: "w", type: "wait_for_reply", phoneVar: "lead_phone", saveAs: "reply_1" }
        ]
      }
    };
    const { db, calls } = makeDb([
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
      {
        data: [
          { id: "q1", flow_id: "f1", context: { vars: { lead_phone: LEAD } }, earliest_claim_at: null, revision: 2 },
          { id: "q2", flow_id: "f1", context: { vars: { lead_phone: CALLER } }, earliest_claim_at: null, revision: 2 },
          { id: "q3", flow_id: "f1", context: { vars: {} }, earliest_claim_at: null, revision: 2 }
        ],
        error: null
      },
      { data: [partnerFlow], error: null },
      { data: [{ id: "q2" }], error: null }, // q2 defer update landed
      { data: [], error: null }, // no parked waits
      { data: { id: "c1", tags: [] }, error: null },
      { data: null, error: null } // tag update
    ]);
    const res = await pauseLeadAutomationOnCall(db, BIZ, CALLER, NOW);
    expect(res).toEqual({ resumedWaits: 0, deferredRuns: 1, tagged: true });
    const updates = calls.filter((c) => c.name === "update" && c.table === "ai_flow_runs");
    expect(updates).toHaveLength(1);
    // q1 was never touched: its lead is a different number. q3 was
    // never touched either: its lead phone is not yet known.
    expect(calls.some((c) => c.name === "eq" && c.args[0] === "id" && c.args[1] === "q1")).toBe(false);
    expect(calls.some((c) => c.name === "eq" && c.args[0] === "id" && c.args[1] === "q3")).toBe(false);
  });

  it("a wait parked on a partner's number stays parked, a wait parked on the lead's number resolves (round 3)", async () => {
    const LEAD = "+14802715202";
    const partnerFlow = {
      id: "f1",
      definition: {
        version: 1,
        trigger: { channel: "sms", conditions: [] },
        steps: [
          { id: "x", type: "extract", outputVar: "lead_phone" },
          { id: "w", type: "wait_for_reply", phoneVar: "lead_phone", saveAs: "reply_1" }
        ]
      }
    };
    // Both waits watch the caller. r1's run is for a different lead
    // (its lead phone is LEAD, so the wait is parked on the partner's
    // line); r2's run is the caller's own, so it resolves.
    const { db, calls } = makeDb([
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
      { data: [], error: null }, // no queued runs to defer
      {
        data: [
          { id: "r1", flow_id: "f1", context: { vars: { lead_phone: LEAD }, waiting_reply: { from: CALLER } }, revision: 3 },
          { id: "r2", flow_id: "f1", context: { vars: { lead_phone: CALLER }, waiting_reply: { from: CALLER } }, revision: 1 }
        ],
        error: null
      },
      { data: [partnerFlow], error: null }, // resume scope lookup
      { data: [{ id: "r2" }], error: null }, // r2 resume landed
      { data: { id: "c1", tags: [] }, error: null },
      { data: null, error: null } // tag update
    ]);
    const res = await pauseLeadAutomationOnCall(db, BIZ, CALLER, NOW);
    expect(res).toEqual({ resumedWaits: 1, deferredRuns: 0, tagged: true });
    const updates = calls.filter((c) => c.name === "update" && c.table === "ai_flow_runs");
    expect(updates).toHaveLength(1);
    expect(calls.some((c) => c.name === "eq" && c.args[0] === "id" && c.args[1] === "r1")).toBe(false);
    const ctx = (updates[0].args[0] as Record<string, unknown>).context as {
      vars: Record<string, unknown>;
    };
    expect(ctx.vars.reply_text).toBe(CUSTOMER_CALLED_SENTINEL);
    expect(ctx.vars[CUSTOMER_CALLED_FROM_VAR]).toBe(CALLER);
  });

  it("a run with no vars and a run whose lead phone does not normalize both fail closed and stay untouched (round 5: isCallerTheRunsLead fail-closed)", async () => {
    // Round 3 had both runs count as the lead and defer. Round 5
    // reverses that: when the lead phone is unknown (context with no
    // vars key) or un-normalizable (normalizeE164 returns null), the
    // caller cannot be proven to be the lead, so the run stays
    // untouched, matching ownershipLeadPhone. A partner line calling
    // on trigger.from must not stamp runs whose lead is not yet known.
    const partnerFlow = {
      id: "f1",
      definition: {
        version: 1,
        trigger: { channel: "sms", conditions: [] },
        steps: [
          { id: "x", type: "extract", outputVar: "lead_phone" },
          { id: "w", type: "wait_for_reply", phoneVar: "lead_phone", saveAs: "reply_1" }
        ]
      }
    };
    const { db, calls } = makeDb([
      { data: null, error: null }, // voice_caller_transfer_rules: caller not listed
      { data: null, error: null }, // voice_handoff_chains: caller not listed
      {
        data: [
          { id: "q1", flow_id: "f1", context: {}, earliest_claim_at: null, revision: 2 },
          {
            id: "q2",
            flow_id: "f1",
            context: { vars: { lead_phone: "not-a-phone" } },
            earliest_claim_at: null,
            revision: 2
          }
        ],
        error: null
      },
      { data: [partnerFlow], error: null },
      { data: [], error: null } // no parked waits
    ]);
    const res = await pauseLeadAutomationOnCall(db, BIZ, CALLER, NOW);
    expect(res).toEqual({ resumedWaits: 0, deferredRuns: 0, tagged: false });
    const updates = calls.filter((c) => c.name === "update" && c.table === "ai_flow_runs");
    expect(updates).toHaveLength(0);
    expect(calls.some((c) => c.table === "contacts")).toBe(false);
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
describe("flowIsLeadFollowUp", () => {
  const def = (steps: unknown[], channel = "sms"): AiFlowDefinition =>
    ({
      version: 1,
      trigger: { channel, conditions: [] },
      steps
    }) as AiFlowDefinition;

  it("is false for a send-only lead flow (P1 round 3: a pure-send cadence keeps running)", () => {
    expect(
      flowIsLeadFollowUp(
        def([{ id: "nudge", type: "send_sms", to: "{{vars.lead_phone}}", body: "Hi" }])
      )
    ).toBe(false);
  });

  it("is true for a top-level wait_for_reply or place_ai_call", () => {
    expect(
      flowIsLeadFollowUp(
        def([{ id: "w", type: "wait_for_reply", phoneVar: "lead_phone", saveAs: "reply_1" }])
      )
    ).toBe(true);
    expect(
      flowIsLeadFollowUp(
        def([{ id: "c", type: "place_ai_call", phoneVar: "lead_phone" }])
      )
    ).toBe(true);
  });

  it("is true for warm_call and follow_up_cadence, and false for reply_to_comment, send_email and share_document (P1 round 3: only the four pursuit steps count)", () => {
    expect(
      flowIsLeadFollowUp(def([{ id: "w", type: "warm_call", phoneVar: "lead_phone" }]))
    ).toBe(true);
    expect(
      flowIsLeadFollowUp(def([{ id: "f", type: "follow_up_cadence", phoneVar: "lead_phone" }]))
    ).toBe(true);
    expect(
      flowIsLeadFollowUp(
        def([{ id: "r", type: "reply_to_comment", replyMode: "private", body: "Hi" }])
      )
    ).toBe(false);
    expect(
      flowIsLeadFollowUp(
        def([{ id: "e", type: "send_email", to: "{{vars.lead_email}}", body: "Hi" }])
      )
    ).toBe(false);
    expect(
      flowIsLeadFollowUp(
        def([{ id: "d", type: "share_document", documentId: "doc1", to: "{{vars.lead_phone}}" }])
      )
    ).toBe(false);
  });

  it("is true for a webhook flow with a wait, and false for send-only webhook, manual and contact-ref flows (P1 round 3)", () => {
    expect(
      flowIsLeadFollowUp(
        def(
          [{ id: "w", type: "wait_for_reply", phoneVar: "lead_phone", saveAs: "reply_1" }],
          "webhook"
        )
      )
    ).toBe(true);
    // KYP's webhook "Booking confirmation (SMS + email)": sends only, so
    // it keeps running when the contact calls.
    expect(
      flowIsLeadFollowUp(
        def(
          [
            { id: "confirm_sms", type: "send_sms", to: "{{vars.lead_phone}}", body: "Booking confirmed" },
            { id: "confirm_email", type: "send_email", to: "{{vars.lead_email}}", body: "Booking confirmed" }
          ],
          "webhook"
        )
      )
    ).toBe(false);
    expect(
      flowIsLeadFollowUp(
        def(
          [{ id: "nudge", type: "send_sms", to: "{{vars.lead_phone}}", body: "Hi" }],
          "manual"
        )
      )
    ).toBe(false);
    expect(
      flowIsLeadFollowUp(
        def([
          {
            id: "nudge",
            type: "send_sms",
            toRef: { source: "contact", id: "c1" },
            body: "Hi"
          }
        ])
      )
    ).toBe(false);
  });

  it("is false for an operational trigger even when the flow waits for a reply (P1)", () => {
    const reminder = (channel: string) =>
      def(
        [
          { id: "nudge", type: "send_sms", to: "{{vars.lead_phone}}", body: "Reminder" },
          { id: "w", type: "wait_for_reply", phoneVar: "lead_phone", saveAs: "reply_1" }
        ],
        channel
      );
    expect(flowIsLeadFollowUp(reminder("calendar"))).toBe(false);
    expect(flowIsLeadFollowUp(reminder("schedule"))).toBe(false);
    expect(
      flowIsLeadFollowUp(
        def([{ id: "nudge", type: "send_sms", to: "{{vars.lead_phone}}", body: "Hi" }], "birthday")
      )
    ).toBe(false);
  });

  it("is false for an owner-alert flow, and for sends directed at a teammate (P1)", () => {
    expect(
      flowIsLeadFollowUp(
        def([{ id: "alert", type: "notify_owner", message: "A lead called in." }])
      )
    ).toBe(false);
    expect(
      flowIsLeadFollowUp(
        def([
          {
            id: "alert",
            type: "send_sms",
            toAgentName: "Brett",
            body: "A lead called in."
          }
        ])
      )
    ).toBe(false);
    expect(
      flowIsLeadFollowUp(
        def([
          {
            id: "alert",
            type: "send_sms",
            toAgentNameVar: "claimed_agent",
            body: "A lead called in."
          }
        ])
      )
    ).toBe(false);
    expect(
      flowIsLeadFollowUp(
        def([
          {
            id: "alert",
            type: "send_sms",
            toRef: { source: "employee", id: "e1" },
            body: "A lead called in."
          }
        ])
      )
    ).toBe(false);
    expect(
      flowIsLeadFollowUp(
        def([
          {
            id: "alert",
            type: "send_sms",
            to: "+12185550101",
            body: "A lead called in.",
            ownerFacing: true
          }
        ])
      )
    ).toBe(false);
    expect(
      flowIsLeadFollowUp(
        def([
          {
            id: "alert",
            type: "send_whatsapp",
            toRef: { source: "employee", id: "e1" },
            body: "A lead called in."
          }
        ])
      )
    ).toBe(false);
  });

  it("finds the pursuit step nested in a branch arm or an else path", () => {
    expect(
      flowIsLeadFollowUp(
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
      flowIsLeadFollowUp(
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
      flowIsLeadFollowUp(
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
      flowIsLeadFollowUp(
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
    expect(flowIsLeadFollowUp(def([]))).toBe(false);
    expect(flowIsLeadFollowUp({} as AiFlowDefinition)).toBe(false);
    expect(
      flowIsLeadFollowUp(
        def([{ id: "g", type: "branch" }, null, { id: "s", type: "notify_owner", message: "x" }])
      )
    ).toBe(false);
    // A non-string channel or a null trigger cannot be operational, so
    // the step walk still decides: a send-only flow on either is NOT
    // lead follow-up under the narrowed round-3 rule.
    expect(
      flowIsLeadFollowUp({
        version: 1,
        trigger: { channel: 123, conditions: [] },
        steps: [{ id: "nudge", type: "send_sms", to: "{{vars.lead_phone}}", body: "Hi" }]
      } as unknown as AiFlowDefinition)
    ).toBe(false);
    expect(
      flowIsLeadFollowUp({
        version: 1,
        trigger: null,
        steps: [{ id: "nudge", type: "send_sms", to: "{{vars.lead_phone}}", body: "Hi" }]
      } as unknown as AiFlowDefinition)
    ).toBe(false);
  });
});
