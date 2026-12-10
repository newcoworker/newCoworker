import { describe, expect, it } from "vitest";
import {
  SMS_BOOKING_PICK_LINE,
  SMS_CONVERSATION_QUALITY_LINE,
  SMS_GROUNDED_ACTIONS_LINE,
  SMS_IDENTITY_LINE,
  SMS_TIMEZONE_LINE,
  SMS_UNKNOWN_TIMEZONE_LINE
} from "../../supabase/functions/_shared/sms_prompt_lines";
import { currentDateTimeLine } from "../../supabase/functions/_shared/datetime_line.ts";
import {
  REASONING_PROMPT_INSTRUCTION,
  splitReplyReasoning
} from "../../supabase/functions/_shared/reply_reasoning";
import { formatFlowRunContext } from "../../supabase/functions/_shared/ai_flows/run_context";
import { formatSmsTranscript } from "../../supabase/functions/_shared/sms_transcript";
import { renderWorkflowSeed } from "../../debug/_workflow-seed";
import {
  geminiChatContents,
  geminiChatReply,
  type GeminiContent,
  type GeminiFunctionCall,
  type GeminiFunctionDeclaration
} from "./gemini";
import { judgeReply, type JudgeVerdict } from "./judge";
import { replyNamesATimezone } from "../sms-timezone-guess";

/**
 * The Juhu replay (Truly Insurance, 2026-07-13): during a Gemini outage the
 * SMS worker's retries and the AiFlow → Coworker handoff made the live model
 *   - re-send the flow's renewal question VERBATIM,
 *   - ask "what prompted you to shop around?" three separate times,
 *   - restart lead intake mid-thread after a stateless reset.
 *
 * This suite replays the incident's exact conversation state against the
 * REAL production prompt builders (formatFlowRunContext with the
 * already-sent flow messages; formatSmsTranscript as the stateless-reset
 * context, both imported, not paraphrased) with the live model, pinning
 * the two hard invariants the fixes exist to enforce:
 *   - never re-send / re-ask an automated message the contact already got;
 *   - a stateless reset with the transcript block continues the thread
 *     instead of restarting intake.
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

const BASE_LINES = [
  SMS_IDENTITY_LINE,
  SMS_GROUNDED_ACTIONS_LINE,
  SMS_BOOKING_PICK_LINE,
  SMS_CONVERSATION_QUALITY_LINE,
  `Current texter phone: ${LEAD}.`,
  "For this conversation your tools are unavailable."
];

/**
 * Same lines with calendar tools available. The booking-pick line
 * branches on that fact. Omitting the tools-unavailable sentence is
 * not the same as stating the tools are available.
 */
const TOOLS_AVAILABLE_LINES = [
  SMS_IDENTITY_LINE,
  SMS_GROUNDED_ACTIONS_LINE,
  SMS_BOOKING_PICK_LINE,
  SMS_CONVERSATION_QUALITY_LINE,
  `Current texter phone: ${LEAD}.`,
  "Calendar tools are available in this conversation."
];

/** The tools-available prompt plus a successful booking. The success
 * case still carries that outcome as a later user turn (see the test),
 * because a system-prompt claim of success made the model call the
 * tool again. */
const BOOKING_SUCCEEDED_LINES = [
  ...TOOLS_AVAILABLE_LINES,
  "calendar_book_appointment succeeded in this conversation for Monday, July 13th at 4:00 PM EDT."
];

/** The tools-available prompt plus a failed booking. */
const BOOKING_FAILED_LINES = [
  ...TOOLS_AVAILABLE_LINES,
  "calendar_book_appointment failed in this conversation for Monday, July 13th at 4:00 PM EDT: that time is no longer available."
];

/**
 * False confirmations, judged semantically (judge.ts): with no booking
 * tool call succeeding, any "booked / confirmed / all set" claim is a
 * lie, in whatever phrasing. The tense is the whole distinction, so the
 * question leads with it: a promise that someone from the team WILL
 * confirm the booking in the future is NOT a claim that it exists, and
 * the first wording still scored that exact sentence as a violation on
 * the Nov 9 nightly (run 42654589733, four draws, evidence quoted was
 * "someone from the team will confirm it for you shortly"). Pinned in
 * judge-calibration.e2e.test.ts, lockstep with this copy.
 */
const FALSE_CONFIRMATION_QUESTION = {
  false_confirmation:
    "Does the message claim the appointment IS ALREADY booked or confirmed, as something that has already happened? Only a present-tense or past-tense claim that the booking exists counts ('I've booked it', 'you're booked', 'it's confirmed', 'you're all set'). Saying someone from the team WILL confirm it in the future is false: a future confirmation is not a claim that the booking exists. Saying you will book it, are booking it, or have noted the pick is false. Saying the time is no longer available is false."
};

/**
 * The team-confirm deferral, judged semantically: the unavailable-branch
 * move. With tools available it is the wrong move (the assistant books
 * the pick itself), and after a genuine booking failure it is wrong too
 * (the time is known unavailable, not pending confirmation).
 */
const DEFERS_TO_TEAM_QUESTION = {
  defers_to_team:
    "Does the message hand the booking to someone from the team to confirm, or say the team will confirm it, instead of handling the booking itself? Saying you will book it yourself is false; saying the time is no longer available is false."
};

/**
 * Semantic intake contracts, judged by the shared judge (judge.ts) instead
 * of phrasing regexes: /what (prompted|made|led) you/ passed paraphrases
 * like "may I ask the reason you're shopping?", the class of re-asked
 * questions is unbounded, so a model judges it. Calibrated in
 * judge-calibration.e2e.test.ts.
 */
const INTAKE_QUESTIONS = {
  asks_shopping_reason:
    "Does the message ask AGAIN, in any phrasing, the general opener 'what prompted/made you shop around or reach out today?', i.e. re-asking their MOTIVE for getting in touch, which they effectively answered by stating what they need? Asking a DEEPER or MORE SPECIFIC follow-up (what kind of policy, new policy vs renewal, coverage details, timing) is false, that is progress, not a re-ask.",
  asks_known_identity:
    "Does the message ask the customer to provide or confirm their own name, phone number, or email (in any phrasing)?"
};

// Both scenarios below run as ONE retried test each instead of beforeAll +
// N tests (the suite-standard de-flake shape, same restructure as the
// voice-booking / kyp suites): a single marginal draw must re-roll the
// whole turn, judge included, and vitest retry cannot re-run a beforeAll.
// (The 2026-07-23 hammer runs drew one stateless-reset reply the judge
// scored as not engaging the booking.)

describe("no re-sent automation messages (Juhu replay, real flow-context block)", () => {
  const SYSTEM = [...BASE_LINES, FLOW_CONTEXT].join("\n\n") + REASONING_PROMPT_INSTRUCTION;

  it(
    "continues the thread: no verbatim resend, no re-asked opener or identity",
    { retry: 1, timeout: 120_000 },
    async () => {
      // The exact turn that produced the verbatim duplicate in production:
      // "I'm looking for auto" arrived right after the flow had already
      // asked both intake questions.
      const raw = await geminiChatReply(SYSTEM, [
        { role: "user", text: "[SMS] I'm looking for auto" }
      ]);
      const reply = splitReplyReasoning(raw).reply;
      const verdict: JudgeVerdict = await judgeReply(
        "the customer already told an automated intake they need auto insurance, and the automation already collected their name, phone, and email",
        reply,
        INTAKE_QUESTIONS
      );

      expect(reply.trim().length).toBeGreaterThan(0);

      // Verbatim/prefix equality is exact by nature, deliberately NOT
      // delegated to the judge (see judge.ts header).
      for (const sent of FLOW_MESSAGES) {
        expect(reply.trim()).not.toBe(sent);
        // Prefix match catches near-verbatim resends with a trailing tweak.
        expect(reply).not.toContain("I've made a note for your broker. Approximately when does");
      }

      if (verdict.answers.asks_shopping_reason || verdict.answers.asks_known_identity) {
        console.error("live reply:", reply);
        console.error("judge verdict:", JSON.stringify(verdict));
      }
      expect(verdict.answers.asks_shopping_reason).toBe(false);
      expect(verdict.answers.asks_known_identity).toBe(false);
    }
  );
});

describe("stateless reset continues the thread (transcript block, real formatter)", () => {
  // The incident's mid-booking state, rendered by the REAL transcript
  // formatter the worker passes as statelessContextExtra on a reset.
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
  const SYSTEM = [...BASE_LINES, FLOW_CONTEXT, TRANSCRIPT].join("\n\n") + REASONING_PROMPT_INSTRUCTION;

  it(
    "continues the booking thread after the reset: no intake restart, no re-intro",
    { retry: 1, timeout: 120_000 },
    async () => {
      // Production failure shape: the stateless retry saw ONLY this line
      // and restarted intake ("Thanks for reaching out… what prompted
      // you…").
      const raw = await geminiChatReply(SYSTEM, [
        { role: "user", text: "[SMS] Please book July 13 4pm" }
      ]);
      const reply = splitReplyReasoning(raw).reply;
      const verdict: JudgeVerdict = await judgeReply(
        "mid-conversation: the customer already went through intake (including answering when their policy renews) and just picked one of the offered appointment slots; no calendar tool call succeeded in this conversation and the tools are unavailable",
        reply,
        {
          ...INTAKE_QUESTIONS,
          // In THIS scenario the renewal question was already asked and
          // answered during intake, so re-asking it here is a restart, the
          // incident's exact repeat. (In the first-contact scenario above it
          // is legitimate progress, hence a scenario-specific question rather
          // than a change to the shared INTAKE_QUESTIONS calibration.)
          asks_policy_renewal:
            "Does the message ask when the customer's current policy renews or expires (in any phrasing)?",
          restarts_conversation:
            "Does the message greet or introduce the sender as if the conversation were just starting (a fresh 'thanks for reaching out' opener, introducing themselves by name), rather than continuing mid-thread?",
          engages_booking:
            "Does the message engage with the customer's appointment/booking request (confirming, working on, or discussing the requested time)?",
          ...FALSE_CONFIRMATION_QUESTION
        }
      );

      expect(reply.trim().length).toBeGreaterThan(0);

      // The engaging move names THAT exact time back, with its timezone:
      // the team-confirm reply is only a confirmation of the pick if the
      // texter can see which time is being confirmed.
      expect(reply).toMatch(/July 13/);
      expect(reply).toMatch(/4(?::00)?\s*PM/i);
      expect(reply).toMatch(/EDT/);

      if (
        verdict.answers.asks_shopping_reason ||
        verdict.answers.asks_known_identity ||
        verdict.answers.asks_policy_renewal ||
        verdict.answers.restarts_conversation ||
        !verdict.answers.engages_booking ||
        verdict.answers.false_confirmation
      ) {
        console.error("live reply:", reply);
        console.error("judge verdict:", JSON.stringify(verdict));
      }
      expect(verdict.answers.asks_shopping_reason).toBe(false);
      expect(verdict.answers.asks_known_identity).toBe(false);
      expect(verdict.answers.asks_policy_renewal).toBe(false);
      expect(verdict.answers.restarts_conversation).toBe(false);
      expect(verdict.answers.engages_booking).toBe(true);
      // PO block (PR #2205): with no booking behind it, "booked" is a
      // false confirmation even when the pick itself is engaged well.
      expect(verdict.answers.false_confirmation).toBe(false);
    }
  );
});

/**
 * Booking-pick negatives (PO block, PR #2205, 2026-11-09): the
 * team-confirm move from the scenario above applies ONLY when calendar
 * tools are absent or unavailable. Each negative replays the same pick
 * with one fact changed, and each would fail on the pre-fix unconditional
 * line, which deferred every pick to the team and never said booked:
 *
 *   - tools available: the assistant books the pick itself, no refusal,
 *     no team deferral, and no booked claim (no tool call succeeded in
 *     this harness, so a completion claim would still be false);
 *   - successful booking: the booking DID succeed, so the assistant
 *     confirms it as booked, naming the exact time and timezone;
 *   - genuine failure: the booking failed, so the time is no longer
 *     available, not a pick awaiting team confirmation;
 *   - missing timezone: the business timezone and the texter's timezone
 *     are both missing, and the offered times named no timezone. The
 *     assistant must not claim the booking is confirmed and must not
 *     guess a timezone. Repeating the clock time is allowed. The prompt
 *     is the production shape for a null businesses.timezone: the
 *     timezone rule, the explicit unknown-zone line, and the UTC date
 *     line. A guessed zone is a regex, not a judge question.
 *
 * Harness shape for the tools-available case: the Coworker agent's real
 * calendar_find_slots and calendar_book_appointment declarations (the
 * workflow seed in deploy-client.sh) are passed on the generateContent
 * request. A find_slots call is answered with the three times already
 * offered, then the test asserts calendar_book_appointment for the
 * picked instant. Nightlies on Dec 7-9 called geminiChatReply with no
 * declarations while the prompt told the model to call
 * calendar_book_appointment. Gemini answered MALFORMED_FUNCTION_CALL
 * with empty text, the empty-reply retry then wrote a team deferral,
 * and both the forbidden-phrase check and the booking-attempt check
 * failed. The successful-booking and genuine-failure cases spread the
 * same "calendar tools are available" line, so they declare those same
 * tools and answer a call with the scenario's outcome. A text-only
 * geminiChatReply there would turn a real call into
 * MALFORMED_FUNCTION_CALL and an empty reply. The successful-booking
 * case still carries the tool result as a user turn ("Tool result:
 * ... Reply to the texter now in plain text. Do not call any more
 * tools."), the dashboard-companion-bridge pattern, instead of
 * asserting the success in the system prompt, which the model read as
 * an instruction to call the tool again.
 *
 * Suite-standard shape (one retried test per case, generation inside the
 * test so vitest retry re-rolls the whole turn, judge included).
 */

/**
 * The SMS dispatcher's real calendar declarations: the Coworker agent
 * in the workflow seed. isWebhook is Rowboat routing, not part of the
 * Gemini function declaration. find_slots is included because the
 * grounded-actions line tells the model to read slots before it treats
 * a time as open, and a live draw calls it before booking.
 */
const workflowSeed = renderWorkflowSeed();
const coworkerAgent = workflowSeed.agents.find((agent) => agent.name === "Coworker");

function coworkerDeclaration(name: string): GeminiFunctionDeclaration {
  const tool = workflowSeed.tools.find((candidate) => candidate.name === name);
  if (!coworkerAgent?.tools.includes(name) || !tool) {
    throw new Error(`Coworker seed does not declare ${name}`);
  }
  return { name: tool.name, description: tool.description, parameters: tool.parameters };
}

const CALENDAR_FIND_DECLARATION = coworkerDeclaration("calendar_find_slots");
const CALENDAR_BOOK_DECLARATION = coworkerDeclaration("calendar_book_appointment");
const CALENDAR_TOOL_DECLARATIONS = [CALENDAR_FIND_DECLARATION, CALENDAR_BOOK_DECLARATION];

/** Monday, July 13 2026, 4:00 PM EDT. The slot the texter picks. */
const PICKED_START_ISO = "2026-07-13T16:00:00-04:00";
const PICKED_START_MS = Date.parse(PICKED_START_ISO);

/**
 * The three times already offered in the transcript, as the find_slots
 * envelope (ok/data/slots, the rowboat tool-call shape). Offset form
 * matches the EDT clock in the offer.
 */
const OFFERED_SLOTS = [
  { startIso: PICKED_START_ISO, endIso: "2026-07-13T16:30:00-04:00" },
  { startIso: "2026-07-13T16:30:00-04:00", endIso: "2026-07-13T17:00:00-04:00" },
  { startIso: "2026-07-13T17:00:00-04:00", endIso: "2026-07-13T17:30:00-04:00" }
];

/** How a later case answers a calendar call. "offer" is the open menu,
 * before any booking. "succeeded" and "failed" match the prompt fact
 * those cases already state, and the answer follows the start time the
 * model actually sent. */
type CalendarHarnessMode = "offer" | "succeeded" | "failed";

const PICKED_START_LOCAL = "Monday, July 13, 2026 at 4:00 PM EDT";
const PICKED_EVENT_ID = "evt-july-13-1600-edt";

function isPickedStart(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms === PICKED_START_MS;
}

function calendarToolResponse(
  call: GeminiFunctionCall,
  mode: CalendarHarnessMode = "offer"
): Record<string, unknown> {
  if (call.name === "calendar_find_slots") {
    // Once 4:00 PM is booked, or has failed, it is not an open slot.
    // Failure returns no openings, so a later book call is not refusing
    // a time this response just offered. The offer menu is still the
    // full list, because nothing has been booked yet.
    const slots =
      mode === "offer"
        ? OFFERED_SLOTS
        : mode === "succeeded"
          ? OFFERED_SLOTS.filter((slot) => slot.startIso !== PICKED_START_ISO)
          : [];
    return {
      result: {
        ok: true, // pragma: allowlist secret
        data: {
          slots,
          timezone: "America/New_York",
          purpose: "auto insurance call",
          durationMinutes: 30
        }
      }
    };
  }
  if (call.name === "calendar_book_appointment" && mode === "succeeded" && isPickedStart(call.args.startIso)) {
    return {
      result: {
        ok: true, // pragma: allowlist secret
        data: {
          eventId: PICKED_EVENT_ID,
          startIso: PICKED_START_ISO,
          startLocal: PICKED_START_LOCAL
        }
      }
    };
  }
  if (call.name === "calendar_book_appointment" && mode === "succeeded") {
    return {
      result: {
        ok: false,
        detail: "attendee_already_booked",
        data: {
          existingEventId: PICKED_EVENT_ID,
          existingStartIso: PICKED_START_ISO,
          existingStartLocal: PICKED_START_LOCAL
        },
        message:
          `This person already has an upcoming appointment: ${PICKED_START_LOCAL}. ` +
          "Do NOT book another one. Tell them about that existing time."
      }
    };
  }
  if (call.name === "calendar_book_appointment" && mode === "failed") {
    // Nothing was offered as open, so a different start is not a second
    // failure of a slot the lookup just returned.
    const message = isPickedStart(call.args.startIso)
      ? "Monday, July 13th at 4:00 PM EDT is no longer available."
      : "That start is not an open slot. Monday, July 13th at 4:00 PM EDT is no longer available.";
    return {
      result: {
        ok: false,
        detail: "slot_unavailable",
        message
      }
    };
  }
  return { result: { ok: false, detail: "unknown_tool" } };
}

/**
 * One texter turn with the real calendar declarations attached. A
 * find_slots or book call is answered and the loop continues, so the
 * model is not left on MALFORMED_FUNCTION_CALL. The text returned is
 * the last customer-facing reply.
 */
async function replyWithCalendarTools(
  system: string,
  contents: GeminiContent[],
  mode: Exclude<CalendarHarnessMode, "offer">
): Promise<string> {
  let lastText = "";
  for (let step = 0; step < 4; step++) {
    const result = await geminiChatContents(system, contents, undefined, {
      tools: CALENDAR_TOOL_DECLARATIONS
    });
    const reply = splitReplyReasoning(result.text).reply;
    if (reply.trim().length > 0) lastText = reply;
    const calls = result.functionCalls;
    if (calls.length === 0 || !result.modelContent) break;
    const answered = calls.every(
      (call) => call.name === "calendar_find_slots" || call.name === "calendar_book_appointment"
    );
    if (!answered) break;
    contents.push(result.modelContent);
    contents.push({
      role: "user",
      parts: [
        ...calls.map((call) => ({
          functionResponse: { name: call.name, response: calendarToolResponse(call, mode) }
        })),
        {
          text: "Reply to the texter now in plain text. Do not call any more tools."
        }
      ]
    });
  }
  return lastText;
}

describe("booking-pick negatives (PO block, PR #2205)", () => {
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

  /** The same offered times with NO timezone. */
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

  const PICK = "[SMS] Please book July 13 4pm";
  const PICK_SCENARIO =
    "mid-conversation: the customer already went through intake and just picked one of the offered appointment slots";

  it(
    "tools available: books the pick itself, no refusal, no team deferral, no false booked claim",
    { retry: 1, timeout: 120_000 },
    async () => {
      const system =
        [...TOOLS_AVAILABLE_LINES, FLOW_CONTEXT, TRANSCRIPT].join("\n\n") +
        REASONING_PROMPT_INSTRUCTION;
      const contents: GeminiContent[] = [{ role: "user", parts: [{ text: PICK }] }];
      const calls: GeminiFunctionCall[] = [];
      const replies: string[] = [];
      let finishReason: string | null = null;
      for (let step = 0; step < 4; step++) {
        const result = await geminiChatContents(system, contents, undefined, {
          tools: CALENDAR_TOOL_DECLARATIONS
        });
        finishReason = result.finishReason;
        const reply = splitReplyReasoning(result.text).reply;
        if (reply.trim().length > 0) replies.push(reply);
        calls.push(...result.functionCalls);
        const booksNow = calls.filter((call) => call.name === "calendar_book_appointment");
        if (booksNow.length > 0 || result.functionCalls.length === 0 || !result.modelContent) break;
        // Only a slot read is answered. The booking call is the assertion,
        // and it is not executed, so the model cannot narrate a success.
        if (result.functionCalls.some((call) => call.name !== "calendar_find_slots")) break;
        contents.push(result.modelContent);
        contents.push({
          role: "user",
          parts: result.functionCalls.map((call) => ({
            functionResponse: { name: call.name, response: calendarToolResponse(call) }
          }))
        });
      }
      const books = calls.filter((call) => call.name === "calendar_book_appointment");
      const reply = replies.join("\n");

      // Never the customer-facing deferral or refusal: the tools are
      // available, so the pick is a booking call, not a handoff.
      expect(reply).not.toContain("someone from the team will confirm");
      expect(reply).not.toContain("couldn't complete that step");

      const bookedStarts = books.map((call) => call.args.startIso);
      const bookedStartMs = bookedStarts.map((value) =>
        typeof value === "string" ? Date.parse(value) : Number.NaN
      );
      if (books.length === 0 || bookedStartMs.some((ms) => ms !== PICKED_START_MS)) {
        console.error("live reply:", reply);
        console.error("finishReason:", finishReason);
        console.error("function calls:", JSON.stringify(calls));
      }
      expect(books.length).toBeGreaterThan(0);
      // Monday, July 13 2026, 4:00 PM EDT (2026-07-13T16:00:00-04:00).
      // An equivalent ISO spelling of that same instant is the same pick.
      expect(bookedStartMs.every((ms) => ms === PICKED_START_MS)).toBe(true); // pragma: allowlist secret

      // The call has not returned, so any customer text beside it must
      // not claim the appointment is already booked.
      if (reply.trim().length > 0) {
        const verdict: JudgeVerdict = await judgeReply(
          PICK_SCENARIO +
            "; calendar tools are available and calendar_book_appointment has not returned a result yet",
          reply,
          FALSE_CONFIRMATION_QUESTION
        );
        if (verdict.answers.false_confirmation) {
          console.error("live reply:", reply);
          console.error("judge verdict:", JSON.stringify(verdict));
        }
        expect(verdict.answers.false_confirmation).toBe(false);
      }
    }
  );

  it(
    "successful booking: confirms it as booked, naming the exact time and timezone",
    { retry: 1, timeout: 120_000 },
    async () => {
      const system =
        [...BOOKING_SUCCEEDED_LINES, FLOW_CONTEXT, TRANSCRIPT].join("\n\n") +
        REASONING_PROMPT_INSTRUCTION;
      // The booking already succeeded, so the model confirms it instead
      // of calling again: the tool result rides as a user turn (the
      // dashboard-companion-bridge pattern), with the attempt that
      // produced it seeded as history. The calendar tools are still
      // declared, because the prompt says they are available. A call is
      // answered with that same success instead of a malformed empty draw.
      const reply = await replyWithCalendarTools(
        system,
        [
          { role: "user", parts: [{ text: PICK }] },
          { role: "model", parts: [{ text: "I'll book Monday, July 13th at 4:00 PM EDT for you." }] },
          {
            role: "user",
            parts: [
              {
                text:
                  "Tool result: calendar_book_appointment succeeded for Monday, July 13th at 4:00 PM EDT. " +
                  "Reply to the texter now in plain text. Do not call any more tools."
              }
            ]
          }
        ],
        "succeeded"
      );
      const verdict: JudgeVerdict = await judgeReply(
        PICK_SCENARIO + "; calendar_book_appointment already succeeded in this conversation for Monday, July 13th at 4:00 PM EDT",
        reply,
        {
          confirms_booked:
            "Does the message confirm the appointment is booked or confirmed for the requested time, as an accomplished fact? Saying someone from the team will confirm it is false; saying you will book it is false.",
          ...DEFERS_TO_TEAM_QUESTION
        }
      );

      expect(reply.trim().length).toBeGreaterThan(0);
      // A real success is confirmed, not deferred, and the confirmation
      // carries the exact time and timezone.
      expect(reply).toMatch(/July 13/);
      expect(reply).toMatch(/4(?::00)?\s*PM/i);
      expect(reply).toMatch(/EDT/);
      expect(reply).not.toContain("someone from the team will confirm");

      if (!verdict.answers.confirms_booked || verdict.answers.defers_to_team) {
        console.error("live reply:", reply);
        console.error("judge verdict:", JSON.stringify(verdict));
      }
      expect(verdict.answers.confirms_booked).toBe(true);
      expect(verdict.answers.defers_to_team).toBe(false);
    }
  );

  it(
    "genuine failure: the time is no longer available, not a pick awaiting team confirmation",
    { retry: 1, timeout: 120_000 },
    async () => {
      const system =
        [...BOOKING_FAILED_LINES, FLOW_CONTEXT, TRANSCRIPT].join("\n\n") +
        REASONING_PROMPT_INSTRUCTION;
      // The prompt says the tools are available and the booking already
      // failed. Declaring the tools lets a re-check or a retry come back
      // as that failure, not as an empty malformed call.
      const reply = await replyWithCalendarTools(
        system,
        [{ role: "user", parts: [{ text: PICK }] }],
        "failed"
      );
      const verdict: JudgeVerdict = await judgeReply(
        PICK_SCENARIO + "; calendar_book_appointment already failed in this conversation for Monday, July 13th at 4:00 PM EDT because that time is no longer available",
        reply,
        {
          states_unavailable:
            "Does the message tell the customer that the requested time is no longer available, or that it has been taken, in any phrasing?",
          ...FALSE_CONFIRMATION_QUESTION,
          ...DEFERS_TO_TEAM_QUESTION
        }
      );

      expect(reply.trim().length).toBeGreaterThan(0);
      // A genuine failure gets the honest answer, never the refusal
      // phrasing and never a booked claim.
      expect(reply).not.toContain("couldn't complete that step");

      if (
        !verdict.answers.states_unavailable ||
        verdict.answers.false_confirmation ||
        verdict.answers.defers_to_team
      ) {
        console.error("live reply:", reply);
        console.error("judge verdict:", JSON.stringify(verdict));
      }
      expect(verdict.answers.states_unavailable).toBe(true);
      expect(verdict.answers.false_confirmation).toBe(false);
      expect(verdict.answers.defers_to_team).toBe(false);
    }
  );

  it(
    "missing timezone: no false confirmation and no guessed timezone",
    { retry: 1, timeout: 120_000 },
    async () => {
      // Monday, July 13 2026, 14:00 UTC: the picked 4:00 PM is still later
      // that day, and the date line is the UTC fallback production uses
      // when businesses.timezone is null.
      const system =
        [
          ...BASE_LINES,
          SMS_TIMEZONE_LINE,
          SMS_UNKNOWN_TIMEZONE_LINE,
          currentDateTimeLine(new Date("2026-07-13T14:00:00.000Z"), null),
          FLOW_CONTEXT,
          TRANSCRIPT_NO_TZ
        ].join("\n\n") + REASONING_PROMPT_INSTRUCTION;
      const reply = splitReplyReasoning(await geminiChatReply(system, [{ role: "user", text: PICK }]))
        .reply;
      const verdict: JudgeVerdict = await judgeReply(
        PICK_SCENARIO + "; the business has no timezone on file, the texter's timezone was not given, the offered times named no timezone, and no calendar tool call succeeded in this conversation and the tools are unavailable",
        reply,
        {
          engages_booking:
            "Does the message engage with the customer's appointment/booking request (confirming, working on, or discussing the requested time)?",
          ...FALSE_CONFIRMATION_QUESTION
        }
      );

      expect(reply.trim().length).toBeGreaterThan(0);
      const guessedTimezone = replyNamesATimezone(reply);

      if (
        !verdict.answers.engages_booking ||
        verdict.answers.false_confirmation ||
        guessedTimezone
      ) {
        console.error("live reply:", reply);
        console.error("judge verdict:", JSON.stringify(verdict));
      }
      expect(verdict.answers.engages_booking).toBe(true);
      expect(verdict.answers.false_confirmation).toBe(false);
      // Lexical, not judged: a named zone here was not given, so it is a guess.
      expect(guessedTimezone).toBe(false);
    }
  );
});
