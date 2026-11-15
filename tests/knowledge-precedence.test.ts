import { describe, expect, it } from "vitest";
import {
  assertsBanned,
  directHandlingSituations,
  directHandlingTurnLine,
  guardLeadPricingReply,
  inboundAsksToChangeBooking,
  KNOWLEDGE_WINS_LINE,
  memoryForPrompt,
  moneySlots,
  policyClaims,
  reconcileEscalationLine,
  safePricingSentence,
  schedulingLinksStayRaw,
  stripConflictingBullets,
  textConflictsWithAuthority
} from "../supabase/functions/_shared/knowledge_precedence";

const IDENTITY =
  "Management is $100 a week. Meta has no minimum. A sensible start is $25-$30 a day.";

describe("knowledge precedence", () => {
  it("treats 100.00 and 100 as the same weekly price", () => {
    expect(moneySlots("Management is $100.00 a week").week).toBe("100");
    expect(moneySlots("Management is $100 a week").week).toBe("100");
    expect(textConflictsWithAuthority("Management is $100.00 a week", IDENTITY)).toBe(false);
  });

  it("flags a different weekly price and a stated minimum", () => {
    expect(textConflictsWithAuthority("Offer: $200 a week", IDENTITY)).toBe(true);
    expect(textConflictsWithAuthority("Meta requires a $30-$50 a day minimum", IDENTITY)).toBe(true);
    expect(policyClaims(IDENTITY).metaMinimum).toBe("none");
    expect(policyClaims("commit to $30 a day minimum").metaMinimum).toBe("required");
  });

  it("returns the original string when no bullet conflicts", () => {
    const md = "- Keep replies short\n\nWe open at 9.";
    const stripped = stripConflictingBullets(md, IDENTITY);
    expect(stripped.removed).toEqual([]);
    expect(stripped.kept).toBe(md);
  });

  it("drops a conflicting prose line and keeps headings and blank lines", () => {
    const memory = "# memory\n\n- Keep replies short\nOffer: $200 a week for everyone.";
    const safe = memoryForPrompt(IDENTITY, memory);
    expect(safe).toContain("# memory\n\n");
    expect(safe).toContain("Keep replies short");
    expect(safe).not.toContain("$200");
    expect(stripConflictingBullets("", IDENTITY)).toEqual({ kept: "", removed: [] });
  });

  it("rewrites a lead reply that quotes the stale price and a Meta minimum", () => {
    const reply = "It is $200 a week. Meta requires a $30-$50/day minimum.";
    const guarded = guardLeadPricingReply(reply, IDENTITY);
    expect(guarded).not.toContain("Meta requires");
    expect(guarded).not.toContain("$200");
    expect(guarded).toContain("$100");
    expect(guarded.toLowerCase()).toContain("no minimum");
  });

  it("returns the original reply when the knowledge document states no price or ban", () => {
    const reply = "Hello there.";
    expect(guardLeadPricingReply(reply, "We are a friendly team.")).toBe(reply);
    expect(guardLeadPricingReply("", IDENTITY)).toBe("");
    expect(guardLeadPricingReply(reply, "  ")).toBe(reply);
  });

  it("does not treat a ban instruction, or an unrelated minimum, as a claim", () => {
    expect(assertsBanned("Never say Meta requires a minimum", ["meta requires", "minimum"])).toBe(
      false
    );
    expect(assertsBanned("There is a 15 minute minimum", ["minimum"])).toBe(false);
    expect(assertsBanned("Meta requires a $30 a day minimum", ["meta requires", "minimum"])).toBe(
      true
    );
  });

  it("covers month prices, a second price in the same slot, and a document with only a daily figure", () => {
    expect(moneySlots("$100 a week then $200 a week and $40 a month").month).toBe("40");
    expect(moneySlots("$100 a week then $200 a week").week).toBe("100");
    expect(moneySlots("$100 a week then $200 a week then $100 a week").all.week).toEqual([
      "100",
      "200"
    ]);
    expect(textConflictsWithAuthority("$400 a month", "The plan is $800 a month.")).toBe(true);
    expect(textConflictsWithAuthority("", IDENTITY)).toBe(false);
    expect(safePricingSentence("Meta has no minimum.").toLowerCase()).toContain("no minimum");
    expect(safePricingSentence("About $25 a day.")).toContain("$25");
    expect(safePricingSentence("We are a friendly team.")).toContain("knowledge document");
    const rewritten = guardLeadPricingReply("We commit to $30 a day.", "Meta has no minimum.");
    expect(rewritten.toLowerCase()).toContain("no minimum");
    expect(assertsBanned("The minimum is $30", ["minimum"])).toBe(true);
    expect(assertsBanned("meta minimum spend", ["minimum"])).toBe(true);
    expect(assertsBanned("ad spend minimum", ["minimum"])).toBe(true);
    expect(assertsBanned("minimum /day", ["minimum"])).toBe(true);
    expect(assertsBanned("minimum per day", ["minimum"])).toBe(true);
    expect(assertsBanned("minimum a day", ["minimum"])).toBe(true);
    expect(policyClaims("Never say").banned).toEqual([]);
    expect(policyClaims("Never say meta requires a floor").banned).toContain("meta requires");
    expect(stripConflictingBullets("- Keep replies short", "")).toEqual({
      kept: "- Keep replies short",
      removed: []
    });
    expect(memoryForPrompt("", "- Offer: $200 a week")).toBe("- Offer: $200 a week");
  });

  it("builds one safe sentence from the document", () => {
    const sentence = safePricingSentence(IDENTITY);
    expect(sentence).toContain("$100 a week");
    expect(sentence.toLowerCase()).toContain("no minimum");
    expect(sentence).toContain("$25-30");
    expect(KNOWLEDGE_WINS_LINE.toLowerCase()).toContain("knowledge document wins");
  });

  it("flags a minimum claim that names no dollar amount", () => {
    expect(textConflictsWithAuthority("Meta requires a change.", "Meta has no minimum.")).toBe(
      true
    );
    expect(textConflictsWithAuthority("Meta requires a change.", "We are a friendly team.")).toBe(
      false
    );
    expect(textConflictsWithAuthority("There is no minimum.", "There is no minimum.")).toBe(
      false
    );
    expect(textConflictsWithAuthority("Hello there.", "Meta has no minimum.")).toBe(false);
  });

  it("rewrites a monthly price and inserts the safe sentence once", () => {
    const month = guardLeadPricingReply("It is $400 a month.", "The plan is $800 a month.");
    expect(month).toContain("$800 a month");
    expect(month).not.toContain("$400");

    const twice = guardLeadPricingReply(
      "Meta requires a change. We commit to $40 a day.",
      "Meta has no minimum."
    );
    expect(twice.split("Meta has no minimum.").length - 1).toBe(1);
    expect(twice).not.toContain("commit");

    const already = "Management is $100 a week.";
    expect(guardLeadPricingReply(already, IDENTITY)).toBe(already);

    const extra = guardLeadPricingReply(
      "Management is $100 a week. Setup is $50 a month.",
      IDENTITY
    );
    expect(extra).toContain("$50 a month");
    expect(extra).toContain("$100 a week");
  });

  it("keeps a second allowed price and replaces only a figure the document never states", () => {
    const tiers =
      "Management is $100 a week. With a content manager the total is $200 a week.";
    expect(textConflictsWithAuthority("With the content manager it is $200 a week.", tiers)).toBe(
      false
    );
    expect(textConflictsWithAuthority("Premium is $100 a month. Basic is $40 a month.", "Plans are $40 a month and $100 a month.")).toBe(
      false
    );
    expect(textConflictsWithAuthority("$400 a month", "Meta has no minimum.")).toBe(false);
    expect(
      textConflictsWithAuthority("$100 a week and $400 a week", "Management is $100 a week.")
    ).toBe(true);
    const kept = guardLeadPricingReply(
      "With the content manager it is $200 a week total.",
      tiers
    );
    expect(kept).toContain("$200 a week");
    expect(kept).not.toContain("$100");

    const invented = guardLeadPricingReply("The plan is $400 a week.", tiers);
    expect(invented).not.toContain("$400");
    expect(invented).toContain("$100 a week");
  });
});

/**
 * KYP Ads, Nov 2026: Ferky asked to reschedule. The knowledge document says
 * to cancel the booking and handle scheduling in the reply. Memory said to
 * escalate reschedules and cancellations to James, and that generic line won.
 */
const KYP_HANDLING = [
  "## Scheduling changes",
  "- When someone says they need to reschedule, cannot make a booked call, or asks to move it, cancel the existing booking straight away. Do not wait for them to propose a new time first.",
  "- After cancelling, ask what day and time works and help them rebook.",
  "- Never answer a question like this by saying you will check with James, notify the team, or have someone follow up. You handle scheduling. Answer it yourself, in that message.",
  "LINKS MUST BE THE REAL CALENDLY URL",
  "- Always send the full calendly.com address.",
  "- Never send a short link or any other shortened or branded redirect for a booking."
].join("\n");

const KYP_MEMORY = [
  "- Hand off to James: discounts, complaints, disputes, cancellations, refunds, payments, anything involving Meta account access or permissions, any promise of specific results, questions about restricted categories like crypto, supplements, MLM, or financial products.",
  "- Booking integrity: always believe the client regarding their own booking status (reschedules, cancellations, or new times). Never say 'I don't have a record of that' or argue; apologize and fix it or hand off to James.",
  "- Escalation triggers: escalate to James on reschedules, cancellations, disputes, pricing questions, or if the client tone is upset or confused. When in doubt, hand off to James rather than providing a wrong confident answer.",
  "- Keep replies short"
].join("\n");

describe("handling instructions win over escalation lines", () => {
  it("given the knowledge document handles a reschedule, a memory line that escalates it loses and dispute escalation stays", () => {
    expect(directHandlingSituations(KYP_HANDLING).has("reschedule")).toBe(true);
    expect(directHandlingSituations(KYP_HANDLING).has("cancellation")).toBe(true);
    const safe = memoryForPrompt(KYP_HANDLING, KYP_MEMORY);
    expect(safe).not.toMatch(/escalate to James on reschedules/i);
    expect(safe).toMatch(
      /escalate to James on disputes, pricing questions, or if the client tone is upset or confused/i
    );
    expect(safe).toMatch(/discounts, complaints, disputes, refunds, payments/);
    expect(safe).not.toMatch(/disputes, cancellations/);
    expect(safe).toMatch(/believe the client regarding their own booking status \(reschedules, cancellations/);
    expect(safe).not.toMatch(/or hand off to James/i);
    expect(safe).toMatch(/does not already tell you to handle/);
    expect(safe).toContain("Keep replies short");
    expect(KNOWLEDGE_WINS_LINE.toLowerCase()).toContain("specific instruction");
    expect(KNOWLEDGE_WINS_LINE.toLowerCase()).toContain("upset or confused");
  });

  it("given only a specific instruction, that instruction still beats a generic reschedule escalation", () => {
    const memory = [
      "- Escalate reschedules to the owner.",
      "- Escalation triggers: escalate to James on disputes, pricing questions, or an upset or confused client."
    ].join("\n");
    const safe = memoryForPrompt("We run ads.", memory, "Reschedules are handled directly.");
    expect(safe).not.toMatch(/Escalate reschedules/);
    expect(safe).toMatch(/disputes, pricing questions, or an upset or confused client/i);
    expect(directHandlingSituations("We are a friendly team.").size).toBe(0);
    expect(reconcileEscalationLine("- Keep replies short", directHandlingSituations(KYP_HANDLING))).toBe(
      "- Keep replies short"
    );
  });

  it("names the booking reschedule link when one exists, and the scheduling link otherwise", () => {
    const url = "https://calendly.com/reschedulings/1d896eae-e5a9-4f53-a1a6-e50bfa4bb98d";
    const withLink = directHandlingTurnLine({ identityMd: KYP_HANDLING, rescheduleUrl: url });
    expect(withLink).toContain(url);
    expect(withLink).toMatch(/first name/i);
    expect(withLink).toMatch(/thanks for letting you know/i);
    expect(withLink).toMatch(/do not call notify_team/i);
    expect(withLink).toMatch(/handoff flag is false/i);
    const fallback = directHandlingTurnLine({ identityMd: KYP_HANDLING, rescheduleUrl: "  " });
    expect(fallback).toMatch(/scheduling link the knowledge document names/i);
    expect(fallback).toMatch(/does not by itself move/i);
    expect(fallback).not.toContain("reschedulings");
    expect(withLink).toMatch(/updates this booking/i);
    expect(directHandlingTurnLine({ identityMd: "We run ads." })).toBeNull();
    expect(schedulingLinksStayRaw(KYP_HANDLING)).toBe(true);
    expect(schedulingLinksStayRaw("Always send the full calendly.com address.")).toBe(true);
    expect(schedulingLinksStayRaw("Links must be the real calendly URL.")).toBe(true);
    expect(schedulingLinksStayRaw("We are a friendly team.")).toBe(false);
  });

  it("covers each way a document can claim a situation, and each list rewrite", () => {
    expect(directHandlingSituations("   ").size).toBe(0);
    expect(directHandlingSituations("Handled directly: reschedules wait.").has("reschedule")).toBe(
      true
    );
    expect(directHandlingSituations("Handled directly on cancellations.").has("cancellation")).toBe(
      true
    );
    expect(directHandlingSituations("You handle scheduling for this desk.").size).toBe(0);
    expect(
      directHandlingSituations("You handle scheduling when they need to reschedule.").has(
        "reschedule"
      )
    ).toBe(true);
    expect(directHandlingSituations("Answer it yourself when the meeting moves.").size).toBe(0);
    expect(
      directHandlingSituations("Answer it yourself if they need to cancel.").has("cancellation")
    ).toBe(true);
    expect(
      directHandlingSituations(
        "Answer it yourself.\n\nThe booking page is here. Someone may reschedule later."
      ).size
    ).toBe(0);
    expect(
      directHandlingSituations("If they need to reschedule, cancel the existing booking.").has(
        "reschedule"
      )
    ).toBe(true);
    expect(
      directHandlingSituations("If they cannot make a booked call, cancel the existing booking.").has(
        "cancellation"
      )
    ).toBe(true);
    expect(
      directHandlingSituations("If someone asks to move it, cancel the existing booking.").has(
        "reschedule"
      )
    ).toBe(true);
    for (const phrase of [
      "Do not escalate reschedules.",
      "Never escalate a reschedule.",
      "Don't escalate rescheduling."
    ]) {
      expect(directHandlingSituations(phrase).has("reschedule")).toBe(true);
    }
    for (const phrase of [
      "Do not escalate cancellations.",
      "Never escalate a cancellation.",
      "Don't escalate cancelling.",
      "Do not escalate canceled bookings."
    ]) {
      expect(directHandlingSituations(phrase).has("cancellation")).toBe(true);
    }

    const rescheduleOnly = directHandlingSituations("Reschedules are handled directly.");
    expect(
      reconcileEscalationLine("- Escalate the design review.", rescheduleOnly)
    ).toBe("- Escalate the design review.");
    expect(reconcileEscalationLine("- Keep it.", rescheduleOnly)).toBe("- Keep it.");
    expect(reconcileEscalationLine("- Escalation triggers:", rescheduleOnly)).toBeNull();
    expect(
      reconcileEscalationLine("escalate to Sam on reschedules.", rescheduleOnly)
    ).toBeNull();
    const keptCancel = memoryForPrompt(
      "Reschedules are handled directly.",
      "- escalate to James on reschedules, cancellations."
    );
    expect(keptCancel).toMatch(/cancellations/);
    expect(keptCancel).not.toMatch(/\breschedules\b/);
    expect(
      reconcileEscalationLine(
        "- escalate to James on reschedules.",
        directHandlingSituations("Cancellations are handled directly.")
      )
    ).toBe("- escalate to James on reschedules.");

    expect(directHandlingSituations(KYP_HANDLING).has("reschedule")).toBe(true);
    expect(reconcileEscalationLine("- Keep replies short", new Set())).toBe("- Keep replies short");
    expect(
      memoryForPrompt(
        "Reschedules are handled directly. Pricing is separate.",
        "- Pricing note. escalate to Sam on reschedules."
      )
    ).not.toMatch(/on reschedules/);
    const oneLeft = memoryForPrompt(
      KYP_HANDLING,
      "- escalate to James on reschedules, disputes."
    );
    expect(oneLeft).toMatch(/escalate to James on disputes/i);
    expect(oneLeft).not.toMatch(/reschedules/);
    const noOr = memoryForPrompt(
      KYP_HANDLING,
      "- Hand off to James: cancellations, refunds, payments."
    );
    expect(noOr).toMatch(/refunds, payments/);
    expect(noOr).not.toMatch(/cancellations/);
    const emptiedHandoff = memoryForPrompt(
      KYP_HANDLING,
      "- Hand off to James: reschedules, cancellations. Pricing is noted separately."
    );
    expect(emptiedHandoff).not.toMatch(/reschedules|cancellations/);
    expect(emptiedHandoff).toMatch(/Pricing is noted separately/);
    const unchangedHandoff = memoryForPrompt(
      KYP_HANDLING,
      "- Hand off to James: refunds, payments."
    );
    expect(unchangedHandoff).toContain("refunds, payments");
    expect(memoryForPrompt(KYP_HANDLING, "- Keep replies short")).toBe("- Keep replies short");
    expect(memoryForPrompt(KYP_HANDLING, "- When in doubt, keep the tone warm.")).toBe(
      "- When in doubt, keep the tone warm."
    );
    const mixed = memoryForPrompt(
      "Reschedules are handled directly.",
      "- escalate to Sam on reschedules or cancellations, disputes."
    );
    expect(mixed).toMatch(/cancellations/);
    expect(mixed).toMatch(/disputes/);
    expect(mixed).not.toMatch(/\breschedules\b/);
    expect(inboundAsksToChangeBooking("I need to reschedule my call.")).toBe(true);
    expect(inboundAsksToChangeBooking("Please cancel the appointment.")).toBe(true);
    expect(inboundAsksToChangeBooking("I need to cancel.")).toBe(true);
    expect(inboundAsksToChangeBooking("Can you move it?")).toBe(true);
    expect(inboundAsksToChangeBooking("Please move the call.")).toBe(true);
    expect(inboundAsksToChangeBooking("Please move my car.")).toBe(false);
    expect(inboundAsksToChangeBooking("What is your reschedule policy?")).toBe(false);
    expect(inboundAsksToChangeBooking("Did my reschedule go through?")).toBe(false);
    expect(inboundAsksToChangeBooking("Was my cancellation received?")).toBe(false);
    expect(inboundAsksToChangeBooking("Will the reschedule go through?")).toBe(false);
    expect(inboundAsksToChangeBooking("I already rescheduled, can we reschedule?")).toBe(true);
    expect(inboundAsksToChangeBooking("I already rescheduled.")).toBe(false);
    expect(inboundAsksToChangeBooking("I rescheduled last week.")).toBe(false);
    expect(inboundAsksToChangeBooking("I already canceled the appointment.")).toBe(false);
    expect(inboundAsksToChangeBooking("I was wondering if we could reschedule.")).toBe(true);
    expect(inboundAsksToChangeBooking("Can we reschedule? I was double booked.")).toBe(true);
    expect(inboundAsksToChangeBooking("Can I reschedule again? I already moved it once.")).toBe(
      true
    );
    expect(inboundAsksToChangeBooking("My call got rescheduled, can we reschedule?")).toBe(true);
    expect(inboundAsksToChangeBooking("I'd like to cancel, I was sick.")).toBe(true);
    const cancelTenantOnReschedule = directHandlingTurnLine({
      identityMd: "Cancellations are handled directly.",
      inboundText: "I need to reschedule my call.",
      rescheduleUrl: "https://calendly.com/reschedulings/not-this"
    });
    expect(cancelTenantOnReschedule).toBeNull();
    const cancelAsk = directHandlingTurnLine({
      identityMd: "Reschedules are handled directly.",
      inboundText: "Please cancel the appointment."
    });
    expect(cancelAsk).toBeNull();
    const pastRescheduleIsNotTheAsk = directHandlingTurnLine({
      identityMd: "Reschedules are handled directly.",
      inboundText: "I need to cancel. I already rescheduled last week."
    });
    expect(pastRescheduleIsNotTheAsk).toBeNull();
    const keptOtherTopics = memoryForPrompt(
      "Reschedules are handled directly.",
      "- escalate to James on reschedules, legal issues, billing, partners."
    );
    expect(keptOtherTopics).toMatch(/legal issues/);
    expect(keptOtherTopics).toMatch(/billing/);
    expect(keptOtherTopics).toMatch(/partners/);
    expect(keptOtherTopics).not.toMatch(/\breschedules\b/);
    expect(
      reconcileEscalationLine(
        "- Escalate legal issues and reschedules to the owner.",
        directHandlingSituations("Reschedules are handled directly.")
      )
    ).toBe("- Escalate legal issues to the owner.");
    expect(
      reconcileEscalationLine(
        "- Escalate reschedules to James.",
        directHandlingSituations("Reschedules are handled directly.")
      )
    ).toBeNull();
    expect(
      reconcileEscalationLine(
        "- Hand off reschedules to James.",
        directHandlingSituations("Reschedules are handled directly.")
      )
    ).toBeNull();
    expect(
      reconcileEscalationLine(
        "- Escalate legal issues and reschedules to James.",
        directHandlingSituations("Reschedules are handled directly.")
      )
    ).toBe("- Escalate legal issues to James.");
    expect(
      reconcileEscalationLine(
        "- Escalate reschedules to James Smith.",
        directHandlingSituations("Reschedules are handled directly.")
      )
    ).toBeNull();
    expect(
      reconcileEscalationLine(
        "- Escalate reschedules to the office manager.",
        directHandlingSituations("Reschedules are handled directly.")
      )
    ).toBeNull();
    expect(
      reconcileEscalationLine(
        "- Escalate legal issues and reschedules to James Smith.",
        directHandlingSituations("Reschedules are handled directly.")
      )
    ).toBe("- Escalate legal issues to James Smith.");
    expect(
      reconcileEscalationLine(
        "- Escalate reschedules to James about the price.",
        directHandlingSituations("Reschedules are handled directly.")
      )
    ).toBe("- Escalate to James about the price.");
    expect(
      reconcileEscalationLine(
        "- Escalate reschedules to James if the client threatens to sue.",
        directHandlingSituations("Reschedules are handled directly.")
      )
    ).toBe("- Escalate to James if the client threatens to sue.");
    expect(
      reconcileEscalationLine(
        "- Escalate reschedules to James for angry clients.",
        directHandlingSituations("Reschedules are handled directly.")
      )
    ).toBe("- Escalate to James for angry clients.");
    expect(
      reconcileEscalationLine(
        "- Escalate reschedules to legal.",
        directHandlingSituations("Reschedules are handled directly.")
      )
    ).toBeNull();
    expect(directHandlingSituations("Reschedules are not handled directly.").has("reschedule")).toBe(
      false
    );
    expect(directHandlingSituations("Reschedules aren't handled directly.").has("reschedule")).toBe(
      false
    );
    expect(
      directHandlingSituations("Cancellations are not handled directly.").has("cancellation")
    ).toBe(false);
    expect(directHandlingSituations("Reschedules are handled directly.").has("reschedule")).toBe(
      true
    );
    const priscilla = directHandlingTurnLine({
      identityMd: KYP_HANDLING,
      inboundText: "Hi, this is Priscilla. I need to reschedule my call.",
      rescheduleUrl: "https://calendly.com/reschedulings/priscilla"
    });
    expect(priscilla).toMatch(/handoff flag is false/);
    expect(priscilla).not.toMatch(/call notify_team for that other part/);
    const proseCancel = reconcileEscalationLine(
      "- Escalate reschedules and cancellations.",
      directHandlingSituations("Reschedules are handled directly.")
    );
    expect(proseCancel).toMatch(/cancellations/);
    expect(proseCancel).not.toMatch(/reschedules/);
    expect(
      reconcileEscalationLine(
        "- Escalate billing and cancellations.",
        directHandlingSituations("Cancellations are handled directly.")
      )
    ).toBe("- Escalate billing.");
    expect(
      reconcileEscalationLine(
        "- Escalate legal issues, reschedules, and cancellations.",
        directHandlingSituations(KYP_HANDLING)
      )
    ).toBe("- Escalate legal issues.");
    const pureAsk = directHandlingTurnLine({
      identityMd: KYP_HANDLING,
      inboundText: "I need to reschedule my call.",
      rescheduleUrl: "https://calendly.com/reschedulings/pure"
    });
    expect(pureAsk).toMatch(/handoff flag is false/);
    expect(pureAsk).toMatch(/Do not call notify_team/);
    const mixedAsk = directHandlingTurnLine({
      identityMd: KYP_HANDLING,
      inboundText: "I need to reschedule, and I am upset about the price.",
      rescheduleUrl: "https://calendly.com/reschedulings/mixed"
    });
    expect(mixedAsk).toContain("https://calendly.com/reschedulings/mixed");
    expect(mixedAsk).toMatch(/call notify_team for that other part/);
    expect(mixedAsk).toMatch(/handoff flag is true/);
    expect(mixedAsk).not.toMatch(/handoff flag is false/);
    expect(inboundAsksToChangeBooking("I cannot make the call.")).toBe(true);
    expect(inboundAsksToChangeBooking("I cannot make a booked call.")).toBe(true);
    expect(inboundAsksToChangeBooking("Please move my booked call.")).toBe(true);
    expect(inboundAsksToChangeBooking("Please cancel my booked appointment.")).toBe(true);
    expect(inboundAsksToChangeBooking("I cannot make the payment.")).toBe(false);
    expect(inboundAsksToChangeBooking("I cannot make the payment for my appointment.")).toBe(false);
    expect(inboundAsksToChangeBooking("Please move the payment to my call.")).toBe(false);
    expect(inboundAsksToChangeBooking("Cancel the payment and the meeting.")).toBe(false);
    const paymentAndReschedule = directHandlingTurnLine({
      identityMd: KYP_HANDLING,
      inboundText: "I need to reschedule. I cannot make the payment.",
      rescheduleUrl: "https://calendly.com/reschedulings/pay"
    });
    expect(paymentAndReschedule).toContain("https://calendly.com/reschedulings/pay");
    expect(paymentAndReschedule).toMatch(/handoff flag is true/);
    const discountAndReschedule = directHandlingTurnLine({
      identityMd: KYP_HANDLING,
      inboundText: "I need to reschedule, and can I get a discount?",
      rescheduleUrl: "https://calendly.com/reschedulings/discount"
    });
    expect(discountAndReschedule).toMatch(/handoff flag is true/);
    expect(discountAndReschedule).toMatch(/call notify_team for that other part/);
    expect(
      directHandlingTurnLine({
        identityMd: KYP_HANDLING,
        inboundText: "Please move my booked call."
      })
    ).toMatch(/handles reschedules directly/i);
    expect(
      directHandlingTurnLine({
        identityMd: KYP_HANDLING,
        inboundText: "I cannot make a booked call."
      })
    ).toMatch(/handles reschedules directly/i);
    expect(
      directHandlingTurnLine({
        identityMd: KYP_HANDLING,
        inboundText: "Please cancel the service."
      })
    ).toBeNull();
    expect(
      directHandlingTurnLine({ identityMd: KYP_HANDLING, inboundText: "What time is it?" })
    ).toBeNull();
    expect(inboundAsksToChangeBooking("I can't make it.")).toBe(true);
    expect(inboundAsksToChangeBooking("I can't make it work.")).toBe(false);
    expect(inboundAsksToChangeBooking("I can't make it happen.")).toBe(false);
    expect(inboundAsksToChangeBooking("I can't make it tomorrow.")).toBe(true);
    expect(inboundAsksToChangeBooking("I can't make it to the call.")).toBe(true);
    expect(
      directHandlingSituations("You handle scheduling. Do not cancel the booking.").has(
        "cancellation"
      )
    ).toBe(false);
    expect(
      directHandlingSituations("You handle scheduling. Do not reschedule for them.").has(
        "reschedule"
      )
    ).toBe(false);
    expect(directHandlingSituations("Reschedules are handled directly by James.").has("reschedule")).toBe(
      false
    );
    expect(
      directHandlingSituations("Cancellations are handled directly by the owner.").has("cancellation")
    ).toBe(false);
    expect(directHandlingSituations("Reschedules are handled directly by you.").has("reschedule")).toBe(
      true
    );
    expect(
      directHandlingSituations("Don't answer it yourself on a reschedule.").has("reschedule")
    ).toBe(false);
    expect(
      directHandlingSituations("Do not answer it yourself if they need to cancel.").has(
        "cancellation"
      )
    ).toBe(false);
    expect(
      reconcileEscalationLine(
        "- Escalate reschedules to James. Also confirm the address.",
        directHandlingSituations("Reschedules are handled directly.")
      )
    ).toBe("- Also confirm the address.");
    expect(
      reconcileEscalationLine(
        "Escalate reschedules to James. Also confirm the address.",
        directHandlingSituations("Reschedules are handled directly.")
      )
    ).toBe("Also confirm the address.");
    const speakToOwner = directHandlingTurnLine({
      identityMd: KYP_HANDLING,
      inboundText: "I need to reschedule, and I want to speak to the owner.",
      rescheduleUrl: "https://calendly.com/reschedulings/owner"
    });
    expect(speakToOwner).toMatch(/handoff flag is true/);
    const legalThreat = directHandlingTurnLine({
      identityMd: KYP_HANDLING,
      inboundText: "I need to reschedule or I will sue.",
      rescheduleUrl: "https://calendly.com/reschedulings/sue"
    });
    expect(legalThreat).toMatch(/handoff flag is true/);
    expect(inboundAsksToChangeBooking("I won't make the meeting.")).toBe(true);
    expect(inboundAsksToChangeBooking("What is your cancellation policy?")).toBe(false);
    expect(inboundAsksToChangeBooking("Please cancel the service.")).toBe(false);
    expect(inboundAsksToChangeBooking("What is the price?")).toBe(false);
    expect(
      reconcileEscalationLine(
        "- Escalate canceled appointments to the owner.",
        directHandlingSituations("Cancellations are handled directly.")
      )
    ).toBeNull();
    expect(memoryForPrompt(KYP_HANDLING, "")).toBe("");

    const rescheduleLine = directHandlingTurnLine({
      identityMd: "Reschedules are handled directly.",
      rescheduleUrl: "https://calendly.com/reschedulings/only-reschedule"
    });
    expect(rescheduleLine).toMatch(/handles reschedules directly/i);
    expect(rescheduleLine).not.toMatch(/cancellations/);
    expect(rescheduleLine).toContain("https://calendly.com/reschedulings/only-reschedule");
    const cancelOnly = "Cancellations are handled directly.";
    const cancelLine = directHandlingTurnLine({ identityMd: cancelOnly, rescheduleUrl: null });
    expect(cancelLine).toMatch(/handles cancellations directly/i);
    expect(cancelLine).not.toMatch(/handles reschedules/i);
    expect(cancelLine).toMatch(/scheduling link/i);
    expect(cancelLine).toMatch(/does not by itself move/i);
    expect(cancelLine).not.toContain("https://");
  });

  it("does not treat an explicit handled-directly phrase as optional", () => {
    const authority = "Reschedules and cancellations are handled directly.";
    const direct = directHandlingSituations(authority);
    expect(direct.has("reschedule")).toBe(true);
    expect(direct.has("cancellation")).toBe(true);
    expect(
      memoryForPrompt("", "- Escalate cancellations to the owner.", authority)
    ).not.toMatch(/cancellations to the owner/i);
  });
});
