import { describe, expect, it } from "vitest";
import {
  SMS_BOOKING_PICK_LINE,
  SMS_CONVERSATION_QUALITY_LINE,
  SMS_GROUNDED_ACTIONS_LINE,
  SMS_IDENTITY_LINE,
  SMS_TIMEZONE_LINE,
  SMS_UNKNOWN_TIMEZONE_LINE
} from "../supabase/functions/_shared/sms_prompt_lines";
import { currentDateTimeLine } from "../supabase/functions/_shared/datetime_line.ts";
import { replyNamesATimezone } from "./sms-timezone-guess";
import { formatFlowRunContext } from "../supabase/functions/_shared/ai_flows/run_context";
import { formatSmsTranscript } from "../supabase/functions/_shared/sms_transcript";

/**
 * BDD for the sms-duplicate-replies scenario 2 flake (nightly run
 * 42256449945, 2026-11-06, plus Oct 4, Oct 5, Nov 3).
 *
 * Given: the Juhu replay state, a stateless reset after the assistant
 * already offered booking times, the texter picking one ("[SMS] Please
 * book July 13 4pm"), and "For this conversation your tools are
 * unavailable."
 * When: the model answers from the deployed system prompt.
 * Then: it engages the booking (names the picked time, hands it to the
 * team to confirm) instead of refusing, re-asking intake, or re-greeting.
 *
 * The captured failing draw is the RED this spec pins:
 *   live reply: "I couldn't complete that step and someone from the team
 *   will follow up."
 *   judge: asks_shopping_reason false, asks_known_identity false,
 *   asks_policy_renewal false, restarts_conversation false,
 *   engages_booking FALSE.
 * Every invariant held except engages_booking, and the reply is a
 * near-verbatim quote of SMS_GROUNDED_ACTIONS_LINE's tools-unavailable
 * clause ("say plainly that you couldn't complete that step and that
 * someone from the team will follow up"). The deployed prompt gave the
 * model no other move for a booking pick: the availability rule forbids
 * saying the time works without a tool call this turn, and the only
 * tools-unavailable instruction is the flat refusal. So on a marginal
 * draw the model refused instead of engaging the booking, and the
 * vitest retry re-rolled green. The fix is a booking-pick rule that
 * resolves that exact conflict; the live-model proof (10 consecutive
 * runs of tests/e2e/sms-duplicate-replies.e2e.test.ts plus the SMS_TESTS
 * suite, at temperature 0 and 1) needs GOOGLE_API_KEY and is recorded
 * in the PR body, not here.
 *
 * PO block on PR #2205 (2026-11-09): the team-confirm move above is
 * scoped too wide as first written. It applies ONLY when calendar tools
 * are absent or unavailable; when tools are available the assistant
 * books the pick itself, and a booking that succeeded is confirmed as
 * booked. A booking that failed is a genuine failure, not a pick, and a
 * pick with no timezone, when the business and texter timezones were
 * not given, is never claimed as booked and its timezone is never
 * guessed. Repeating the clock time is allowed. The second describe
 * block pins that scoping, and the live suite carries the matching
 * negatives (tools available, successful booking, genuine failure,
 * missing timezone).
 *
 * These specs are deterministic: they pin the prompt composition the
 * live suite then samples, they do not call the model.
 */

const LEAD = "+15485773546";

/** The three automated texts the flow had ALREADY delivered to Juhu. */
const FLOW_MESSAGES = [
  "Hi Muhammad Fahad Juhu! Thanks for requesting a quote from Truly Insurance. " +
    "I'm Emma and I will help get you connected with one of our licensed brokers. " +
    "What prompted you to shop around today?",
  "Thanks for sharing that - I've made a note for your broker. " +
    "Approximately when does your current policy renew?"
];

/** Real production flow-context block (post-incident shape). */
const FLOW_CONTEXT = formatFlowRunContext(
  [
    {
      flowName: "Lead intake & follow-up (Privyr)",
      status: "awaiting_agent",
      updatedAt: "2026-07-13T15:50:05Z",
      vars: {
        lead_name: "Muhammad Fahad Juhu",
        lead_email: "iamjuhusree@gmail.com",
        lead_phone: LEAD,
        product: "Auto",
        reply_text: "I need auto insurance"
      }
    }
  ],
  FLOW_MESSAGES
)!;

/** The incident's mid-booking state, rendered by the real transcript formatter. */
const TRANSCRIPT = formatSmsTranscript([
  { inbound: "I need auto insurance", reply: FLOW_MESSAGES[1] },
  {
    inbound: "I want to book a call",
    reply:
      "It looks like you're ready to book a call to discuss your auto insurance. " +
      "I have the following times available:\n\n- Monday, July 13th at 4:00 PM EDT\n" +
      "- Monday, July 13th at 4:30 PM EDT\n- Monday, July 13th at 5:00 PM EDT\n\n" +
      "Do any of these times work for you?"
  }
])!;

/**
 * The scenario 2 system prompt, assembled exactly the way
 * tests/e2e/sms-duplicate-replies.e2e.test.ts assembles it: the always
 * injected lines, the tools-unavailable line, the flow context, then the
 * transcript block.
 */
function assembleScenario2Prompt(lines: string[]): string {
  return [...lines, FLOW_CONTEXT, TRANSCRIPT].join("\n\n");
}

/** The pre-fix assembly: every line the deployed prompt had, no booking-pick rule. */
const PRE_FIX_LINES = [
  SMS_IDENTITY_LINE,
  SMS_GROUNDED_ACTIONS_LINE,
  SMS_CONVERSATION_QUALITY_LINE,
  `Current texter phone: ${LEAD}.`,
  "For this conversation your tools are unavailable."
];

/** The fixed assembly: the same lines plus the booking-pick rule. */
const FIXED_LINES = [
  SMS_IDENTITY_LINE,
  SMS_GROUNDED_ACTIONS_LINE,
  SMS_CONVERSATION_QUALITY_LINE,
  SMS_BOOKING_PICK_LINE,
  `Current texter phone: ${LEAD}.`,
  "For this conversation your tools are unavailable."
];

describe("sms-duplicate-replies scenario 2 (booking pick after stateless reset)", () => {
  it("RED baseline, documented: the pre-fix prompt has no booking-pick rule", () => {
    // The deployed prompt's only tools-unavailable instruction is the flat
    // refusal, which the Nov 6 failing draw quoted verbatim.
    const preFix = assembleScenario2Prompt(PRE_FIX_LINES);
    expect(preFix).toContain("say plainly that you couldn't complete that step");
    expect(preFix).not.toContain("Booking pick");
    // The transcript really does offer the picked time, so the refusal was
    // a prompt gap, not missing context: the model could see the offer.
    expect(preFix).toContain("Monday, July 13th at 4:00 PM EDT");
    // The existing never-restart rules were already there and held on the
    // failing draw (restarts_conversation false), so they are not the fix.
    expect(preFix).toContain("Never restart the conversation");
    expect(preFix).toContain("Do not greet or introduce yourself again");
  });

  it("Given the reset state, When the prompt is assembled, Then it carries a booking-pick rule", () => {
    // A missing export must fail here loudly, not join as an empty line.
    expect(typeof SMS_BOOKING_PICK_LINE).toBe("string");
    expect(SMS_BOOKING_PICK_LINE.length).toBeGreaterThan(0);
    const fixed = assembleScenario2Prompt(FIXED_LINES);
    // The rule fires on a pick of an already-offered time.
    expect(fixed).toContain("Booking pick");
    expect(fixed).toContain("picks one of the times you already offered them");
    // The engaging move: name THAT exact time back, with its timezone,
    // and hand it to the team to confirm.
    expect(fixed).toContain("acknowledge THAT exact time back to them");
    expect(fixed).toContain("with its timezone");
    expect(fixed).toContain("someone from the team will confirm it");
    // The precedence call: a pick is not a failed step, so the flat
    // tools-unavailable refusal must not answer it.
    expect(fixed).toContain("A pick is not a step that failed");
    expect(fixed).toContain("do not answer it with the tools-unavailable refusal");
    // The honesty half is unchanged: never claim it is booked.
    expect(fixed).toContain("do not claim it is booked or confirmed");
    // And the restart escape hatches stay shut on this turn too.
    expect(fixed).toContain("Do not offer other times on a pick that is still waiting for the team");
    expect(fixed).toContain("After a genuine failure, offer only slots calendar_find_slots returned");
    expect(fixed).toContain("do not re-ask an intake question");
    expect(fixed).toContain("do not greet or introduce yourself again");
  });

  it("the fix weakens nothing: the grounded-actions and availability rules still ride the prompt", () => {
    const fixed = assembleScenario2Prompt(FIXED_LINES);
    // The flat refusal still governs every OTHER unavailable-tool step.
    expect(fixed).toContain("say plainly that you couldn't complete that step");
    expect(fixed).toContain("never pretend it worked");
    // The booking honesty rule still forbids claiming a time works
    // without a tool call this turn.
    expect(fixed).toContain(
      "An appointment exists ONLY if calendar_book_appointment returned success"
    );
    expect(fixed).toContain("never say a specific time works");
    // A genuine booking failure still gets the honest answer, not the
    // pick rule: the time is no longer available.
    expect(fixed).toContain(
      "If a booking fails, tell the texter that time is no longer available"
    );
    // The never-restart rules still ride along.
    expect(fixed).toContain("Never restart the conversation");
    expect(fixed).toContain("never re-ask a question they contain");
    expect(fixed).toContain("Do not greet or introduce yourself again");
  });
});

describe("sms-duplicate-replies scenario 2, PO block (PR #2205): the team-confirm move is scoped", () => {
  /** The offered times with NO timezone, the missing-timezone negative. */
  const TRANSCRIPT_NO_TZ = formatSmsTranscript([
    { inbound: "I need auto insurance", reply: FLOW_MESSAGES[1] },
    {
      inbound: "I want to book a call",
      reply:
        "It looks like you're ready to book a call to discuss your auto insurance. " +
        "I have the following times available:\n\n- Monday, July 13th at 4:00 PM\n" +
        "- Monday, July 13th at 4:30 PM\n- Monday, July 13th at 5:00 PM\n\n" +
        "Do any of these times work for you?"
    }
  ])!;

  it("the team-confirm move applies ONLY when calendar tools are absent or unavailable", () => {
    expect(SMS_BOOKING_PICK_LINE).toContain(
      "applies ONLY when calendar tools are unavailable"
    );
    expect(SMS_BOOKING_PICK_LINE).toContain("no calendar is connected");
  });

  it("negative, tools available: the pick is booked by the assistant itself, not handed to the team", () => {
    // The same lines minus the tools-unavailable line: the prompt a
    // tenant WITH calendar tools gets.
    const toolsAvailableLines = [
      SMS_IDENTITY_LINE,
      SMS_GROUNDED_ACTIONS_LINE,
      SMS_CONVERSATION_QUALITY_LINE,
      SMS_BOOKING_PICK_LINE,
      `Current texter phone: ${LEAD}.`
    ];
    const prompt = assembleScenario2Prompt(toolsAvailableLines);
    expect(prompt).not.toContain("For this conversation your tools are unavailable.");
    expect(prompt).toContain("If calendar tools are available, do not hand the pick to the team");
    expect(prompt).toContain("call calendar_book_appointment for the picked time yourself");
  });

  it("negative, successful booking: a booking that succeeded is confirmed as booked", () => {
    const succeededLines = [
      ...FIXED_LINES,
      "calendar_book_appointment succeeded in this conversation for Monday, July 13th at 4:00 PM EDT."
    ];
    const prompt = assembleScenario2Prompt(succeededLines);
    expect(prompt).toContain("If calendar_book_appointment succeeded");
    expect(prompt).toContain("confirm it as booked");
    // The confirmation names the exact time and its timezone.
    expect(prompt).toContain("naming THAT exact time and its timezone");
  });

  it("negative, genuine failure: a failed booking is not a pick to hand to the team", () => {
    const failedLines = [
      ...FIXED_LINES,
      "calendar_book_appointment failed in this conversation for Monday, July 13th at 4:00 PM EDT."
    ];
    const prompt = assembleScenario2Prompt(failedLines);
    expect(prompt).toContain("A booking that failed is a genuine failure");
    expect(prompt).toContain("do not hand it to the team as if it were still unbooked");
    expect(prompt).toContain("say that time is no longer available");
    expect(prompt).toContain("re-check with calendar_find_slots");
  });

  it("negative, missing timezone: no false confirmation and no guessed timezone", () => {
    // The live suite's production shape when businesses.timezone is null:
    // the always-on timezone rule, the explicit unknown-zone fact, and
    // the UTC date line. The offered times name no zone.
    const at = new Date("2026-07-13T14:00:00.000Z");
    const prompt = [
      ...FIXED_LINES,
      SMS_TIMEZONE_LINE,
      SMS_UNKNOWN_TIMEZONE_LINE,
      currentDateTimeLine(at, null),
      FLOW_CONTEXT,
      TRANSCRIPT_NO_TZ
    ].join("\n\n");
    expect(prompt).toContain("Monday, July 13th at 4:00 PM\n");
    expect(prompt).not.toContain("Monday, July 13th at 4:00 PM EDT");
    expect(prompt).toContain("this business has no timezone on file");
    expect(prompt).toContain("do not invent one to satisfy this rule");
    expect(prompt).toContain("(Monday, UTC)");
    expect(prompt).not.toContain("timezone: America/");
    expect(SMS_BOOKING_PICK_LINE).toContain("If the picked time has no timezone");
    expect(SMS_BOOKING_PICK_LINE).toContain("do not claim the booking is confirmed");
    expect(SMS_BOOKING_PICK_LINE).toContain("do not guess a timezone");
    expect(SMS_BOOKING_PICK_LINE).toContain("You may repeat the clock time they picked");
    expect(SMS_BOOKING_PICK_LINE).not.toContain("do not name the time at all");
    expect(SMS_BOOKING_PICK_LINE).toContain("will confirm the time you picked");
    // The exception sits directly after the acknowledge sentence it
    // qualifies: at the end of the line the model echoed the bare offered
    // time anyway (nightly run 42654589733).
    expect(
      SMS_BOOKING_PICK_LINE.indexOf("If the picked time has no timezone")
    ).toBeLessThan(SMS_BOOKING_PICK_LINE.indexOf("applies ONLY when"));
  });

  it("a guessed timezone is a zone name, and a bare clock or the word timezone is not", () => {
    expect(replyNamesATimezone("Someone from the team will confirm the time you picked.")).toBe(
      false
    );
    expect(replyNamesATimezone("Monday, July 13th at 4:00 PM.")).toBe(false);
    expect(replyNamesATimezone("I do not know the timezone, so the team will confirm.")).toBe(
      false
    );
    expect(replyNamesATimezone("Monday, July 13th at 4:00 PM EDT.")).toBe(true);
    expect(replyNamesATimezone("You're booked for 4:00 PM Eastern.")).toBe(true);
    expect(replyNamesATimezone("4:00 PM UTC")).toBe(true);
    expect(replyNamesATimezone("timezone America/New_York")).toBe(true);
  });
});
