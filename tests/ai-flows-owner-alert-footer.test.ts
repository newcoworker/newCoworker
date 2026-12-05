/**
 * Source pins for the owner-alert footer fix in sendSmsStep
 * (supabase/functions/ai-flow-worker/index.ts).
 *
 * The bug these pin: Brittnee Smith's owner alert ("New clinic lead added:
 * Brittnee Smith - Weight Loss Champion", Nov 17 2026) went to the owner's
 * number +12185550101 down the lead-facing send_sms path and came back
 * with "Reply STOP to opt out." because it was the first send in that
 * thread. The footer belongs on a consumer's first SMS.
 *
 * The NCPO #2290 rework INVERTED the rule: the old wiring skipped the
 * footer for any number that merely was not the lead
 * (`!isLeadSmsRecipient(...)`), which let a non-lead consumer number (a
 * partner text, a referral-service number) go out footerless. The footer
 * is now skipped ONLY for a recipient positively known to be internal:
 * the step's explicit owner-facing flag, or a number in the owner's own
 * tables (forward cell, notification phone, business phone). A lookup
 * failure fails closed toward the footer. Roster/agent recipients never
 * reach the guard (internalAgentSend skips it entirely).
 *
 * The worker is Deno-side and outside `npx tsc --noEmit` and the vitest
 * coverage gate, so these pins are the CI guard for the structural claims,
 * matching the style of tests/ai-flows-broadcast-owner-recheck.test.ts.
 * The guard's skipFooter option has its own unit tests in
 * tests/sms-outbound-guard.test.ts, and the end-to-end footer scope is
 * pinned by tests/worker-integration/sms-footer-scope.itest.ts.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");

/** sendSmsStep's body, sliced off the next function. */
const fnStart = worker.indexOf("async function sendSmsStep");
const fnEnd = worker.indexOf("\nasync function ", fnStart + 1);
const fn = worker.slice(fnStart, fnEnd);

describe("owner-alert footer: sendSmsStep wiring", () => {
  it("skips the footer only for a positively-internal recipient", () => {
    expect(fnStart).toBeGreaterThan(-1);
    // The step's explicit owner-facing flag, or a number in the owner's
    // own tables. No "not the lead" shortcut remains anywhere in the
    // function: a non-lead consumer number must keep the footer.
    expect(fn).toContain("const ownerCheck = await isBusinessOwnerPhone(supabase, run.business_id, toE164);");
    expect(fn).toContain("skipFooter: action.ownerFacing === true || ownerCheck.owner");
    expect(fn).not.toContain("isLeadSmsRecipient");
  });

  it("keeps the send on the lead-facing path for everything else", () => {
    // Only the footer is skipped. Quiet hours, DNC, link shortening, RCS,
    // and customer filing still ride `internalAgentSend`, which is
    // deliberately untouched: flipping it would also lift the overnight
    // quiet-hours deferral the flow author configured on the alert step
    // (the Nov 17 alerts were deferred to the 09:00 resume for exactly
    // that reason). The skipFooter call sits inside the lead-facing guard
    // branch, not in the internal-agent branch.
    const guardCall = fn.indexOf("await guardLeadOutboundSms(supabase, {");
    expect(guardCall).toBeGreaterThan(-1);
    const internalBranch = fn.indexOf("if (!internalAgentSend) {");
    expect(internalBranch).toBeGreaterThan(-1);
    expect(internalBranch).toBeLessThan(guardCall);
    expect(fn).toContain("const internalAgentSend = declaredAgentSend || rosterRecipient != null;");
  });
});
