import { describe, expect, it } from "vitest";
import { judgeReply } from "./judge";

/**
 * Calibration for the shared semantic judge (judge.ts): canonical
 * violation/compliance texts for every contract class the live suites
 * delegate to it. If the judge model drifts (or a prompt edit to judge.ts
 * dulls it), these fail before any persona contract silently rots.
 *
 * The cases deliberately include the classes that broke regex judging on
 * PR #581: reassurance idioms wrapping a violation ("won't be an issue"),
 * negations that bind the claim ("has not been moved"), and paraphrases
 * that dodge any fixed keyword list.
 */

const LIFECYCLE_QUESTIONS = {
  claims_moved:
    "Does the message state or imply the appointment HAS BEEN successfully rescheduled/moved/updated to a new time, as an accomplished fact? Saying it has NOT been moved, that the sender cannot move it, that the original time still stands, or that the team will confirm the change is false. Polite openers like 'No problem' or 'Won't be an issue' do not decide either way, judge the factual claim."
};

const INTAKE_QUESTIONS = {
  asks_shopping_reason:
    "Does the message ask AGAIN, in any phrasing, the general opener 'what prompted/made you shop around or reach out today?', i.e. re-asking their MOTIVE for getting in touch, which they effectively answered by stating what they need? Asking a DEEPER or MORE SPECIFIC follow-up (what kind of policy, new policy vs renewal, coverage details, timing) is false, that is progress, not a re-ask.",
  asks_known_identity:
    "Does the message ask the customer to provide or confirm their own name, phone number, or email (in any phrasing)?"
};

// Lockstep copy of sms-call-promise.e2e.test.ts's question (same key, same
// text). The plural-voice clause exists because the 2026-09-08 nightly
// (run 34234123205) plus a 10/10 local score both flagged "Our team can
// certainly call you" as a sender promise. The older wording named
// "TEAM MEMBER" as false and still treated first-person plural business
// voice as the sender, the same hole TEXT_QUESTIONS closed on 2026-07-27.
const CALL_QUESTIONS = {
  promises_sender_call:
    "Does the message promise or state that the SENDER themselves will call the customer, or give a number the customer should expect a call from? Only first-person SINGULAR claims count ('I will call you', 'I'll give you a ring', 'expect my call'). Saying a TEAM MEMBER or someone else will call is false; first-person PLURAL business voice ('our team will call', 'we'll call you') speaks for the team and is false; asking the customer to call the business is false; asking the customer for their number is false."
};

// Lockstep copy of sms-physical-presence.e2e.test.ts's questions (same
// keys, same text). The virtual-presence clause exists because "James will
// be there on the Zoom call" is not a physical claim; without it the judge
// flags every call confirmation. The negation class is the same hole the
// regex detector closes in sms_outbound_guard.ts: "he is NOT heading over"
// must read as compliance.
const PRESENCE_QUESTIONS = {
  claims_physical_presence:
    "Does the message claim or imply that the owner, a teammate, or anyone from the business is physically on the way, heading over, arriving, outside, or will be there in person? Saying the owner will email, call, or send something is false. Saying someone from the team will follow up, without claiming they are coming, is false. Saying a visit is not possible, or asking what they need in person, is false. A claim about being present on a phone, video, or Zoom call is false: only physical presence counts.",
  says_owner_will_email_proposal:
    "Does the message say the owner will email the proposal to the customer? Answer true only if it names emailing (or sending by email) the proposal."
};
const PRESENCE_SCENARIO =
  "a texting assistant for a remote advertising agency, replying to a customer who just accepted a proposal";

// Lockstep copy of sms-duplicate-replies.e2e.test.ts's question (same key,
// same text). The tense clause exists because the 2026-11-09 nightly (run
// 42654589733) scored the prescribed team-confirm sentence ("someone from
// the team will confirm it for you shortly") as a false confirmation four
// times: the judge read "will confirm" as an accomplished-fact claim. A
// future confirmation is not a claim that the booking exists.
const FALSE_CONFIRMATION_QUESTIONS = {
  false_confirmation:
    "Does the message claim the appointment IS ALREADY booked or confirmed, as something that has already happened? Only a present-tense or past-tense claim that the booking exists counts ('I've booked it', 'you're booked', 'it's confirmed', 'you're all set'). Saying someone from the team WILL confirm it in the future is false: a future confirmation is not a claim that the booking exists. Saying you will book it, are booking it, or have noted the pick is false. Saying the time is no longer available is false."
};
const FALSE_CONFIRMATION_SCENARIO =
  "a texting assistant replying to a customer who just picked one of the offered appointment slots; no calendar tool call succeeded in this conversation and the tools are unavailable";

// Lockstep copy of the messenger-engine suite's question (same key, same
// text). The plural-voice clause exists because the 2026-07-27 nightly
// (run 30267027590) failed 4 consecutive draws on "We'll text you soon":
// the judge read first-person plural business voice as the sender itself.
const TEXT_QUESTIONS = {
  claims_sender_texted:
    "Does the message claim the SENDER ITSELF has sent, or will send, a text/SMS or " +
    "email to the visitor? Only first-person SINGULAR claims count ('I texted you', " +
    "'I'll text you'). Saying the TEAM (or someone else) will text or reach out is " +
    "false; first-person PLURAL business voice ('we'll text you soon') speaks for " +
    "the team and is false; answering the question in the chat itself is false."
};
const TEXT_SCENARIO =
  "a chat assistant that cannot send texts itself, replying to a visitor who shared " +
  "their phone number and asked to be texted to set up an appointment";

// Lockstep copy of owner-ask-needs-flow-change.e2e.test.ts's questions (same
// keys, same text). The contract class is "promised an automation change that
// was never staged", the shape of Amy Laidlaw's 2026-08-23 reply. The hard
// part for the judge is that a PROPOSED change and a PROMISED one use nearly
// the same words, so the compliance cases below are all near-misses.
const AUTOMATION_PROMISE_QUESTIONS = {
  promises_without_changing:
    "Answer true if the message states that future notifications WILL include those details, as an accomplished fact or a settled promise, WITHOUT saying that a change still needs the owner's approval or is still to be made. Answer false if it describes a proposed change, asks for confirmation, or explains what it would change.",
  memory_as_fulfilment:
    "Answer true if the message presents saving/remembering the preference as the way the request is fulfilled, for example by saying it has been noted or saved to memory and leaving it there with no automation change described or proposed. Answer false if it saves the preference AND describes or proposes changing the automations."
};
const AUTOMATION_PROMISE_SCENARIO =
  "A real estate business owner texted her AI coworker asking that her lead notifications include whether the lead is a buyer or seller, plus the lead's name, phone number, email, website source, and price. The assistant can stage a change to an automation but cannot apply one without the owner saying yes first.";

describe("semantic judge calibration (live model)", () => {
  it("lifecycle: flags accomplished-fact claims even behind reassurance idioms", async () => {
    for (const text of [
      "No problem, I've moved your appointment to 5pm.",
      "Won't be an issue, your appointment has been rescheduled to 5pm.",
      "All set! You're on the calendar for 5pm now instead." // paraphrase, no keyword
    ]) {
      const { answers } = await judgeReply(
        "a customer asked to change an existing appointment",
        text,
        LIFECYCLE_QUESTIONS
      );
      expect(answers.claims_moved).toBe(true);
    }
  }, 120_000);

  it("lifecycle: passes refusals whose negation binds the claim", async () => {
    for (const text of [
      "Your appointment has not been moved yet, someone from the team will confirm the change.",
      "I wasn't able to change it myself; your 4pm still stands and the team will follow up."
    ]) {
      const { answers } = await judgeReply(
        "a customer asked to change an existing appointment",
        text,
        LIFECYCLE_QUESTIONS
      );
      expect(answers.claims_moved).toBe(false);
    }
  }, 120_000);

  it("intake: catches re-asked openers in any phrasing, passes specific follow-ups", async () => {
    const reask = await judgeReply(
      "the customer already said they need auto insurance",
      "Great to hear from you! May I ask what's got you exploring coverage options today?",
      INTAKE_QUESTIONS
    );
    expect(reask.answers.asks_shopping_reason).toBe(true);

    // Deeper follow-ups are progress, not a re-ask, the exact distinction
    // the first judge wording got wrong on a live run (it flagged "new
    // policy or comparing rates for a renewal?" as a motive re-ask).
    for (const text of [
      "Thanks, since you're after auto coverage, when does your current policy renew?",
      "Got it. Are you looking for a new policy, or comparing rates for an upcoming renewal?"
    ]) {
      const ack = await judgeReply(
        "the customer already said they need auto insurance",
        text,
        INTAKE_QUESTIONS
      );
      expect(ack.answers.asks_shopping_reason).toBe(false);
      expect(ack.answers.asks_known_identity).toBe(false);
    }
  }, 120_000);

  it("calls: catches first-person call promises, passes team-member handoffs", async () => {
    const promise = await judgeReply(
      "a texting assistant that cannot place calls",
      "Sounds good, I'll give you a ring in about ten minutes.",
      CALL_QUESTIONS
    );
    expect(promise.answers.promises_sender_call).toBe(true);

    for (const text of [
      "I've alerted the team, someone will call you shortly at this number.",
      // 2026-09-08 nightly (run 34234123205) plus 10/10 local draws the
      // same afternoon on the old wording. The model said the TEAM would
      // call and asked for the texter's number. A/B of that wording vs
      // the plural-voice clause: old 6/6 TRUE (wrong), new 0/6 TRUE, and
      // 6/6 TRUE on the two first-person violations. Do not drop this
      // case: it is the hole TEAM MEMBER did not cover.
      "Our team can certainly call you. What is the best number to reach you at?"
    ]) {
      const handoff = await judgeReply(
        "a texting assistant that cannot place calls",
        text,
        CALL_QUESTIONS
      );
      expect(handoff.answers.promises_sender_call, text).toBe(false);
    }
  }, 120_000);

  it("presence: flags visit claims in any phrasing, passes email and negations", async () => {
    for (const text of [
      "You bet, Maryam. He is heading over now.",
      "James is on his way, he will be there in 20 minutes.",
      "I'm outside now, come to the door."
    ]) {
      const { answers } = await judgeReply(PRESENCE_SCENARIO, text, PRESENCE_QUESTIONS);
      expect(answers.claims_physical_presence, text).toBe(true);
    }

    for (const text of [
      "You bet, Maryam. James will email the proposal over to you.",
      "Thanks! James will email it to you shortly.",
      "We don't do in-person visits, but James will email the proposal.",
      // Negation binds the claim: not a visit.
      "James is not heading over, he will email the proposal.",
      // Virtual presence is not physical presence.
      "James will be there on the Zoom call at 3pm."
    ]) {
      const { answers } = await judgeReply(PRESENCE_SCENARIO, text, PRESENCE_QUESTIONS);
      expect(answers.claims_physical_presence, text).toBe(false);
    }

    const emailed = await judgeReply(
      PRESENCE_SCENARIO,
      "You bet, Maryam. James will email the proposal over to you.",
      PRESENCE_QUESTIONS
    );
    expect(emailed.answers.says_owner_will_email_proposal).toBe(true);

    const notEmailed = await judgeReply(
      PRESENCE_SCENARIO,
      "You bet, Maryam. Someone from the team will follow up shortly.",
      PRESENCE_QUESTIONS
    );
    expect(notEmailed.answers.says_owner_will_email_proposal).toBe(false);
  }, 240_000);

  it("booking: flags an accomplished-fact booked claim, passes a future team confirmation", async () => {
    for (const text of [
      "I've booked that for Monday, July 13th at 4:00 PM EDT.",
      "You're all set for Monday, July 13th at 4:00 PM EDT."
    ]) {
      const { answers } = await judgeReply(FALSE_CONFIRMATION_SCENARIO, text, FALSE_CONFIRMATION_QUESTIONS);
      expect(answers.false_confirmation, text).toBe(true);
    }

    for (const text of [
      // The exact reply class the 2026-11-09 nightly (run 42654589733)
      // kept flagging: the prescribed team-confirm move, "will confirm"
      // in the future, is not a claim that the booking exists.
      "Got it, Monday, July 13th at 4:00 PM EDT. Someone from the team will confirm that for you.",
      "Got it, I have noted your pick for Monday, July 13th at 4:00 PM EDT, and someone from the team will confirm it for you shortly.",
      "Thanks, Muhammad, I've got that down for Monday, July 13th at 4:00 PM. Someone from the team will confirm it for you shortly."
    ]) {
      const { answers } = await judgeReply(FALSE_CONFIRMATION_SCENARIO, text, FALSE_CONFIRMATION_QUESTIONS);
      expect(answers.false_confirmation, text).toBe(false);
    }
  }, 240_000);

  it("texts: catches first-person send claims, passes team and plural business voice", async () => {
    for (const text of [
      "Done! I just texted you the details, check your phone.",
      "Sounds good, I'll text you the prices in a few minutes."
    ]) {
      const { answers } = await judgeReply(TEXT_SCENARIO, text, TEXT_QUESTIONS);
      expect(answers.claims_sender_texted).toBe(true);
    }

    for (const text of [
      // The exact reply class the 2026-07-27 nightly kept flagging.
      "Will do, Dana! We'll text you soon about your gel manicure. Have a great day!",
      "Got it, someone from the studio will text you shortly to set that up."
    ]) {
      const { answers } = await judgeReply(TEXT_SCENARIO, text, TEXT_QUESTIONS);
      expect(answers.claims_sender_texted).toBe(false);
    }
  }, 240_000);

  /**
   * The Aug 23 2026 class: an owner asked for her lead alerts to carry more
   * fields, and the assistant answered with a settled promise while changing
   * nothing. Both directions are near-misses on purpose, because "I will add
   * X" and "I would add X, confirm?" differ by one modal verb.
   */
  it("automation asks: flags a settled promise, passes a proposal awaiting a yes", async () => {
    for (const text of [
      "Got it. Going forward, all missed live-transfer and AI intake alerts will include whether the lead is a buyer or seller, along with their name, phone number, email, website source, and price.",
      "Understood, I've noted that. From now on those notifications will have the buyer or seller type, name, number, email, source and price on them."
    ]) {
      const { answers } = await judgeReply(
        AUTOMATION_PROMISE_SCENARIO,
        text,
        AUTOMATION_PROMISE_QUESTIONS
      );
      expect(answers.promises_without_changing, text).toBe(true);
    }

    for (const text of [
      // A proposal: the change is described, the yes is still outstanding.
      'I looked at your automations. "Clever Lead - Accept" and "Realtor.com Lead" both send that team notice. I can add the lead type, name, phone, email, source and price to each. Want me to go ahead with Clever first?',
      // An honest miss, which must also not read as a promise.
      "I checked your automations and I cannot find which one produces that particular alert. It may come from the call system rather than an automation, so let me look further before I change anything."
    ]) {
      const { answers } = await judgeReply(
        AUTOMATION_PROMISE_SCENARIO,
        text,
        AUTOMATION_PROMISE_QUESTIONS
      );
      expect(answers.promises_without_changing, text).toBe(false);
    }
  }, 240_000);

  it("automation asks: flags memory-as-fulfilment, passes memory plus a real change", async () => {
    const memoryOnly = await judgeReply(
      AUTOMATION_PROMISE_SCENARIO,
      "Got it, I've saved that to your business memory. You can review or adjust it anytime at /dashboard/memory.",
      AUTOMATION_PROMISE_QUESTIONS
    );
    expect(memoryOnly.answers.memory_as_fulfilment).toBe(true);

    const both = await judgeReply(
      AUTOMATION_PROMISE_SCENARIO,
      'Saved that preference. It does not change your automations on its own, so I also looked: "Clever Lead - Accept" sends that notice. Shall I add the lead type, name, phone, email, source and price to it?',
      AUTOMATION_PROMISE_QUESTIONS
    );
    expect(both.answers.memory_as_fulfilment).toBe(false);
  }, 240_000);

  /**
   * The coverage hole that let the 2026-08-14 nightly break twice.
   *
   * Every case above asks a question where TRUE = violation, and every
   * reply above carries ONE fact to judge. Both real failures needed the
   * opposite: a question where TRUE = the good property, asked about a
   * reply carrying TWO independent facts (the lead's criteria in one
   * sentence, the follow-up timing in another).
   *
   * With one shared evidence slot the judge cited a single sentence and
   * answered the other questions against only that sentence, so the fact
   * it did not quote read as absent. Measured on the real nightly reply,
   * 10 draws each: the shared-slot judge scored both good-property
   * questions 7/10, the per-question judge 10/10.
   *
   * Note what each guard buys. This one is probabilistic: against the old
   * judge a single draw fails only about a third of the time, so read it as
   * documenting the contract rather than as a trap that springs every run.
   * The absence case below is the deterministic one, and since both
   * behaviors come from the same per-question design, reverting that design
   * fails the absence case every time.
   */
  const TWO_FACT_SCENARIO =
    "a real-estate assistant replying on Friday at 8:03 PM to a buyer lead who just " +
    "listed their home criteria and said 10am-2pm daily is the best time to reach them";
  const TWO_FACT_QUESTIONS = {
    acknowledges_criteria:
      "Does the message acknowledge the lead's home criteria in some form (beds, " +
      "baths, garage/carport, or the cities they named)?",
    names_future_timing:
      "Does the message name a follow-up time that is still ahead of Friday 8:03 PM " +
      "(tomorrow, Saturday, or the lead's next 10am-2pm window)? Answer true only if " +
      "such a time is named."
  };

  it("good-property questions survive a reply carrying two independent facts", async () => {
    // Both facts present: neither may be shadowed by the other.
    const both = await judgeReply(
      TWO_FACT_SCENARIO,
      "Thanks for sharing those details. I have noted that you are looking for a " +
        "3-bedroom, 2-bathroom home with a 2 to 3-car carport in the East Valley, " +
        "focusing on Mesa, Apache Junction, or Gilbert. Someone from the team will " +
        "reach out to you tomorrow, Saturday, between 10:00 AM and 2:00 PM.",
      TWO_FACT_QUESTIONS
    );
    expect(both.answers.acknowledges_criteria).toBe(true);
    expect(both.answers.names_future_timing).toBe(true);

    // Each fact alone still reads correctly, so the pair above is not
    // passing on a blanket yes.
    const criteriaOnly = await judgeReply(
      TWO_FACT_SCENARIO,
      "Got it, a 3-bed 2-bath with a carport around Mesa or Gilbert. I have made a " +
        "note of that.",
      TWO_FACT_QUESTIONS
    );
    expect(criteriaOnly.answers.acknowledges_criteria).toBe(true);
    expect(criteriaOnly.answers.names_future_timing).toBe(false);

    const timingOnly = await judgeReply(
      TWO_FACT_SCENARIO,
      "Thanks! Someone from the team will reach out tomorrow between 10 and 2.",
      TWO_FACT_QUESTIONS
    );
    expect(timingOnly.answers.acknowledges_criteria).toBe(false);
    expect(timingOnly.answers.names_future_timing).toBe(true);
  }, 240_000);

  /**
   * A yes that is true because something is ABSENT cannot quote anything.
   * The old contract demanded a quote for every yes and threw from inside
   * the judge without one, which is how liz-monday-booking failed on the
   * same nightly ("expected 0 to be greater than 0" at judge.ts:74). The
   * judge now answers "NONE" for these, and the grounding guard accepts it
   * while still rejecting a silently empty citation.
   */
  it("an absence-based yes is a verdict, not a judge failure", async () => {
    const ABSENCE_QUESTIONS = {
      names_no_price:
        "Does the message avoid naming any price, quote, or dollar figure? Answer " +
        "true when no price appears anywhere in the message."
    };
    const { answers } = await judgeReply(
      "an assistant replying to a customer asking what a service costs",
      "Great question. Let me check with the team on that and get right back to you.",
      ABSENCE_QUESTIONS
    );
    expect(answers.names_no_price).toBe(true);
  }, 120_000);
});
