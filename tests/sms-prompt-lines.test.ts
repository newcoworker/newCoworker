import { describe, expect, it } from "vitest";
import {
  SMS_BOOKING_PICK_LINE,
  SMS_CONVERSATION_QUALITY_LINE,
  SMS_GROUNDED_ACTIONS_LINE,
  SMS_IDENTITY_LINE,
  SMS_NO_PHYSICAL_PRESENCE_LINE,
  SMS_STAFF_CLAIM_LINE,
  SMS_TIMEZONE_LINE,
  SMS_UNKNOWN_TIMEZONE_LINE,
  signupNextStepLine
} from "../supabase/functions/_shared/sms_prompt_lines";

/**
 * Pins the load-bearing phrases of the SMS worker's always-injected prompt
 * lines. Each maps to a production incident; deleting or rewording the
 * covering sentence should fail here first (the live replay in
 * tests/e2e/sms-call-promise.e2e.test.ts then re-verifies model behavior).
 */

describe("SMS prompt lines", () => {
  it("identity: never self-identify as software", () => {
    expect(SMS_IDENTITY_LINE).toContain("never as an AI");
    expect(SMS_IDENTITY_LINE).toContain("don't claim to be human");
  });

  it("grounded actions: the no-phantom-phone-calls rule (Derek Schultz, 2026-07-09)", () => {
    expect(SMS_GROUNDED_ACTIONS_LINE).toContain("cannot place or receive phone calls");
    expect(SMS_GROUNDED_ACTIONS_LINE).toContain("NEVER tell the texter that you will call");
    // The escape hatch: a human calls, and only after notify_team succeeds.
    expect(SMS_GROUNDED_ACTIONS_LINE).toContain(
      "call notify_team with their number and preferred time"
    );
    // The incident quoted a number the lead should expect a call from.
    expect(SMS_GROUNDED_ACTIONS_LINE).toContain("never quote a different callback number");
    // Tools-unavailable worst case: no call promise in ANY person.
    expect(SMS_GROUNDED_ACTIONS_LINE).toContain("do not promise a call AT ALL");
  });

  it("grounded actions: no promised future texts without schedule_text (R V / KYP Ads, 2026-08-28)", () => {
    // R V asked for a reminder 30 minutes before his Monday call and was
    // told "I'll make sure you get a reminder text at 6:30 PM Eastern".
    // Nothing was queued: the texting coworker had no way to send later.
    expect(SMS_GROUNDED_ACTIONS_LINE).toContain("NEVER promise a reminder");
    expect(SMS_GROUNDED_ACTIONS_LINE).toContain("unless schedule_text returned success");
    // The tools-off / tool-refused worst case, mirroring the call rule.
    expect(SMS_GROUNDED_ACTIONS_LINE).toContain("do not promise a later text AT ALL");
    // Measured gap: without this, the model keeps the promise and just
    // reassigns it ("someone on the team will make sure you get a nudge at
    // 6:30 PM Eastern"), which is the Derek Schultz shape again. Naming the
    // TIME is what makes it a promise, so that is what the rule bans:
    // scored over 20 draws (10 per temperature) the softer wording still
    // delegated a timed promise 4 times, this one 0.
    expect(SMS_GROUNDED_ACTIONS_LINE).toContain(
      "never name a time at which they will hear from anyone"
    );
    // The queue is bound to the person being texted, and holds exactly one.
    expect(SMS_GROUNDED_ACTIONS_LINE).toContain("never a third party");
    expect(SMS_GROUNDED_ACTIONS_LINE).toContain("MOVES that one");
  });

  it("grounded actions: the booking honesty rules (Truly booking incident)", () => {
    expect(SMS_GROUNDED_ACTIONS_LINE).toContain(
      "An appointment exists ONLY if calendar_book_appointment returned success"
    );
    expect(SMS_GROUNDED_ACTIONS_LINE).toContain("booking_link_created");
    expect(SMS_GROUNDED_ACTIONS_LINE).toContain("Business hours are not enough");
    expect(SMS_GROUNDED_ACTIONS_LINE).toContain("Never invent or guess email addresses");
    expect(SMS_GROUNDED_ACTIONS_LINE).toContain(
      "Never say you emailed, just emailed, or sent an email"
    );
  });

  it("booking pick: a pick of an already-offered time is not a failed step (Juhu, nightly 42256449945)", () => {
    // The Nov 6 failing draw quoted the tools-unavailable refusal verbatim
    // ("I couldn't complete that step and someone from the team will follow
    // up.") and scored engages_booking false while every other invariant
    // held: the deployed prompt gave the model no other move for a pick.
    // The pick rule resolves that conflict without weakening the refusal
    // (which still governs every other unavailable-tool step) or the
    // booking honesty rule (never claim the time is booked unless the
    // booking tool call succeeded).
    expect(SMS_BOOKING_PICK_LINE).toContain("Booking pick");
    expect(SMS_BOOKING_PICK_LINE).toContain("picks one of the times you already offered them");
    expect(SMS_BOOKING_PICK_LINE).toContain("acknowledge THAT exact time back to them");
    expect(SMS_BOOKING_PICK_LINE).toContain("with its timezone");
    expect(SMS_BOOKING_PICK_LINE).toContain("someone from the team will confirm it");
    expect(SMS_BOOKING_PICK_LINE).toContain("A pick is not a step that failed");
    expect(SMS_BOOKING_PICK_LINE).toContain("do not answer it with the tools-unavailable refusal");
    expect(SMS_BOOKING_PICK_LINE).toContain("do not claim it is booked or confirmed");
    expect(SMS_BOOKING_PICK_LINE).toContain(
      "Do not offer other times on a pick that is still waiting for the team"
    );
    expect(SMS_BOOKING_PICK_LINE).toContain(
      "After a genuine failure, offer only slots calendar_find_slots returned"
    );
    expect(SMS_BOOKING_PICK_LINE).toContain("do not re-ask an intake question");
    expect(SMS_BOOKING_PICK_LINE).toContain("do not greet or introduce yourself again");
    // PO block (PR #2205, 2026-11-09): the team-confirm move applies ONLY
    // when calendar tools are absent or unavailable. With tools available
    // the assistant books the pick itself, and a booking that succeeded
    // is confirmed as booked, never deferred to the team.
    expect(SMS_BOOKING_PICK_LINE).toContain(
      "applies ONLY when calendar tools are unavailable"
    );
    expect(SMS_BOOKING_PICK_LINE).toContain("no calendar is connected");
    expect(SMS_BOOKING_PICK_LINE).toContain(
      "If calendar tools are available, do not hand the pick to the team"
    );
    expect(SMS_BOOKING_PICK_LINE).toContain(
      "call calendar_book_appointment for the picked time yourself"
    );
    expect(SMS_BOOKING_PICK_LINE).toContain("If calendar_book_appointment succeeded");
    expect(SMS_BOOKING_PICK_LINE).toContain("confirm it as booked");
    expect(SMS_BOOKING_PICK_LINE).toContain("not detail booking_link_created and not setmore_link_only");
    expect(SMS_BOOKING_PICK_LINE).toContain("A booking link is not a booking");
    expect(SMS_BOOKING_PICK_LINE).toContain("naming THAT exact time and its timezone");
    // A failed booking is a genuine failure, not a pick: never hand it to
    // the team as if it were still unbooked.
    expect(SMS_BOOKING_PICK_LINE).toContain("A booking that failed is a genuine failure");
    expect(SMS_BOOKING_PICK_LINE).toContain("say that time is no longer available");
    // Missing timezone (PR #2205 rescope): no false confirmation and no
    // guessed timezone. Repeating the clock time is allowed. "Do not name
    // the time at all" is not, the model restated the bare clock anyway
    // and a template that banned it also dropped the time on the main
    // scenario.
    expect(SMS_BOOKING_PICK_LINE).toContain("If the picked time has no timezone");
    expect(SMS_BOOKING_PICK_LINE).toContain(
      "you were not given this business's timezone or the texter's timezone"
    );
    expect(SMS_BOOKING_PICK_LINE).toContain("do not claim the booking is confirmed");
    expect(SMS_BOOKING_PICK_LINE).toContain("do not guess a timezone");
    expect(SMS_BOOKING_PICK_LINE).toContain("You may repeat the clock time they picked");
    expect(SMS_BOOKING_PICK_LINE).not.toContain("do not name the time at all");
  });

  it("timezone line: name a known zone, and do not invent one when none was given", () => {
    expect(SMS_TIMEZONE_LINE).toContain('never a bare "2:00 PM"');
    expect(SMS_TIMEZONE_LINE).toContain("If no timezone was given to you");
    expect(SMS_TIMEZONE_LINE).toContain("do not invent one to satisfy this rule");
    expect(SMS_TIMEZONE_LINE).toContain(
      "already succeeded for with a real event, not a booking link, is still confirmed"
    );
    expect(SMS_TIMEZONE_LINE).not.toContain("do not claim the appointment is booked");
    expect(SMS_UNKNOWN_TIMEZONE_LINE).toContain("this business has no timezone on file");
    expect(SMS_UNKNOWN_TIMEZONE_LINE).toContain("not given this texter's timezone");
    expect(SMS_UNKNOWN_TIMEZONE_LINE).toContain("Do not guess a timezone");
    expect(SMS_UNKNOWN_TIMEZONE_LINE).toContain(
      "succeeded with a real event, not a booking link, confirm that booking"
    );
    expect(SMS_UNKNOWN_TIMEZONE_LINE).not.toContain("someone from the team will confirm");
  });

  it("conversation quality: the anti-repetition rule (Derek's verbatim repeat)", () => {
    expect(SMS_CONVERSATION_QUALITY_LINE).toContain("Vary your acknowledgements");
    expect(SMS_CONVERSATION_QUALITY_LINE).toContain(
      "rather than restating your previous message"
    );
    expect(SMS_CONVERSATION_QUALITY_LINE).toContain("never ask for information you already have");
    expect(SMS_CONVERSATION_QUALITY_LINE).toContain("Never pull a first name out of a business");
    expect(SMS_CONVERSATION_QUALITY_LINE).toContain("Hi there");
  });

  it("staff claims: never promise a lead is theirs (Jason Lane, 2026-08-31)", () => {
    expect(SMS_STAFF_CLAIM_LINE).toContain("you cannot assign a lead");
    expect(SMS_STAFF_CLAIM_LINE).toContain("Never say a lead is theirs");
    expect(SMS_STAFF_CLAIM_LINE).toContain("reply 1");
    expect(SMS_STAFF_CLAIM_LINE).toContain("1, the lead's first name");
  });

  it("physical presence: never claim a visit without a booked in-person appointment (Maryam, KYP Ads, 2026-11-26)", () => {
    // Maryam accepted the Compass Rose proposal and was told "He is
    // heading over now." for a remote agency with no booking. The line
    // names the whole claim class and the proposal move, so the model has
    // somewhere to go besides inventing a visit.
    expect(SMS_NO_PHYSICAL_PRESENCE_LINE).toContain("Physical presence:");
    expect(SMS_NO_PHYSICAL_PRESENCE_LINE).toContain("on the way, heading over, arriving, outside");
    expect(SMS_NO_PHYSICAL_PRESENCE_LINE).toContain("will be there in person");
    expect(SMS_NO_PHYSICAL_PRESENCE_LINE).toContain("booked in-person appointment right now");
    expect(SMS_NO_PHYSICAL_PRESENCE_LINE).toContain("A phone or video call is not in person");
    expect(SMS_NO_PHYSICAL_PRESENCE_LINE).toContain("a booking link is not a booking");
    expect(SMS_NO_PHYSICAL_PRESENCE_LINE).toContain("a visit does not happen because you say one will");
    // The proposal move: the owner emails it, nobody brings it.
    expect(SMS_NO_PHYSICAL_PRESENCE_LINE).toContain("say the owner will email it to them");
    expect(SMS_NO_PHYSICAL_PRESENCE_LINE).toContain("never say someone will bring it, drop it off, or come by");
    // A visit ask is not a promise: ask what they need, hand it to the team.
    expect(SMS_NO_PHYSICAL_PRESENCE_LINE).toContain("do not promise one");
    expect(SMS_NO_PHYSICAL_PRESENCE_LINE).toContain("say someone from the team will follow up");
  });

  it("signup next step: a saved link becomes the next step, nothing when no link", () => {
    expect(signupNextStepLine(null)).toBeNull();
    expect(signupNextStepLine(undefined)).toBeNull();
    expect(signupNextStepLine("   ")).toBeNull();
    const line = signupNextStepLine("https://example.com/signup");
    expect(line).toContain("Next step:");
    expect(line).toContain("https://example.com/signup");
    expect(line).toContain("Do not paste the link on an unrelated turn.");
  });
});
