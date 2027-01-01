/**
 * Source pins for the wait-sequence lead hold in the ai-flow worker
 * (Item E round 2).
 *
 * The bug these pin: round 1 parked the whole run for 5 days after a
 * substantive reply to a wait_for_reply sequence, so every authored step
 * after the wait waited too. An HQ Demo/Webchat reply alert
 * (notify_owner) landed 5 days late, and a KYP closing
 * update_contact/goal slipped 5 days even though its gated no_reply
 * sends were skipped by their own when-gates.
 *
 * Round 2 stamps a distinct hold var without pushing earliest_claim_at
 * (tests/ai-flows-response-pause.test.ts) and the worker reparks the run
 * right before a lead-facing send reached before the hold ends. The
 * hold decision itself is the pure waitSequenceLeadHoldUntilMs helper
 * with its own unit walks; the worker is Deno-side and outside the
 * vitest coverage gate, so these pins are the CI guard for the wiring,
 * matching tests/ai-flows-customer-called-diversion.test.ts.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");

/** The hold gate inside executeRun, sliced to the runStep call after it. */
const gateStart = worker.indexOf("Wait-sequence lead hold (Item E round 2)");
const gateEnd = worker.indexOf("outcome = await runStep(", gateStart);
const gate = worker.slice(gateStart, gateEnd);

describe("wait-sequence lead hold: worker gate", () => {
  it("exists and sits immediately before runStep, after the customer-called gate", () => {
    expect(gateStart).toBeGreaterThan(-1);
    expect(gateEnd).toBeGreaterThan(gateStart);
    // The customer-called diversion (owner alert included) runs first:
    // internal work never waits out the hold.
    const customerCalledGate = worker.indexOf("await divertCustomerCalledRun(");
    expect(customerCalledGate).toBeGreaterThan(-1);
    expect(customerCalledGate).toBeLessThan(gateStart);
    // Nothing between the hold gate and runStep but the outcome decl, so
    // a held step resumes through every pre-send gate on the next claim.
    expect(gate).toContain("let outcome: StepOutcome;");
  });

  it("holds only in a live pause, only hold step types, only when the when-gate is met", () => {
    expect(gate).toContain("!scope.testMode");
    expect(gate).toContain("readWaitSequencePauseMs(scope.vars) > Date.now()");
    expect(gate).toContain("WAIT_SEQUENCE_HOLD_STEP_TYPES.has(step.type)");
    // A send skipped by its own when-gate holds nothing: the gate checks
    // the condition before deciding, and runStep records the skip.
    expect(gate).toContain("(!step.when || evaluateStepCondition(step.when, scope))");
    expect(gate).toContain("waitSequenceLeadHoldUntilMs(scope.vars, {");
    expect(gate).toContain("const leadFacing = await isLeadFacingStep(supabase, run, step, scope);");
  });

  it("reparks right before the held step until the hold end, attempt given back", () => {
    expect(gate).toContain('reason: "wait_sequence_reply_pause"');
    expect(gate).toContain("scope.vars[WAIT_SEQUENCE_HOLD_VAR] = String(holdUntilMs);");
    expect(gate).toContain("stampResumeMarker(index);");
    expect(gate).toContain('status: "queued"');
    expect(gate).toContain("current_step: index");
    expect(gate).toContain("earliest_claim_at: resumeIso");
    expect(gate).toContain("claimed_at: null");
    expect(gate).toContain("attempt_count: Math.max(0, run.attempt_count - 1)");
    // A lost park (owner stopped the run) logs and returns, never sends.
    expect(gate).toContain("await stoppedMidExecutionLog(supabase, run, index);");
    expect(gate).toContain("ai_flow_run_held_wait_sequence_pause");
  });

  it("clears the hold marker on every claim so a later park carries no stale marker", () => {
    const clear = worker.indexOf("delete scope.vars[WAIT_SEQUENCE_HOLD_VAR];");
    expect(clear).toBeGreaterThan(-1);
    // Cleared where the scope is built, before the step loop, so the
    // first context persist of the claim drops it from the row.
    expect(clear).toBeLessThan(worker.indexOf("while (index < flat.length)"));
  });

  it("counts a send to the stamped replier as lead-facing, cc/bcc included", () => {
    // The stamp names the lead even when lead_phone / lead_email were
    // never extracted, so a nudge addressed straight to the replier
    // cannot slip the hold.
    expect(worker).toContain("addLeadPhone(scope.vars[WAIT_SEQUENCE_PAUSE_LEAD_VAR]);");
    expect(worker).toContain("const stampedLead = vars[WAIT_SEQUENCE_PAUSE_LEAD_VAR];");
    expect(worker).toContain("for (const copy of [...(step.cc ?? []), ...(step.bcc ?? [])])");
  });
});

describe("wait-sequence lead hold: claimed-run backstop (round 3)", () => {
  it("re-reads the latest substantive reply before a lead-facing send, stamped or not", () => {
    // The stamp can lose its race to a claim, and a reply can arrive
    // while the run executes. The gate must not key on the stamped var
    // alone: an eligible flow re-reads the lead's latest substantive
    // reply right before the send and holds inside the 5 day window.
    expect(gate).toContain("isWaitSequenceHoldFlow(def)");
    expect(gate).toContain("followUpWaitSequenceReplyHold(");
    expect(gate).not.toContain("readWaitSequencePauseMs(scope.vars) > Date.now() &&");
  });

  it("stamps the backstop hold on the run so the cadence step and extensions see it", () => {
    expect(gate).toContain("scope.vars[WAIT_SEQUENCE_PAUSE_VAR] = String(holdUntilMs);");
    expect(gate).toContain("writeResponsePauseTrigger(scope.vars, backstop.channel, backstop.id);");
  });

  it("the cadence step honors the wait-sequence var instead of ending on the opening reply", () => {
    expect(worker).toContain("cadenceRecordedPause(scope.vars, pauseDays)");
    expect(worker).toContain("Math.max(prior.anchorMs, recordedPause.replyCutoffMs)");
  });
});
