/**
 * Platform default first-touch window (9 AM to 8 PM lead local): the first
 * outbound text / first outbound AI call of a run holds to 9 AM when the
 * lead's local time is before 9 AM or after 8 PM, unless the step carries
 * a stricter window of its own. Owner/staff alerts are exempt.
 *
 * The pure window decision lives in quiet_hours.ts (tested in
 * tests/ai-flows-quiet-hours.test.ts with the Kyle/Joanne replays). This
 * file tests the "is this the first touch" lookup and pins the runStep
 * gate in the worker.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  PRE_SEND_DEFER_REASONS,
  isPreSendDeferReason
} from "../supabase/functions/_shared/ai_flows/skip_if_booked";
import {
  FIRST_TOUCH_DEFER_REASON,
  firstTouchWindowDecision,
  smsQuietDecision
} from "../supabase/functions/_shared/ai_flows/quiet_hours";
import { inferContactTimezone } from "../supabase/functions/_shared/ai_flows/contact_timezone";
import { resolveRecipientZone } from "../supabase/functions/_shared/ai_flows/steps";
import {
  firstTouchGateApplies,
  isLeadFacingSmsStep,
  runHasFirstTouch,
  type FirstTouchSupabase
} from "../supabase/functions/_shared/ai_flows/first_touch";

const RUN = "run-1";

/** Minimal chainable fake for the two tables runHasFirstTouch reads. */
type Row = Record<string, unknown>;
class FakeQuery {
  private rows: Row[];
  private filters: Array<(r: Row) => boolean> = [];
  private limitN: number | null = null;
  constructor(rows: Row[]) {
    this.rows = rows;
  }
  eq(column: string, value: unknown): FakeQuery {
    this.filters.push((r) => r[column] === value);
    return this;
  }
  limit(n: number): PromiseLike<{ data: Row[]; error: null }> {
    this.limitN = n;
    const out = this.rows.filter((r) => this.filters.every((f) => f(r)));
    const data = this.limitN === null ? out : out.slice(0, this.limitN);
    return Promise.resolve({ data, error: null });
  }
}
function fakeDb(stepRows: Row[], smsRows: Row[]): FirstTouchSupabase {
  return {
    from(table: string) {
      const rows = table === "ai_flow_run_steps" ? stepRows : table === "sms_outbound_log" ? smsRows : [];
      return { select: (_columns: string) => new FakeQuery(rows) };
    }
  };
}

/** Chainable fake whose limit() reports an error for one table only. */
class ErrorQuery {
  private err: boolean;
  constructor(err: boolean) {
    this.err = err;
  }
  eq(_column: string, _value: unknown): ErrorQuery {
    return this;
  }
  limit(_n: number): PromiseLike<{ data: null; error: { message: string } | null }> {
    return Promise.resolve({ data: null, error: this.err ? { message: "boom" } : null });
  }
}
function errorDb(which: "steps" | "sms"): FirstTouchSupabase {
  return {
    from(table: string) {
      const err =
        (table === "ai_flow_run_steps" && which === "steps") ||
        (table === "sms_outbound_log" && which === "sms");
      return { select: (_columns: string) => new ErrorQuery(err) };
    }
  };
}

describe("runHasFirstTouch", () => {
  it("is the first touch when the run has no prior sends", async () => {
    const db = fakeDb([], []);
    expect(await runHasFirstTouch(db, RUN, "send_sms")).toBe(false);
    expect(await runHasFirstTouch(db, RUN, "place_ai_call")).toBe(false);
  });

  it("a done send_sms step means the first text already went out", async () => {
    const db = fakeDb(
      [{ run_id: RUN, step_type: "send_sms", status: "done" }],
      []
    );
    expect(await runHasFirstTouch(db, RUN, "send_sms")).toBe(true);
  });

  it("a done place_ai_call step means the first call already went out", async () => {
    const db = fakeDb(
      [{ run_id: RUN, step_type: "place_ai_call", status: "done" }],
      []
    );
    expect(await runHasFirstTouch(db, RUN, "place_ai_call")).toBe(true);
  });

  it("text and call are separate firsts: a sent text does not consume the first call", async () => {
    const db = fakeDb(
      [{ run_id: RUN, step_type: "send_sms", status: "done" }],
      [{ run_id: RUN, source: "ai_flow" }]
    );
    expect(await runHasFirstTouch(db, RUN, "send_sms")).toBe(true);
    expect(await runHasFirstTouch(db, RUN, "place_ai_call")).toBe(false);
  });

  it("a pending (deferred) step is not a completed touch", async () => {
    const db = fakeDb(
      [
        {
          run_id: RUN,
          step_type: "send_sms",
          status: "pending",
          result: { deferred_until: "2026-11-25T14:00:00.000Z", reason: "first_touch_window" }
        }
      ],
      []
    );
    expect(await runHasFirstTouch(db, RUN, "send_sms")).toBe(false);
  });

  it("an sms_outbound_log row proves a text went out even with no done step row", async () => {
    const db = fakeDb([], [{ run_id: RUN, source: "ai_flow" }]);
    expect(await runHasFirstTouch(db, RUN, "send_sms")).toBe(true);
    expect(await runHasFirstTouch(db, RUN, "place_ai_call")).toBe(false);
  });

  it("only rows for this run count", async () => {
    const db = fakeDb(
      [{ run_id: "run-2", step_type: "send_sms", status: "done" }],
      [{ run_id: "run-2", source: "ai_flow" }]
    );
    expect(await runHasFirstTouch(db, RUN, "send_sms")).toBe(false);
  });

  it("fails safe (no touch) when a lookup errors", async () => {
    const db: FirstTouchSupabase = {
      from() {
        return {
          select() {
            return {
              eq() {
                return {
                  limit() {
                    return Promise.resolve({
                      data: null,
                      error: { message: "boom" }
                    });
                  }
                };
              }
            } as never;
          }
        };
      }
    };
    expect(await runHasFirstTouch(db, RUN, "send_sms")).toBe(false);
  });

  it("fails safe (no touch) when a lookup throws", async () => {
    const db: FirstTouchSupabase = {
      from() {
        return {
          select() {
            return {
              eq() {
                throw new Error("boom");
              }
            } as never;
          }
        };
      }
    };
    expect(await runHasFirstTouch(db, RUN, "send_sms")).toBe(false);
  });

  it("a step-query error object fails safe (no touch)", async () => {
    // Unlike the throw case above, this exercises the `stepErr` return:
    // the query chain works, but limit() reports an error.
    const db = errorDb("steps");
    expect(await runHasFirstTouch(db, RUN, "send_sms")).toBe(false);
    expect(await runHasFirstTouch(db, RUN, "place_ai_call")).toBe(false);
  });

  it("an sms-log query error object fails safe (no touch)", async () => {
    // The step query succeeds with no rows, so the sms lookup runs and
    // errors; the `smsErr` return keeps the gate on.
    const db = errorDb("sms");
    expect(await runHasFirstTouch(db, RUN, "send_sms")).toBe(false);
  });

  it("an owner_notify log row alone does not count: the gate still holds the lead's cold text", async () => {
    // The owner alert (notify_owner) logs a row for the run before the
    // lead's send_sms step runs. That row must not count as the lead's
    // first touch, or the 9-8 gate is skipped and the cold first text
    // goes out at 1 AM, the Kyle/Joanne bug this PR fixes. With no touch
    // found the gate holds the 11 PM cold text to 9 AM (pinned by the
    // 11 PM window test below).
    const db = fakeDb([], [{ run_id: RUN, source: "owner_notify" }]);
    expect(await runHasFirstTouch(db, RUN, "send_sms")).toBe(false);
  });

  it("an agent_offer log row alone does not count", async () => {
    const db = fakeDb([], [{ run_id: RUN, source: "agent_offer" }]);
    expect(await runHasFirstTouch(db, RUN, "send_sms")).toBe(false);
  });

  it("an ai_flow log row does count", async () => {
    const db = fakeDb([], [{ run_id: RUN, source: "ai_flow" }]);
    expect(await runHasFirstTouch(db, RUN, "send_sms")).toBe(true);
  });

  it("a done teammate send_sms step row does not count as the lead's first touch", async () => {
    // A done send_sms step to a teammate is staff traffic, not a touch
    // on the lead. The step row carries only step_index, so the caller
    // passes the lead-facing indexes from the flow definition; index 2
    // is not in the lead-facing set {0}.
    const db = fakeDb(
      [{ run_id: RUN, step_type: "send_sms", status: "done", step_index: 2 }],
      []
    );
    expect(await runHasFirstTouch(db, RUN, "send_sms", new Set([0]))).toBe(false);
  });

  it("a done lead send_sms step row does count", async () => {
    const db = fakeDb(
      [{ run_id: RUN, step_type: "send_sms", status: "done", step_index: 0 }],
      []
    );
    expect(await runHasFirstTouch(db, RUN, "send_sms", new Set([0]))).toBe(true);
  });

  it("a done send_sms step row without a step_index does not count", async () => {
    // A row that cannot be matched to a step definition cannot prove a
    // lead touch; the gate stays on rather than skipping on a guess.
    const db = fakeDb(
      [{ run_id: RUN, step_type: "send_sms", status: "done" }],
      []
    );
    expect(await runHasFirstTouch(db, RUN, "send_sms", new Set([0]))).toBe(false);
  });

  it("a teammate step before a lead step still finds the lead touch", async () => {
    // The lookup reads every done row, not just the first: a teammate
    // text at index 2 must not hide a lead text at index 0.
    const db = fakeDb(
      [
        { run_id: RUN, step_type: "send_sms", status: "done", step_index: 2 },
        { run_id: RUN, step_type: "send_sms", status: "done", step_index: 0 }
      ],
      []
    );
    expect(await runHasFirstTouch(db, RUN, "send_sms", new Set([0]))).toBe(true);
  });

  it("a done internal send_sms step plus an ai_flow log row to a teammate number does not count: the lead's first text is still gated", async () => {
    // sendSmsStep logs every send_sms step with source "ai_flow", internal
    // ones included (internalAgentSend), so the sms_outbound_log fallback
    // must not run once the step rows were consulted with the lead-facing
    // indexes: a flow that texts a teammate first and then the lead would
    // otherwise find the teammate's log row and skip the gate for the
    // lead's cold text.
    const db = fakeDb(
      [{ run_id: RUN, step_type: "send_sms", status: "done", step_index: 2 }],
      [{ run_id: RUN, source: "ai_flow", to_e164: "+15551234567" }]
    );
    expect(await runHasFirstTouch(db, RUN, "send_sms", new Set([0]))).toBe(false);
  });
});

describe("isLeadFacingSmsStep", () => {
  it("a plain send_sms to the lead is lead-facing", () => {
    expect(isLeadFacingSmsStep({ type: "send_sms" })).toBe(true);
  });

  it("a send_sms to a named teammate is not lead-facing", () => {
    expect(isLeadFacingSmsStep({ type: "send_sms", toAgentName: "Maya" })).toBe(false);
  });

  it("a send_sms to a dynamic teammate var is not lead-facing", () => {
    expect(isLeadFacingSmsStep({ type: "send_sms", toAgentNameVar: "agent_name" })).toBe(false);
  });

  it("a send_sms to an employee ref is not lead-facing", () => {
    expect(isLeadFacingSmsStep({ type: "send_sms", toRef: { source: "employee" } })).toBe(false);
  });

  it("a send_sms to a saved contact ref is lead-facing", () => {
    expect(isLeadFacingSmsStep({ type: "send_sms", toRef: { source: "contact" } })).toBe(true);
  });

  it("an owner-facing send_sms is not lead-facing", () => {
    expect(isLeadFacingSmsStep({ type: "send_sms", ownerFacing: true })).toBe(false);
  });

  it("a replyToGroup send_sms is lead-facing", () => {
    expect(isLeadFacingSmsStep({ type: "send_sms", replyToGroup: true })).toBe(true);
  });

  it("a non-sms step is not a lead-facing text", () => {
    expect(isLeadFacingSmsStep({ type: "place_ai_call" })).toBe(false);
    expect(isLeadFacingSmsStep({ type: "wait" })).toBe(false);
  });
});

describe("first_touch_window is a pre-send defer reason", () => {
  it("the reason constant is first_touch_window", () => {
    expect(FIRST_TOUCH_DEFER_REASON).toBe("first_touch_window");
  });

  it("PRE_SEND_DEFER_REASONS includes it, so a parked first touch does not read as sent", () => {
    expect(PRE_SEND_DEFER_REASONS).toContain("first_touch_window");
    expect(isPreSendDeferReason("first_touch_window")).toBe(true);
  });
});

describe("firstTouchGateApplies (cold-outreach scoping)", () => {
  // Nov 25, 2026 is after DST ends (Nov 1), so Toronto and New York are
  // both EST (UTC-5). Local (h, m) on Nov 25 = UTC (h + 5, m); Date.UTC
  // normalizes an hour past 24 onto the next day. Same fixed clocks as the
  // Kyle/Joanne replays in tests/ai-flows-quiet-hours.test.ts.
  const TOR = "America/Toronto";
  const ET = "America/New_York";
  function torNov25(hour: number, minute: number): number {
    return Date.UTC(2026, 10, 25, hour + 5, minute, 0);
  }
  function etNov25(hour: number, minute: number): number {
    return Date.UTC(2026, 10, 25, hour + 5, minute, 0);
  }

  it("7 AM reminder sends now: a calendar trigger is exempt from the gate", () => {
    // A BA Fitness appointment reminder (or a KYP pre-call reminder) at
    // 7 AM is transactional, not cold outreach. The 9-8 window alone WOULD
    // defer it to 9 AM; the exemption is what lets it send now.
    expect(firstTouchGateApplies({ channel: "calendar" })).toBe(false);
    expect(firstTouchWindowDecision(etNov25(7, 0), ET)).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 25, 14, 0)
    });
  });

  it("9 PM inbound reply sends now: an sms trigger is exempt, and a trigger with no channel fails open", () => {
    // A reply to an inbound text at 9 PM must go out now. The 9-8 window
    // alone WOULD defer it to 9 AM tomorrow; the exemption is what lets it
    // send. The telnyx-sms-inbound hook stores no channel on the trigger
    // record, so a missing channel must fail open the same way.
    expect(firstTouchGateApplies({ channel: "sms" })).toBe(false);
    expect(firstTouchGateApplies({})).toBe(false);
    expect(firstTouchGateApplies(null)).toBe(false);
    expect(firstTouchGateApplies(undefined)).toBe(false);
    expect(firstTouchWindowDecision(etNov25(21, 0), ET)).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 26, 14, 0)
    });
  });

  it("11 PM new-lead intake text still defers: webhook and contact_created gate", () => {
    // New-lead intake is cold outreach, so the gate still applies: an
    // 11 PM first text holds to 9 AM tomorrow.
    expect(firstTouchGateApplies({ channel: "webhook" })).toBe(true);
    expect(firstTouchGateApplies({ channel: "contact_created" })).toBe(true);
    expect(firstTouchWindowDecision(etNov25(23, 0), ET)).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 26, 14, 0)
    });
  });

  it("Kyle/Joanne replays still pass: cold-outreach runs defer exactly as replayed", () => {
    // The replays pin firstTouchWindowDecision; this pins that the gate
    // still reaches that decision for a cold-outreach trigger.
    expect(firstTouchGateApplies({ channel: "webhook" })).toBe(true);
    expect(firstTouchWindowDecision(torNov25(1, 22), TOR)).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 25, 14, 0)
    });
    expect(firstTouchWindowDecision(etNov25(22, 34), ET)).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 26, 14, 0)
    });
  });

  it("every other trigger type is exempt, and an unclassifiable channel fails open", () => {
    // Inbound replies, booking/reminder flows, manual runs, schedule
    // sweeps, birthday greetings, and contact-event follow-ups are not
    // cold outreach. An unknown channel cannot be classified as cold
    // outreach, so it fails open too.
    for (const channel of [
      "email",
      "tenant_email",
      "inbound_call_completed",
      "voice",
      "manual",
      "schedule",
      "birthday",
      "tag_changed",
      "owner_assigned"
    ]) {
      expect(firstTouchGateApplies({ channel })).toBe(false);
    }
    expect(firstTouchGateApplies({ channel: "not_a_trigger" })).toBe(false);
    expect(firstTouchGateApplies({ channel: 7 })).toBe(false);
    expect(firstTouchGateApplies({ channel: null })).toBe(false);
  });
});

describe("first touch uses the contact zone, not the business zone", () => {
  it("805 lead, Phoenix business, 7:20 AM Pacific holds until 9 AM Pacific", () => {
    // Jan 15, 2026 is standard time: Pacific is PST (UTC-8) while Phoenix
    // stays MST (UTC-7), so the two clocks differ by an hour and the test
    // can tell which zone the gate read. In summer the offsets coincide
    // and the two zones would resume at the same instant.
    const now = Date.UTC(2026, 0, 15, 15, 20); // 7:20 AM PST
    // The lead has no stored zone and no address: the 805 area code alone
    // infers the Pacific clock.
    const inference = inferContactTimezone({
      storedZone: null,
      storedSource: null,
      address: null,
      phone: "+18055550123"
    });
    expect(inference).toEqual({
      kind: "unique",
      zone: "America/Los_Angeles",
      source: "area_code",
      persist: { zone: "America/Los_Angeles", source: "area_code" }
    });
    if (inference.kind !== "unique") throw new Error("expected a unique inference");
    // The recipient resolution prefers the contact zone over the business
    // zone: the claim-start inference sets scope.contactTimezone, and the
    // first-touch gate reads that same zone.
    const zone = resolveRecipientZone({
      vars: {},
      contactTimezone: inference.zone,
      businessTimezone: "America/Phoenix"
    });
    expect(zone).toBe("America/Los_Angeles");
    // 7:20 AM Pacific is before 9 AM Pacific, so the first text holds
    // until 9 AM Pacific (17:00 UTC).
    expect(firstTouchWindowDecision(now, zone)).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 0, 15, 17, 0)
    });
    // The business clock would have resumed an hour earlier: 7:20 AM
    // Pacific is 8:20 AM Phoenix, before 9 AM Phoenix, so a gate reading
    // the business zone would resume at 9 AM Phoenix (16:00 UTC), which
    // is 8 AM Pacific. The contact zone is what holds the text to 9 AM
    // Pacific.
    expect(firstTouchWindowDecision(now, "America/Phoenix")).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 0, 15, 16, 0)
    });
  });
});

describe("runStep first-touch gate wiring", () => {
  it("the worker gates the first send_sms / place_ai_call on the 9-8 default", () => {
    const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");
    expect(worker).toContain("runHasFirstTouch");
    expect(worker).toContain("firstTouchWindowDecision");
    // The worker defers with the FIRST_TOUCH_DEFER_REASON constant (defined
    // as "first_touch_window" in quiet_hours.ts); the literal is pinned by
    // the reason-constant test above, not by the worker source.
    expect(worker).toContain("FIRST_TOUCH_DEFER_REASON");
    // The gate lives in runStep, after the flow time-window gate, so a step
    // that would skip anyway never parks the run and the flow window still
    // applies first.
    const runStep = worker.indexOf("async function runStep(");
    expect(runStep).toBeGreaterThan(-1);
    const gate = worker.indexOf("runHasFirstTouch(supabase, run.id", runStep);
    expect(gate).toBeGreaterThan(-1);
    const flowWindow = worker.indexOf("scope.timeWindow &&", runStep);
    expect(flowWindow).toBeGreaterThan(-1);
    expect(flowWindow).toBeLessThan(gate);
    // The gate is scoped to cold outreach: the worker asks
    // firstTouchGateApplies about the run trigger before it ever looks at
    // the window, so inbound replies and booking/reminder flows skip it.
    expect(worker).toContain("firstTouchGateApplies");
    const classifier = worker.indexOf("firstTouchGateApplies(scope.trigger", runStep);
    expect(classifier).toBeGreaterThan(-1);
    expect(classifier).toBeLessThan(gate);
    // The gate reads the lead's resolved clock, not the business clock:
    // resolveRecipientZone with no explicit zone, so the contact zone the
    // claim-start inference set (area code or address) wins over the
    // location and business zones. A Phoenix business with an 805 lead
    // holds the first text to 9 AM Pacific, not 9 AM Phoenix.
    expect(worker).toContain("const zone = resolveRecipientZone(scope);");
  });

  it("owner/staff alerts and internal teammate texts are exempt from the gate", () => {
    const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");
    const runStep = worker.indexOf("async function runStep(");
    const gate = worker.indexOf("runHasFirstTouch(supabase, run.id", runStep);
    // Wide enough to reach the gate's outer if (step.type checks) past
    // the step-window (including its windows list) and stand-aside lines
    // between it and the lookup.
    const block = worker.slice(gate - 4600, gate + 500);
    // Only send_sms and place_ai_call reach the gate; notify_owner and
    // notify_lead_owner never do.
    expect(block).toContain('step.type === "send_sms"');
    expect(block).toContain('step.type === "place_ai_call"');
    expect(block).not.toContain("notify_owner");
    // Internal sends (named/dynamic teammate, employee ref, owner-facing)
    // skip the gate.
    expect(block).toContain("toAgentName");
    expect(block).toContain("ownerFacing");
  });

  it("the gate counts only lead-facing send_sms steps as a first touch", () => {
    const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");
    // The worker passes the run's lead-facing send_sms step indexes (from
    // the flow definition) into the lookup, so a done teammate text does
    // not consume the lead's first text.
    expect(worker).toContain(
      "runHasFirstTouch(supabase, run.id, step.type, scope.leadFacingSmsStepIndexes)"
    );
    expect(worker).toContain("isLeadFacingSmsStep");
    // The flat list holds entries ({ step, branchPath }), so the helper
    // takes the entry's step, not the entry itself.
    expect(worker).toContain("isLeadFacingSmsStep(s.step)");
    // executeRun computes the set once from the flattened steps, before
    // the step loop runs.
    const flat = worker.indexOf("flattenSteps(def.steps)");
    expect(flat).toBeGreaterThan(-1);
    const set = worker.indexOf("leadFacingSmsStepIndexes", flat);
    expect(set).toBeGreaterThan(-1);
  });

  it("the place_ai_call stand-aside check and the first-touch step window use the call window's own resolution", () => {
    // The call's own window enforcement resolves with
    // resolveCallWindowZone (the Nov 23 rule: the contact's own zone wins
    // over a zone typed into the step). The stand-aside check and the
    // first-touch gate must use the same resolution, or a window like
    // 20:30-22:00 America/Phoenix with a lead in Eastern ping-pongs: the
    // stand-aside check reads it in Phoenix while the gate reads it in
    // Eastern. The first-touch decision takes the step window's resolved
    // zone (window in its own zone, 9-8 default in the lead's zone).
    const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");
    const runStep = worker.indexOf("async function runStep(");
    expect(runStep).toBeGreaterThan(-1);
    const gate = worker.indexOf("runHasFirstTouch(supabase, run.id", runStep);
    expect(gate).toBeGreaterThan(-1);
    const block = worker.slice(gate - 3600, gate + 500);
    // The place_ai_call stand-aside check resolves the call window with
    // the contact zone winning, not the typed zone.
    expect(block).toContain("resolveCallWindowZone(scope, step.callWindow.timezone)");
    // The first-touch decision receives the step window's resolved zone.
    expect(block).toContain("stepWindowZone");
    expect(block).toContain("firstTouchWindowDecision(Date.now(), zone, stepWindow, stepWindowZone)");
    // The step window's own zone keeps the plain resolution (typed zone
    // wins, matching the planner's quiet-hours resolution); the send_sms
    // stand-aside passes the lock flag too (pinned by the test below).
    expect(block).toContain("resolveRecipientZone(scope, step.quietHours.timezone)");
  });

  it("a 701 webhook send defers on sms_quiet_hours at a fixed 02:21 Chicago instant", () => {
    // The Dec 3 Worker Integration failure (job 144110368480): at 08:21 UTC
    // (02:21 Chicago, 01:21 Denver, 03:21 New York) a 701 webhook send with
    // a Chicago-centered 01:00-03:00 quiet window parked on
    // first_touch_window instead of deferring on sms_quiet_hours. The
    // stand-aside read the window on the business clock (New York, 03:21,
    // past the 03:00 resume) instead of the multi-zone intersection.
    const nowMs = Date.parse("2026-12-03T08:21:00Z");
    const window = { noSendAfter: "01:00", resumeAt: "03:00" };
    // The multi-zone intersection defers: Chicago 02:21 is inside 01:00-03:00.
    expect(
      smsQuietDecision(nowMs, {
        timezone: "America/New_York",
        ...window,
        candidateTimezones: ["America/Chicago", "America/Denver"]
      }).allowed
    ).toBe(false);
    // Without candidates the business clock alone allows: New York 03:21 is
    // past the 03:00 resume, so the old stand-aside let the run through to
    // the first-touch gate.
    expect(
      smsQuietDecision(nowMs, { timezone: "America/New_York", ...window }).allowed
    ).toBe(true);
    // And first-touch would then park it: New York 03:21 is outside 9-8.
    expect(firstTouchWindowDecision(nowMs, "America/New_York").allowed).toBe(false);
  });

  it("the place_ai_call first-touch step window carries the call window's windows list", () => {
    // The first-touch decision must read the same effective window set the
    // step's own gate enforces: with a list present, the legacy pair alone
    // lets the gates disagree (or defer past each other). The worker hands
    // the list through in the step window it builds for place_ai_call.
    const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");
    const runStep = worker.indexOf("async function runStep(");
    expect(runStep).toBeGreaterThan(-1);
    const stepWindowAt = worker.indexOf("const stepWindow =", runStep);
    expect(stepWindowAt).toBeGreaterThan(-1);
    const block = worker.slice(stepWindowAt, stepWindowAt + 800);
    expect(block).toContain("windows: step.callWindow.windows");
  });

  it("the send_sms stand-aside passes the multi-zone candidates, like the approval gate", () => {
    // The stand-aside must agree with the send-time gate for split area
    // codes: it passes candidateTimezones (and the lock flag) into
    // smsQuietDecision, the same way the approval-gate offer does, so a
    // 701 webhook send defers on sms_quiet_hours instead of parking on
    // first_touch_window.
    const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");
    const runStep = worker.indexOf("async function runStep(");
    expect(runStep).toBeGreaterThan(-1);
    const gate = worker.indexOf("runHasFirstTouch(supabase, run.id", runStep);
    expect(gate).toBeGreaterThan(-1);
    const block = worker.slice(gate - 2600, gate + 500);
    expect(block).toContain("candidateTimezones:");
    expect(block).toContain("step.quietHours.lockTimezone === true");
    expect(block).toContain("scope.contactTimezoneCandidates");
  });
});
