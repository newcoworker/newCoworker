import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { reminderText } from "../supabase/functions/_shared/ai_flows/offer_reminders";
import { parseRouting } from "../supabase/functions/_shared/ai_flows/routing";
import {
  decideClaimOutcome,
  isSpokeCheckStep
} from "../supabase/functions/_shared/ai_flows/spoke_check";

/**
 * Item D (Dec 25 2026, a Clever lead): the spoke-check reminder used the
 * generic claim wording ("still unclaimed... Reply '1, Lena' to claim
 * this one"), The teammate replied "1, Lena", and the owner was told the teammate
 * "confirmed they spoke with" Lena. Brian's rule: a claim only means
 * that team member owns the lead. It must never count as confirming they
 * spoke with the lead. A bare "1" answering the spoke question still does.
 */

const SPOKE_OFFER =
  "Follow-up check on your Clever lead {{vars.lead_name}}\n" +
  "Did you speak with them yet? Reply 1 = YES I spoke with them, " +
  "2 = NO not yet by {{offer.deadline}}.";
const SPOKE_CLAIMED =
  "{{agent.name}} confirmed they spoke with the Clever lead {{vars.lead_name}}";

describe("isSpokeCheckStep", () => {
  it("recognizes the spoke question in the offer template", () => {
    expect(isSpokeCheckStep({ offerTemplate: SPOKE_OFFER })).toBe(true);
    expect(isSpokeCheckStep({ offerTemplate: "did you speak with them yet?" })).toBe(true);
    expect(isSpokeCheckStep({ offerTemplate: "Have you spoken with them?" })).toBe(true);
  });

  it("recognizes the confirmed-they-spoke claimed notice", () => {
    expect(
      isSpokeCheckStep({ offerTemplate: "New lead, reply 1 to claim", claimedNotifyTemplate: SPOKE_CLAIMED })
    ).toBe(true);
  });

  it("does not flag an ordinary claim offer", () => {
    expect(
      isSpokeCheckStep({
        offerTemplate: "New lead {{vars.lead_name}}. Reply 1 to claim it, 2 to pass.",
        claimedNotifyTemplate: "{{agent.name}} claimed {{vars.lead_name}}."
      })
    ).toBe(false);
    expect(isSpokeCheckStep({ offerTemplate: "" })).toBe(false);
    expect(isSpokeCheckStep({})).toBe(false);
  });
});

describe("decideClaimOutcome: a claim only means ownership", () => {
  it("a named claim ('1, Lena') on a spoke check is ownership only, never spoke", () => {
    expect(
      decideClaimOutcome({ spokeCheck: true, namedClaim: true, lateClaim: false })
    ).toEqual({ spokeConfirmed: false, neutralNotice: true, claimedAgentIsNone: true });
  });

  it("a bare '1' answering the spoke question still confirms spoke", () => {
    expect(
      decideClaimOutcome({ spokeCheck: true, namedClaim: false, lateClaim: false })
    ).toEqual({ spokeConfirmed: true, neutralNotice: false, claimedAgentIsNone: false });
  });

  it("a named claim on an ordinary offer is a normal claim", () => {
    expect(
      decideClaimOutcome({ spokeCheck: false, namedClaim: true, lateClaim: false })
    ).toEqual({ spokeConfirmed: false, neutralNotice: false, claimedAgentIsNone: false });
  });

  it("a bare '1' on an ordinary offer is a normal claim", () => {
    expect(
      decideClaimOutcome({ spokeCheck: false, namedClaim: false, lateClaim: false })
    ).toEqual({ spokeConfirmed: false, neutralNotice: false, claimedAgentIsNone: false });
  });

  it("a late claim stays neutral and never confirms spoke, named or bare", () => {
    expect(
      decideClaimOutcome({ spokeCheck: true, namedClaim: true, lateClaim: true })
    ).toEqual({ spokeConfirmed: false, neutralNotice: true, claimedAgentIsNone: false });
    expect(
      decideClaimOutcome({ spokeCheck: true, namedClaim: false, lateClaim: true })
    ).toEqual({ spokeConfirmed: false, neutralNotice: true, claimedAgentIsNone: false });
    expect(
      decideClaimOutcome({ spokeCheck: false, namedClaim: true, lateClaim: true })
    ).toEqual({ spokeConfirmed: false, neutralNotice: true, claimedAgentIsNone: false });
  });
});

describe("spoke-check reminder wording", () => {
  const base = {
    leadLabel: "Lena Example",
    leadPhone: "+14805550100",
    rounds: 3,
    intervalMinutes: 20,
    ownerLabel: "Amy",
    details: "Address: 1 Main St",
    claimHint: 'You have *2 unclaimed leads*. Reply "1, Lena" to claim this one.',
    kind: "spoke_check" as const
  };

  it("repeats the spoke question and does not invite a claim", () => {
    const text = reminderText({ ...base, round: 1 });
    expect(text).toContain("Lena Example (+14805550100)");
    expect(text).toContain("Did you speak with them yet? Reply 1 for yes, 2 for no.");
    expect(text).not.toContain("unclaimed");
    expect(text).not.toContain("to claim");
    expect(text).not.toContain('"1, Lena"');
    expect(text).toContain("Another reminder in 20 minutes.");
  });

  it("the final spoke-check reminder also asks, never claims", () => {
    const text = reminderText({ ...base, round: 3 });
    expect(text).toContain("FINAL REMINDER");
    expect(text).toContain("Did you speak with them yet? Reply 1 for yes, 2 for no.");
    expect(text).not.toContain("unclaimed");
    expect(text).not.toContain("to claim");
    expect(text).not.toContain("*");
    expect(text).toContain("No answer in 20 minutes and this goes to Amy.");
  });

  it("ordinary reminders keep the claim wording", () => {
    const text = reminderText({ ...base, round: 1, kind: "claim" });
    expect(text).toContain("*still unclaimed*");
    expect(text).toContain('Reply "1, Lena" to claim this one.');
  });
});

describe("routing claim_named stamp", () => {
  it("survives parseRouting as a boolean and drops malformed values", () => {
    expect(parseRouting({ claim_named: true }).claim_named).toBe(true);
    expect(parseRouting({ claim_named: "yes" }).claim_named).toBeUndefined();
  });
});

describe("worker and webhook wiring (structural)", () => {
  const worker = readFileSync(
    join(__dirname, "..", "supabase/functions/ai-flow-worker/index.ts"),
    "utf8"
  );
  const inbound = readFileSync(
    join(__dirname, "..", "supabase/functions/telnyx-sms-inbound/index.ts"),
    "utf8"
  );

  it("the reminder ladder asks the spoke question on a spoke-check step", () => {
    const fn = worker.slice(worker.indexOf("async function remindOrOwnerFallback"));
    expect(fn).toContain("isSpokeCheckStep(action)");
    expect(fn).toContain('kind: spokeCheck ? "spoke_check" : "claim"');
  });

  it("claim finalization decides spoke vs ownership from the reply form", () => {
    expect(worker).toContain("decideClaimOutcome({");
    expect(worker).toContain("namedClaim: routing.claim_named === true");
    expect(worker).toContain("delete routing.claim_named;");
  });

  it("the webhook stamps claim_named only for a named claim", () => {
    // Live comma claim: named exactly when the sender named the lead.
    expect(inbound).toContain("if (args.resolvedOffer) prevRouting.claim_named = true;");
    // Late claim: named exactly when the matcher resolved a typed name.
    expect(inbound).toContain("if (matched.namedLabel) routing.claim_named = true;");
    // A bare digit is not a named claim: it answers the question asked.
    expect(inbound).toContain("delete prevRouting.claim_named;");
  });
});
