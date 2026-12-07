/**
 * Source pins for the customer-called diversion
 * (divertCustomerCalledRun + maybeDivertCustomerCalledRun + the run-level
 * gate in supabase/functions/ai-flow-worker/index.ts).
 *
 * The bug these pin: Gail Schuler called in Nov 17 2026 mid-run. The wait
 * resolved with the `customer_called` sentinel and classify pre-resolved
 * the intent to it, but her r1 gate only branches on intent == "declined",
 * so the sentinel fell to else, the owner alert was skipped, and the "your
 * intro call is still open" sales text went out two hours after her call.
 *
 * The branch hook alone could not see the rest: a notEquals / contains arm
 * MATCHES the sentinel (it is not "declined"), and a send guarded only by
 * `when` (live flow 4ad64fd1's s_text_mountain_last, `intent_2 notEquals
 * declined`) never passes through a branch at all. The run-level gate
 * (stamped __customer_called_at + first lead-facing step) covers those;
 * both triggers share divertCustomerCalledRun.
 *
 * The worker is Deno-side and outside `npx tsc --noEmit` and the vitest
 * coverage gate, so these pins are the CI guard for the structural claims,
 * matching the style of tests/ai-flows-broadcast-owner-recheck.test.ts.
 * The trigger decisions themselves (customerCalledBranchVars,
 * flowHandlesCustomerCalled, isCustomerCalledRun) are pure _shared
 * helpers with their own unit tests in tests/customer-called.test.ts.
 * The end-to-end behavior (no nudge goes out) is pinned by
 * tests/worker-integration/customer-called-diversion.itest.ts.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");

/** divertCustomerCalledRun's body, sliced off the next function. */
const coreStart = worker.indexOf("async function divertCustomerCalledRun");
const coreEnd = worker.indexOf("\nasync function ", coreStart + 1);
const core = worker.slice(coreStart, coreEnd);

/** maybeDivertCustomerCalledRun's body, sliced off the next function. */
const hookStart = worker.indexOf("async function maybeDivertCustomerCalledRun");
const hookEnd = worker.indexOf("\nasync function ", hookStart + 1);
const hook = worker.slice(hookStart, hookEnd);

/** The loop hook: the call site inside executeRun (not the definition). */
const hookCall = worker.indexOf("await maybeDivertCustomerCalledRun(");

/** The run-level gate: the divertCustomerCalledRun call inside executeRun. */
const gateCall = worker.indexOf("await divertCustomerCalledRun(");

describe("customer-called diversion: branch hook", () => {
  it("runs after a branch step records, only for branch steps, never in test mode", () => {
    expect(hookStart).toBeGreaterThan(-1);
    expect(hookCall).toBeGreaterThan(-1);
    expect(hookCall).not.toBe(hookStart + "async function maybeDivertCustomerCalledRun".length);
    const hookSlice = worker.slice(hookCall - 1000, hookCall);
    expect(hookSlice).toContain('step.type === "branch"');
    expect(hookSlice).toContain("!scope.testMode");
    // The branch step's own recordStep lands first, so its row reads done
    // even when the diversion then completes the run.
    expect(hookSlice).toContain(
      `await recordStep(
      supabase,
      run,
      index,
      step,
      outcome.skipped ? "skipped" : "done",
      await mergeDebugMax(supabase, run, scope, index, outcome.result)
    );`
    );
    // A diverted run returns from executeRun: nothing after the gate runs.
    const afterHook = worker.slice(hookCall, hookCall + 600);
    expect(afterHook).toContain("return;");
  });

  it("only fires when the branch chose else and a var it reads holds the sentinel", () => {
    expect(hook).toContain('scope.vars[branchChoiceVar(step.id)] !== BRANCH_ELSE_ARM');
    expect(hook).toContain("customerCalledBranchVars(step, scope.vars)");
    expect(hook).toContain("if (sentinelVars.length === 0) return false;");
    // The branch hook shares the core (it does not duplicate the alert).
    expect(hook).toContain("return divertCustomerCalledRun(");
    expect(hook).toContain("recordCurrentAsSkipped: false");
  });

  it("stays out of flows that are not lead follow-up (P1 scope)", () => {
    expect(hook).toContain("flowIsLeadFollowUp(scope.definition)");
  });

  it("stays out of flows that author their own customer_called handling (round 6)", () => {
    // A declined-only gate ahead of a later customer_called arm must not
    // end the run at the first gate: the run-level gate already stays out
    // of such flows (flowHandlesCalled), and this hook must match it, or
    // the author's handler never runs.
    expect(hook).toContain("flowHandlesCustomerCalled(scope.definition)");
    expect(hook).toContain("if (scope.definition && flowHandlesCustomerCalled(scope.definition)) return false;");
  });
});

describe("customer-called diversion: run-level gate", () => {
  it("stands before runStep, on the stamped var, for lead-facing steps only", () => {
    expect(gateCall).toBeGreaterThan(-1);
    const gateSlice = worker.slice(gateCall - 1500, gateCall);
    expect(gateSlice).toContain("isCustomerCalledRun(scope.vars)");
    expect(gateSlice).toContain("isLeadFacingStep(supabase, run, step, scope)");
    // A diverted run returns from executeRun before runStep ever runs.
    const afterGate = worker.slice(gateCall, gateCall + 800);
    expect(afterGate).toContain("return;");
    // The gate fires before runStep, not after it.
    const runStepCall = worker.indexOf("await runStep(supabase, run, step, index, scope, approval, routing);");
    expect(gateCall).toBeLessThan(runStepCall);
  });

  it("stays out of flows that author their own customer_called handling, and of test runs", () => {
    const gateSlice = worker.slice(gateCall - 1500, gateCall);
    expect(gateSlice).toContain("!flowHandlesCalled");
    expect(gateSlice).toContain("!scope.testMode");
  });

  it("stays out of flows that are not lead follow-up (P1 scope)", () => {
    const gateSlice = worker.slice(gateCall - 1500, gateCall);
    expect(gateSlice).toContain("flowIsLeadFollowUp(def)");
  });

  it("records the never-run step as skipped, unlike the branch hook", () => {
    const gateSlice = worker.slice(gateCall, gateCall + 800);
    expect(gateSlice).toContain("recordCurrentAsSkipped: true");
    expect(core).toContain("const firstSkipped = opts.recordCurrentAsSkipped ? index : index + 1;");
  });

  it("the gate's lead-facing check covers sends to the lead, calls, and waits", () => {
    const fnStart = worker.indexOf("async function isLeadFacingStep");
    expect(fnStart).toBeGreaterThan(-1);
    const fnEnd = worker.indexOf("\nasync function ", fnStart + 1);
    const fn = worker.slice(fnStart, fnEnd);
    expect(fn).toContain('case "place_ai_call":');
    expect(fn).toContain('case "wait_for_reply":');
    expect(fn).toContain('case "send_sms":');
    expect(fn).toContain('case "send_email":');
    // The send is lead-facing only when the resolved recipient IS the
    // lead: an owner alert down the send_sms path must pass through.
    expect(fn).toContain("leadPhoneFromVars(scope.vars)");
    expect(fn).toContain("normalizeE164(to)");
    // D1: the lead's number is read from the extracted lead_phone var
    // and the __customer_called_from stamp. The trigger sender counts
    // only when the flow does not deal in lead phones: a partner-fed
    // flow's trigger.from is the partner's line (the Danfar/HomeLight
    // lesson, same rule as ownershipLeadPhone), and a send to it is not
    // a send to the lead. The number the run is waiting on is
    // deliberately not added: a wait parked on the lead is already
    // covered by the extracted lead phone and the stamp, and a wait
    // parked on a partner's line must not make a send to that line
    // lead-facing.
    expect(fn).toContain("CUSTOMER_CALLED_FROM_VAR");
    expect(fn).toContain("scope.trigger.from");
    expect(fn).toContain("scope.dealsInLeadPhone");
    expect(fn).not.toContain("waiting_reply");
  });

  it("isLeadEmail counts trigger.from only when the flow does not deal in lead phones (round 6)", () => {
    // The phone side already guards trigger.from with dealsInLeadPhone;
    // the email side did not, so on a partner-fed email flow a stamped
    // run ended on an email to the partner. trigger.contact_email and
    // the lead-email vars always count. The rule lives in the module
    // helper isLeadEmailAddress (extracted so send steps can gate
    // lead-facing mail on the do-not-contact flag or tag); the closure
    // inside isLeadFacingStep delegates to it.
    const helperStart = worker.indexOf("function isLeadEmailAddress(");
    expect(helperStart).toBeGreaterThan(-1);
    const helperEnd = worker.indexOf("\nasync function isLeadFacingStep", helperStart);
    const helper = worker.slice(helperStart, helperEnd);
    expect(helper).toContain("scope.dealsInLeadPhone === true");
    expect(helper).toContain('["contact_email"]');
    expect(helper).toContain('["contact_email", "from"]');
    expect(helper).toContain("LEAD_EMAIL_KEYS");
    expect(helper).toContain('"contact_email"');
    const fnStart = worker.indexOf("async function isLeadFacingStep");
    expect(fnStart).toBeGreaterThan(-1);
    const fnEnd = worker.indexOf("\nasync function ", fnStart + 1);
    const fn = worker.slice(fnStart, fnEnd);
    expect(fn).toContain(
      "const isLeadEmail = (to: string): boolean => isLeadEmailAddress(scope, to);"
    );
  });

  it("share_document is lead-facing on its own recipient (D3)", () => {
    const fnStart = worker.indexOf("async function isLeadFacingStep");
    expect(fnStart).toBeGreaterThan(-1);
    const fnEnd = worker.indexOf("\nasync function ", fnStart + 1);
    const fn = worker.slice(fnStart, fnEnd);
    expect(fn).toContain('case "share_document":');
    // The minted link reaches the lead by SMS or email, so the same
    // positively-the-lead rule applies on the step's own `to`, resolved
    // by channel: a phone for via "sms" (the default), an email for via
    // "email".
    expect(fn).toContain('step.via === "email" ? isLeadEmail(to) : isLeadPhone(to)');
  });
});

describe("customer-called diversion: shared core", () => {
  it("alerts the owner through notify_owner with the customer_called token", () => {
    // The token is what prepareOwnerAlertMessage substitutes with the call
    // summary (or the caller's words); the raw token must never reach the
    // owner, and the guard is the last-mile backstop, not the plan.
    expect(coreStart).toBeGreaterThan(-1);
    expect(core).toContain("await notifyOwnerStep(supabase, run, index, {");
    expect(core).toContain('kind: "notify_owner"');
    expect(core).toContain("customer_called");
  });

  it("alerts once per run, then completes it without further lead texts", () => {
    expect(core).toContain("CUSTOMER_CALLED_OWNER_ALERTED_VAR");
    expect(core).toContain("CUSTOMER_CALLED_RUN_SKIP");
    expect(core).toContain('status: "done"');
    expect(core).toContain("current_step: flat.length");
  });

  it("parks (never completes) while the call summary is still being written", () => {
    expect(core).toContain('if (outcome?.kind === "defer")');
    expect(core).toContain('status: "queued"');
    expect(core).toContain("earliest_claim_at: resumeIso");
    // The alert marker is stamped only after a sent alert, so a parked
    // retry still pages the owner instead of completing silently.
    const deferBlock = core.slice(
      core.indexOf('if (outcome?.kind === "defer")'),
      core.indexOf('scope.vars[CUSTOMER_CALLED_OWNER_ALERTED_VAR] = "1";')
    );
    expect(deferBlock).not.toContain("CUSTOMER_CALLED_OWNER_ALERTED_VAR");
    expect(core).toContain('scope.vars[CUSTOMER_CALLED_OWNER_ALERTED_VAR] = "1";');
  });

  it("falls back to a system_logs row when the owner alert itself fails", () => {
    // The notify ladder already tried SMS, the alpha sender, and email;
    // a throw means even the email post failed. The diversion still
    // completes the run (stopping the texts wins), but the loss is
    // recorded on the dashboard leg, not only in the edge logs.
    expect(core).toContain("ai_flow_customer_called_owner_alert_failed");
    expect(core).toContain('event: "ai_flow_customer_called_owner_alert_failed"');
    expect(core).toContain('status: "done"');
  });

  it("a notified:null owner alert is recorded like a throw, except a cooldown skip (D4)", () => {
    // notify_owner returns ok with { notified: null } when there is no
    // forwarding number and the email post failed, or when no messaging
    // profile resolved. Without the row the diversion would stamp the
    // run alerted and the owner would never know the alert never landed.
    // A cooldown skip is not a failure: an alert already went out
    // inside the window, so the owner was reached.
    expect(core).toContain("recordOwnerAlertFailed");
    expect(core).toContain('(outcome.result?.notified as unknown) == null');
    expect(core).toContain('outcome.result?.skipped !== "cooldown"');
  });
});
