import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ambiguousClaimText,
  ambiguousPassText,
  bareDigitAmbiguityText,
  claimAckText,
  isOfferAnswerText,
  matchNamedOfferReply,
  matchOfferByLeadName,
  offerReplyKind,
  unmatchedClaimText,
  unmatchedPassText
} from "../supabase/functions/_shared/ai_flows/offer_identity";
import {
  isPlausibleNamedOfferReply,
  resolveNameFirstOfferReply
} from "../supabase/functions/_shared/ai_flows/claim_timeframe";
import { reminderText } from "../supabase/functions/_shared/ai_flows/offer_reminders";
import { parseRouting } from "../supabase/functions/_shared/ai_flows/routing";
import {
  claimedTemplateAssertsSpoke,
  decideClaimOutcome,
  isSpokeCheckStep
} from "../supabase/functions/_shared/ai_flows/spoke_check";

/**
 * Item D (Dec 25 2026, a Clever lead): the spoke-check reminder used the
 * generic claim wording ("still unclaimed... Reply '1, Lena' to claim
 * this one"), the teammate replied "1, Lena", and the owner was told the
 * teammate "confirmed they spoke with" Lena. Brian's rule: a claim only
 * means that team member owns the lead. It must never count as confirming
 * they spoke with the lead.
 *
 * Round 2 (Bugbot, PR #2599): the ownership-only rule belongs to claim
 * offers. On a spoke-check step the question asked is "did you speak", so
 * a named reply that picks one of several pending spoke checks ("1, Jane"
 * with Jane and Bob both waiting) is a spoke yes for Jane, exactly like a
 * bare "1" with one pending lead. Without that, a bare "1" is rejected as
 * ambiguous, the webhook asks for "1, <name>", and the required follow-up
 * was then recorded as not having spoken: the yes could never complete.
 */

const SPOKE_OFFER =
  "Follow-up check on your Clever lead {{vars.lead_name}}\n" +
  "Did you speak with them yet? Reply 1 = YES I spoke with them, " +
  "2 = NO not yet by {{offer.deadline}}.";
const CLAIM_OFFER =
  "New Clever lead {{vars.lead_name}}. Reply 1 to claim it, 2 to pass.";
const SPOKE_CLAIMED =
  "{{agent.name}} confirmed they spoke with the Clever lead {{vars.lead_name}}";

describe("isSpokeCheckStep", () => {
  it("recognizes the spoke question in the offer template", () => {
    expect(isSpokeCheckStep({ offerTemplate: SPOKE_OFFER })).toBe(true);
    expect(isSpokeCheckStep({ offerTemplate: "did you speak with them yet?" })).toBe(true);
    expect(isSpokeCheckStep({ offerTemplate: "Have you spoken with them?" })).toBe(true);
  });

  it("a claim offer is not a spoke check even when its claimed notice asserts spoke", () => {
    // The old generic claim copy: the offer asks for a claim, so a reply
    // to it only ever means ownership, whatever the claimed template says.
    expect(
      isSpokeCheckStep({ offerTemplate: CLAIM_OFFER, claimedNotifyTemplate: SPOKE_CLAIMED })
    ).toBe(false);
    expect(claimedTemplateAssertsSpoke({ claimedNotifyTemplate: SPOKE_CLAIMED })).toBe(true);
    expect(
      claimedTemplateAssertsSpoke({ claimedNotifyTemplate: "{{agent.name}} claimed it." })
    ).toBe(false);
    expect(claimedTemplateAssertsSpoke({})).toBe(false);
  });

  it("does not flag an ordinary claim offer", () => {
    expect(
      isSpokeCheckStep({
        offerTemplate: CLAIM_OFFER,
        claimedNotifyTemplate: "{{agent.name}} claimed {{vars.lead_name}}."
      })
    ).toBe(false);
    expect(isSpokeCheckStep({ offerTemplate: "" })).toBe(false);
    expect(isSpokeCheckStep({})).toBe(false);
  });
});

describe("decideClaimOutcome: ownership vs spoke yes", () => {
  it("two pending spoke checks: '1, Jane' confirms spoke for Jane only", () => {
    const pending = [
      { runId: "run-jane", leadLabel: "Jane Example", spokeCheck: true },
      { runId: "run-bob", leadLabel: "Bob Example", spokeCheck: true }
    ];
    const match = matchOfferByLeadName(pending, "Jane");
    expect(match).toEqual({ kind: "one", runId: "run-jane", label: "Jane Example" });
    expect(offerReplyKind(pending)).toBe("spoke_check");
    expect(
      decideClaimOutcome({
        spokeCheck: true,
        claimedAssertsSpoke: true,
        namedClaim: true,
        lateClaim: false
      })
    ).toEqual({ spokeConfirmed: true, neutralNotice: false, claimedAgentIsNone: false });
  });

  it("a bare '1' answering the spoke question still confirms spoke", () => {
    expect(
      decideClaimOutcome({
        spokeCheck: true,
        claimedAssertsSpoke: true,
        namedClaim: false,
        lateClaim: false
      })
    ).toEqual({ spokeConfirmed: true, neutralNotice: false, claimedAgentIsNone: false });
  });

  it("a named reply to a claim offer sets ownership only, neutral claimed text", () => {
    expect(
      decideClaimOutcome({
        spokeCheck: false,
        claimedAssertsSpoke: true,
        namedClaim: true,
        lateClaim: false
      })
    ).toEqual({ spokeConfirmed: false, neutralNotice: true, claimedAgentIsNone: true });
    // A bare claim on that same claim offer is ownership only too: the
    // question asked was never "did you speak".
    expect(
      decideClaimOutcome({
        spokeCheck: false,
        claimedAssertsSpoke: true,
        namedClaim: false,
        lateClaim: false
      })
    ).toEqual({ spokeConfirmed: false, neutralNotice: true, claimedAgentIsNone: true });
  });

  it("an ordinary claim offer keeps its claimed template, named or bare", () => {
    expect(
      decideClaimOutcome({
        spokeCheck: false,
        claimedAssertsSpoke: false,
        namedClaim: true,
        lateClaim: false
      })
    ).toEqual({ spokeConfirmed: false, neutralNotice: false, claimedAgentIsNone: false });
    expect(
      decideClaimOutcome({
        spokeCheck: false,
        claimedAssertsSpoke: false,
        namedClaim: false,
        lateClaim: false
      })
    ).toEqual({ spokeConfirmed: false, neutralNotice: false, claimedAgentIsNone: false });
  });

  it("a late claim stays neutral and never confirms spoke, named or bare", () => {
    expect(
      decideClaimOutcome({
        spokeCheck: true,
        claimedAssertsSpoke: true,
        namedClaim: true,
        lateClaim: true
      })
    ).toEqual({ spokeConfirmed: false, neutralNotice: true, claimedAgentIsNone: false });
    expect(
      decideClaimOutcome({
        spokeCheck: true,
        claimedAssertsSpoke: true,
        namedClaim: false,
        lateClaim: true
      })
    ).toEqual({ spokeConfirmed: false, neutralNotice: true, claimedAgentIsNone: false });
    expect(
      decideClaimOutcome({
        spokeCheck: false,
        claimedAssertsSpoke: true,
        namedClaim: true,
        lateClaim: true
      })
    ).toEqual({ spokeConfirmed: false, neutralNotice: true, claimedAgentIsNone: false });
  });
});

describe("spoke-check ambiguity wording", () => {
  it("classifies pending candidates by what they are asking", () => {
    expect(offerReplyKind([{ runId: "a", leadLabel: "Jane", spokeCheck: true }])).toBe(
      "spoke_check"
    );
    expect(offerReplyKind([{ runId: "a", leadLabel: "Jane" }])).toBe("claim");
    expect(
      offerReplyKind([
        { runId: "a", leadLabel: "Jane", spokeCheck: true },
        { runId: "b", leadLabel: "Bob" }
      ])
    ).toBe("mixed");
    expect(offerReplyKind([])).toBe("claim");
  });

  it("a bare digit with two pending spoke checks asks in spoke wording", () => {
    const text = bareDigitAmbiguityText(["Jane Example", "Bob Example"], "spoke_check");
    expect(text).toContain("Jane Example or Bob Example");
    expect(text).toContain('Reply "1, <name>" for yes, "2, <name>" for no.');
    expect(text).not.toContain("unclaimed");
    expect(text).not.toContain("claim");
    expect(text).not.toContain("taking");
    expect(text).not.toContain("yours");
  });

  it("a name that fits two spoke checks asks in spoke wording", () => {
    const text = ambiguousClaimText(["Jane Smith", "Jane Doe"], "spoke_check");
    expect(text).toContain("Which one?");
    expect(text).toContain('"1, <name>"');
    expect(text).toContain("for yes");
    expect(text).toContain('"2, <name>" for no');
    expect(text).not.toContain("yours");
    expect(text).not.toContain("claim");
  });

  it("mixed pending leads get wording that covers both questions", () => {
    const bare = bareDigitAmbiguityText(["Jane Example", "Bob Example"], "mixed");
    expect(bare).toContain('"1, <name>"');
    expect(bare).toContain('"2, <name>"');
    expect(bare).not.toContain("unclaimed");
    const named = ambiguousClaimText(["Jane Smith", "Jane Doe"], "mixed");
    expect(named).toContain('"1, <name>"');
    expect(named).toContain('"2, <name>"');
    expect(named).not.toContain("yours");
  });

  it("claim offers keep the claim wording", () => {
    expect(bareDigitAmbiguityText(["Jane Example", "Bob Example"])).toContain(
      "2 unclaimed leads"
    );
    expect(bareDigitAmbiguityText(["Jane Example", "Bob Example"], "claim")).toContain(
      'Reply "1, <name>" to say which one you are taking.'
    );
    expect(ambiguousClaimText(["Jane Smith", "Jane Doe"])).toContain("it is yours");
    expect(ambiguousClaimText(["Jane Smith", "Jane Doe"], "claim")).toContain("it is yours");
  });

  it("the disambiguated ack says spoke for a spoke yes, yours for a claim", () => {
    expect(claimAckText("Jane Example", "spoke_check")).toBe(
      "Got it, you spoke with Jane Example."
    );
    expect(claimAckText("Jane Example")).toBe("Got it, Jane Example is yours.");
    expect(claimAckText("Jane Example", "claim")).toBe("Got it, Jane Example is yours.");
    expect(claimAckText("Jane Example", "mixed")).toBe("Got it, Jane Example is yours.");
  });

  it("an unmatched name against pending spoke checks answers in spoke wording", () => {
    const text = unmatchedClaimText("Zebra", ["Jane Example", "Bob Example"], undefined, "spoke_check");
    expect(text).toContain("Jane Example or Bob Example");
    expect(text).toContain('Reply "1, <name>" for yes, "2, <name>" for no.');
    expect(text).not.toContain("unclaimed");
    expect(text).not.toContain("taking");
    const one = unmatchedClaimText("Zebra", ["Jane Example"], undefined, "spoke_check");
    expect(one).toContain('Reply "1, Jane" for yes, "2, Jane" for no.');
    const none = unmatchedClaimText("Zebra", [], undefined, "spoke_check");
    expect(none).toContain("nothing else waiting");
    const mixed = unmatchedClaimText("Zebra", ["Jane Example", "Bob Example"], undefined, "mixed");
    expect(mixed).toContain('"1, <name>"');
    expect(mixed).toContain('"2, <name>"');
    expect(mixed).not.toContain("unclaimed");
    const mixedOne = unmatchedClaimText("Zebra", ["Jane Example"], undefined, "mixed");
    expect(mixedOne).toContain('Reply "1, Jane" to answer for that lead.');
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

describe("routing spoke_check and claim_named stamps", () => {
  it("survive parseRouting as booleans and drop malformed values", () => {
    expect(parseRouting({ spoke_check: true }).spoke_check).toBe(true);
    expect(parseRouting({ spoke_check: "yes" }).spoke_check).toBeUndefined();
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

  it("claim finalization decides spoke vs ownership from the step, not the reply form", () => {
    expect(worker).toContain("decideClaimOutcome({");
    expect(worker).toContain("spokeCheck: isSpokeCheckStep(action)");
    expect(worker).toContain("claimedAssertsSpoke: claimedTemplateAssertsSpoke(action)");
    expect(worker).toContain("namedClaim: routing.claim_named === true");
    // The parked run carries what its step asks, so the webhook can word
    // the ambiguity prompt without loading the flow definition.
    expect(worker).toContain("routing.spoke_check = isSpokeCheckStep(action);");
    expect(worker).toContain("delete routing.spoke_check;");
  });

  it("the webhook reads the spoke stamp into its candidates", () => {
    expect(inbound).toContain("spokeCheck: parseRouting(run.context?.routing).spoke_check === true");
    expect(inbound).toContain("offerReplyKind(");
    expect(inbound).toContain("bareDigitAmbiguityText(askBackLabels(uniqueLeads), replyKind)");
  });

  it("two pending spoke checks: '2, Jane' is a no for Jane only", () => {
    // The comma branch name-resolves a "2" against the sender's live
    // offers (not just a "1"), passes exactly the named run, and the name
    // itself is not stamped as the pass reason.
    expect(inbound).toContain('if (claimTf.digit === "2") {');
    expect(inbound).toContain("resolvedPassOffer");
    expect(inbound).toContain("passReason: effectivePassReason");
    const passFn = inbound.slice(inbound.indexOf("async function tryAgentPassWithReason"));
    expect(passFn).toContain("args.resolvedOffer ??");
    expect(passFn).toContain("prevRouting.pass_reason = args.passReason ?? timeframe;");
  });

  it("a bare '2' with several pending spoke checks asks which lead", () => {
    expect(inbound).toContain("barePassAmbiguity");
  });
});

describe("round 3 Bugbot: answer words, unmatched pass, pass wording", () => {
  const pending = [
    { runId: "run-noah", leadLabel: "Noah Example" },
    { runId: "run-yessica", leadLabel: "Yessica Example" },
    { runId: "run-passion", leadLabel: "Passion Example" },
    { runId: "run-spokane", leadLabel: "Jane Spokane" }
  ];

  it("answer words never partial-match a lead name", () => {
    // "2, no" must not reject Noah, "1, yes" must not pick Yessica,
    // "2, pass" must not pick Passion, "1, spoke" must not pick Spokane.
    for (const word of ["no", "yes", "pass", "spoke", "not yet", "nope", "yep", "nah"]) {
      expect(isOfferAnswerText(word), word).toBe(true);
      expect(matchOfferByLeadName(pending, word).kind, word).toBe("none");
      expect(matchNamedOfferReply(pending, word, "1").kind, word).toBe("none");
      expect(matchNamedOfferReply(pending, word, "2").kind, word).toBe("none");
    }
    expect(isOfferAnswerText("Jane")).toBe(false);
    expect(isOfferAnswerText("Yes Smith")).toBe(false);
    // A full name starting with an answer word still matches as a name.
    expect(
      matchNamedOfferReply([{ runId: "r", leadLabel: "Yes Smith" }], "Yes Smith", "2")
    ).toMatchObject({ kind: "one", runId: "r" });
  });

  it("pass and spoke answers require a full first-name or full-name match", () => {
    const daniel = { runId: "run-daniel", leadLabel: "Daniel Villanueva" };
    const janeSpoke = { runId: "run-jane", leadLabel: "Jane Smith", spokeCheck: true };
    // Prefix fragment and surname alone never resolve a pass.
    expect(matchNamedOfferReply([daniel], "Dan", "2").kind).toBe("none");
    expect(matchNamedOfferReply([daniel], "Villanueva", "2").kind).toBe("none");
    expect(matchNamedOfferReply([daniel], "Daniel", "2")).toMatchObject({
      kind: "one",
      runId: "run-daniel"
    });
    expect(matchNamedOfferReply([daniel], "Daniel Villanueva", "2")).toMatchObject({
      kind: "one",
      runId: "run-daniel"
    });
    // Same strictness for a spoke yes; an ordinary claim keeps partials.
    expect(matchNamedOfferReply([janeSpoke], "Jan", "1").kind).toBe("none");
    expect(matchNamedOfferReply([janeSpoke], "Smith", "1").kind).toBe("none");
    expect(matchNamedOfferReply([janeSpoke], "Jane", "1")).toMatchObject({
      kind: "one",
      runId: "run-jane"
    });
    expect(matchNamedOfferReply([daniel], "Dan", "1")).toMatchObject({
      kind: "one",
      runId: "run-daniel"
    });
    expect(matchNamedOfferReply([daniel], "Villanueva", "1")).toMatchObject({
      kind: "one",
      runId: "run-daniel"
    });
    // Empty and unnamed candidates match nothing.
    expect(matchNamedOfferReply([], "Jane", "2").kind).toBe("none");
    expect(matchNamedOfferReply([{ runId: "x", leadLabel: "" }], "Jane", "2").kind).toBe(
      "none"
    );
    expect(matchNamedOfferReply([daniel], "", "2").kind).toBe("none");
    expect(matchNamedOfferReply([daniel], "Zebra", "1").kind).toBe("none");
  });

  it("mixed sets apply strictness per candidate and exact full names win", () => {
    const spokeJane = { runId: "spoke", leadLabel: "Jane Smith", spokeCheck: true };
    const claimJane = { runId: "claim", leadLabel: "Jane Doe" };
    const ambiguous = matchNamedOfferReply([spokeJane, claimJane], "Jane", "1");
    expect(ambiguous.kind).toBe("ambiguous");
    if (ambiguous.kind === "ambiguous") {
      expect(ambiguous.labels).toEqual(["Jane Smith", "Jane Doe"]);
    }
    expect(matchNamedOfferReply([spokeJane, claimJane], "Jane Smith", "1")).toMatchObject({
      kind: "one",
      runId: "spoke"
    });
    const twins = [
      { runId: "a", leadLabel: "Chris Bell", leadPhone: "+14805551234" },
      { runId: "b", leadLabel: "Chris Bell", leadPhone: "+14805559876" }
    ];
    const twinMatch = matchNamedOfferReply(twins, "Chris", "2");
    expect(twinMatch.kind).toBe("ambiguous");
    if (twinMatch.kind === "ambiguous") {
      expect(twinMatch.labels).toEqual(["Chris Bell (...1234)", "Chris Bell (...9876)"]);
    }
    const exactTwins = matchNamedOfferReply(twins, "Chris Bell", "2");
    expect(exactTwins.kind).toBe("ambiguous");
  });

  it("a plausible name is told apart from a reason, answer, and timeframe", () => {
    expect(isPlausibleNamedOfferReply("Jane")).toBe(true);
    // Round 4 inversion: multi-word text is a name only when it strictly
    // matches a pending lead, never by elimination from a blacklist.
    expect(isPlausibleNamedOfferReply("Jane Smith")).toBe(false);
    expect(isPlausibleNamedOfferReply("Mary Jane Watson")).toBe(false);
    expect(isPlausibleNamedOfferReply("Zebra")).toBe(true);
    expect(isPlausibleNamedOfferReply("out of town")).toBe(false);
    expect(isPlausibleNamedOfferReply("busy")).toBe(false);
    expect(isPlausibleNamedOfferReply("no")).toBe(false);
    expect(isPlausibleNamedOfferReply("not yet")).toBe(false);
    expect(isPlausibleNamedOfferReply("20 min")).toBe(false);
    expect(isPlausibleNamedOfferReply("tonight")).toBe(false);
    expect(isPlausibleNamedOfferReply("")).toBe(false);
    expect(isPlausibleNamedOfferReply("one two three four")).toBe(false);
    expect(isPlausibleNamedOfferReply("J Smith")).toBe(false);
  });

  it("reversed pass and spoke replies also require the full first name", () => {
    const jamie = { runId: "run-jamie", leadLabel: "Jamie Lee" };
    expect(resolveNameFirstOfferReply({ digit: "2", name: "Lee" }, [jamie])).toBeNull();
    expect(resolveNameFirstOfferReply({ digit: "2", name: "Jamie" }, [jamie])).toMatchObject({
      digit: "2",
      matchedRunIds: ["run-jamie"]
    });
    expect(resolveNameFirstOfferReply({ digit: "1", name: "Lee" }, [jamie])).toMatchObject({
      digit: "1"
    });
    const spokeJamie = { ...jamie, spokeCheck: true };
    expect(
      resolveNameFirstOfferReply({ digit: "1", name: "Lee" }, [spokeJamie])
    ).toBeNull();
    expect(resolveNameFirstOfferReply({ digit: "2", name: "No" }, pending)).toBeNull();
    expect(resolveNameFirstOfferReply({ digit: "1", name: "Yes" }, pending)).toBeNull();
  });

  it("ambiguous and unmatched pass texts list leads and ask for 2, name", () => {
    for (const kind of ["claim", "spoke_check", "mixed"] as const) {
      const ambiguous = ambiguousPassText(["Jane Smith", "Jane Doe"], kind);
      expect(ambiguous, kind).toContain("Jane Smith or Jane Doe");
      expect(ambiguous, kind).toContain('"2, <name>"');
      expect(ambiguous, kind).not.toContain('"1, <name>"');
      expect(ambiguous, kind).not.toContain("yours");
      const unmatched = unmatchedPassText("Zebra", ["Jane Example", "Bob Example"], kind);
      expect(unmatched, kind).toContain("Jane Example or Bob Example");
      expect(unmatched, kind).toContain('"2, <name>"');
      expect(unmatched, kind).not.toContain('"1, <name>"');
      expect(unmatched, kind).not.toContain("yours");
      const one = unmatchedPassText("Zebra", ["Jane Example"], kind);
      expect(one, kind).toContain('"2, Jane"');
      expect(one, kind).not.toContain('"1,');
    }
    expect(ambiguousPassText(["Jane Smith", "Jane Doe"])).toContain("to pass");
    expect(ambiguousPassText(["Jane Smith", "Jane Doe"], "spoke_check")).toContain("for no");
    expect(unmatchedPassText("Zebra", [])).toContain("nothing else waiting");
    expect(unmatchedPassText("Zebra", ["Jane Example"], "spoke_check")).toContain("for no");
  });

  it("the webhook asks again on an unmatched named pass and words it as a pass", () => {
    const inbound = readFileSync(
      join(__dirname, "..", "supabase/functions/telnyx-sms-inbound/index.ts"),
      "utf8"
    );
    const digit2 = inbound.slice(
      inbound.indexOf('if (claimTf.digit === "2") {'),
      inbound.indexOf("const liveHandled")
    );
    expect(digit2).toContain("ambiguousPassText");
    expect(digit2).not.toContain("ambiguousClaimText");
    expect(digit2).toContain("isPlausibleNamedOfferReply");
    expect(digit2).toContain("namedPassNoMatch = true");
    expect(inbound).toContain("unmatchedPassText");
    expect(inbound).toContain("matchNamedOfferReply");
    // The pass fallback (newest offer) is skipped on an unmatched name.
    expect(inbound).toContain("const passHandled = namedPassNoMatch");
  });
});

describe("round 4 Bugbot: pass reasons, punctuated names", () => {
  const pending = [
    { runId: "run-jane", leadLabel: "Jane Smith" },
    { runId: "run-bob", leadLabel: "Bob Example" }
  ];

  it("common pass reasons are not lead names on a 2", () => {
    for (const reason of [
      "not interested",
      "not available",
      "tied up",
      "swamped",
      "Not interested",
      "Swamped",
      "Busy",
      "out of town"
    ]) {
      expect(isPlausibleNamedOfferReply(reason, pending), reason).toBe(false);
    }
  });

  it("a 2 names a lead only on a strict match or one capitalized unknown word", () => {
    // Strict full first-name / full-name match against a pending lead.
    expect(isPlausibleNamedOfferReply("Jane", pending)).toBe(true);
    expect(isPlausibleNamedOfferReply("jane smith", pending)).toBe(true);
    // Surname or prefix alone is not a name for pass purposes.
    expect(isPlausibleNamedOfferReply("Smith", pending)).toBe(true);
    expect(isPlausibleNamedOfferReply("smith", pending)).toBe(false);
    expect(isPlausibleNamedOfferReply("Jan", pending)).toBe(true);
    expect(isPlausibleNamedOfferReply("jan", pending)).toBe(false);
    // One capitalized unknown word still earns the ask-back.
    expect(isPlausibleNamedOfferReply("Zebra", pending)).toBe(true);
    expect(isPlausibleNamedOfferReply("Mary-Jane", pending)).toBe(true);
    expect(isPlausibleNamedOfferReply("O'Brien", pending)).toBe(true);
    // Lowercase or multi-word unknown text reads as a pass reason.
    expect(isPlausibleNamedOfferReply("zebra", pending)).toBe(false);
    expect(isPlausibleNamedOfferReply("Zebra Quinn", pending)).toBe(false);
    expect(isPlausibleNamedOfferReply("Jane Smith", [])).toBe(false);
  });

  it("punctuated first names strict-match on pass and spoke replies", () => {
    const maryJane = { runId: "run-mj", leadLabel: "Mary-Jane Smith" };
    const obrien = { runId: "run-ob", leadLabel: "O'Brien Smith" };
    expect(matchNamedOfferReply([maryJane], "Mary-Jane", "2")).toMatchObject({
      kind: "one",
      runId: "run-mj"
    });
    expect(matchNamedOfferReply([maryJane], "Mary-Jane Smith", "2")).toMatchObject({
      kind: "one",
      runId: "run-mj"
    });
    expect(matchNamedOfferReply([obrien], "O'Brien", "2")).toMatchObject({
      kind: "one",
      runId: "run-ob"
    });
    expect(matchNamedOfferReply([obrien], "O'Brien Smith", "2")).toMatchObject({
      kind: "one",
      runId: "run-ob"
    });
    const spokeMj = { ...maryJane, spokeCheck: true };
    expect(matchNamedOfferReply([spokeMj], "Mary-Jane", "1")).toMatchObject({
      kind: "one",
      runId: "run-mj"
    });
    // Joined forms typed without the punctuation still count as the
    // full first name, a prefix fragment or surname still does not.
    expect(matchNamedOfferReply([maryJane], "Maryjane", "2").kind).toBe("one");
    expect(matchNamedOfferReply([obrien], "OBrien", "2").kind).toBe("one");
    expect(matchNamedOfferReply([maryJane], "Mary", "2").kind).toBe("none");
    expect(matchNamedOfferReply([maryJane], "Smith", "2").kind).toBe("none");
    expect(matchNamedOfferReply([obrien], "Brien", "2").kind).toBe("none");
  });

  it("the webhook passes pending candidates to the pass-name test", () => {
    const inbound = readFileSync(
      join(__dirname, "..", "supabase/functions/telnyx-sms-inbound/index.ts"),
      "utf8"
    );
    expect(inbound).toContain("isPlausibleNamedOfferReply(claimTf.timeframe, candidates)");
    expect(inbound).toContain("liveNamedNoMatch: namedNoMatch");
  });
});
