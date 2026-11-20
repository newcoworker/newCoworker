/**
 * Source pins for the owner-alert footer fix in sendSmsStep
 * (supabase/functions/ai-flow-worker/index.ts).
 *
 * The bug these pin: Brittnee Smith's owner alert ("New clinic lead added:
 * Brittnee Smith - Weight Loss Champion", Nov 17 2026) went to the owner's
 * number +12187702372 down the lead-facing send_sms path and came back
 * with "Reply STOP to opt out." because it was the first send in that
 * thread. The footer belongs on the customer's first SMS only.
 *
 * The worker is Deno-side and outside `npx tsc --noEmit` and the vitest
 * coverage gate, so these pins are the CI guard for the structural claims,
 * matching the style of tests/ai-flows-broadcast-owner-recheck.test.ts.
 * The recipient decision (isLeadSmsRecipient) and the guard's skipFooter
 * option have their own unit tests in tests/sms-outbound-guard.test.ts.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");

/** sendSmsStep's body, sliced off the next function. */
const fnStart = worker.indexOf("async function sendSmsStep");
const fnEnd = worker.indexOf("\nasync function ", fnStart + 1);
const fn = worker.slice(fnStart, fnEnd);

describe("owner-alert footer: sendSmsStep wiring", () => {
  it("skips the footer when the recipient is not the run's lead", () => {
    expect(fnStart).toBeGreaterThan(-1);
    expect(fn).toContain(
      "skipFooter: !isLeadSmsRecipient(leadPhoneFromVars(scope.vars), toE164)"
    );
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
    const guardSlice = fn.slice(guardCall - 600, guardCall);
    expect(guardSlice).toContain("if (!internalAgentSend) {");
    expect(fn).toContain("const internalAgentSend = declaredAgentSend || rosterRecipient != null;");
  });
});
