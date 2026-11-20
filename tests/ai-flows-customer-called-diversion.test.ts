/**
 * Source pins for the customer-called branch diversion
 * (maybeDivertCustomerCalledRun in supabase/functions/ai-flow-worker/index.ts).
 *
 * The bug these pin: Gail Schuler called in Nov 17 2026 mid-run. The wait
 * resolved with the `customer_called` sentinel and classify pre-resolved
 * the intent to it, but her r1 gate only branches on intent == "declined",
 * so the sentinel fell to else, the owner alert was skipped, and the "your
 * intro call is still open" sales text went out two hours after her call.
 *
 * The worker is Deno-side and outside `npx tsc --noEmit` and the vitest
 * coverage gate, so these pins are the CI guard for the structural claims,
 * matching the style of tests/ai-flows-broadcast-owner-recheck.test.ts.
 * The trigger decision itself (customerCalledBranchVars) is a pure _shared
 * helper with its own unit tests in tests/customer-called.test.ts.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");

/** maybeDivertCustomerCalledRun's body, sliced off the next function. */
const fnStart = worker.indexOf("async function maybeDivertCustomerCalledRun");
const fnEnd = worker.indexOf("\nasync function ", fnStart + 1);
const fn = worker.slice(fnStart, fnEnd);

/** The loop hook: the call site inside executeRun (not the definition). */
const hookCall = worker.indexOf("await maybeDivertCustomerCalledRun(");

describe("customer-called diversion: loop hook", () => {
  it("runs after a branch step records, only for branch steps, never in test mode", () => {
    expect(fnStart).toBeGreaterThan(-1);
    expect(hookCall).toBeGreaterThan(-1);
    expect(hookCall).not.toBe(fnStart + "async function maybeDivertCustomerCalledRun".length);
    const hookSlice = worker.slice(hookCall - 1000, hookCall);
    expect(hookSlice).toContain('step.type === "branch"');
    expect(hookSlice).toContain("!scope.testMode");
    // The branch step's own recordStep lands first, so its row reads done
    // even when the diversion then completes the run.
    expect(hookSlice).toContain(
      'await recordStep(supabase, run, index, step, outcome.skipped ? "skipped" : "done", outcome.result);'
    );
    // A diverted run returns from executeRun: nothing after the gate runs.
    const afterHook = worker.slice(hookCall, hookCall + 600);
    expect(afterHook).toContain("return;");
  });
});

describe("customer-called diversion: trigger", () => {
  it("only fires when the branch chose else and a var it reads holds the sentinel", () => {
    expect(fn).toContain('scope.vars[branchChoiceVar(step.id)] !== BRANCH_ELSE_ARM');
    expect(fn).toContain("customerCalledBranchVars(step, scope.vars)");
    expect(fn).toContain("if (sentinelVars.length === 0) return false;");
  });

  it("alerts the owner through notify_owner with the customer_called token", () => {
    // The token is what prepareOwnerAlertMessage substitutes with the call
    // summary (or the caller's words); the raw token must never reach the
    // owner, and the guard is the last-mile backstop, not the plan.
    expect(fn).toContain("await notifyOwnerStep(supabase, run, index, {");
    expect(fn).toContain('kind: "notify_owner"');
    expect(fn).toContain("customer_called");
  });

  it("alerts once per run, then completes it without further lead texts", () => {
    expect(fn).toContain("CUSTOMER_CALLED_OWNER_ALERTED_VAR");
    expect(fn).toContain("CUSTOMER_CALLED_RUN_SKIP");
    expect(fn).toContain('status: "done"');
    expect(fn).toContain("current_step: flat.length");
  });

  it("parks (never completes) while the call summary is still being written", () => {
    expect(fn).toContain('if (outcome?.kind === "defer")');
    expect(fn).toContain('status: "queued"');
    expect(fn).toContain("earliest_claim_at: resumeIso");
    // The alert marker is stamped only after a sent alert, so a parked
    // retry still pages the owner instead of completing silently.
    const deferBlock = fn.slice(
      fn.indexOf('if (outcome?.kind === "defer")'),
      fn.indexOf('scope.vars[CUSTOMER_CALLED_OWNER_ALERTED_VAR] = "1";')
    );
    expect(deferBlock).not.toContain("CUSTOMER_CALLED_OWNER_ALERTED_VAR");
    expect(fn).toContain('scope.vars[CUSTOMER_CALLED_OWNER_ALERTED_VAR] = "1";');
  });
});
