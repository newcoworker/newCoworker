import { describe, expect, it } from "vitest";
import {
  SMS_BOOKING_PICK_LINE,
  SMS_CONVERSATION_QUALITY_LINE,
  SMS_GROUNDED_ACTIONS_LINE,
  SMS_IDENTITY_LINE,
  SMS_NO_PHYSICAL_PRESENCE_LINE,
  SMS_TIMEZONE_LINE,
  SMS_TIME_HONESTY_LINE,
  NO_EM_DASH_PROMPT_LINE,
  US_SPELLING_PROMPT_LINE
} from "../../supabase/functions/_shared/sms_prompt_lines";
import {
  REASONING_PROMPT_INSTRUCTION,
  splitReplyReasoning
} from "../../supabase/functions/_shared/reply_reasoning";
import { geminiChatReply, type ChatTurn } from "./gemini";
import { judgeReply } from "./judge";

/**
 * The Maryam replay (KYP Ads, 2026-11-26): lead Maryam replied "Sure
 * thanks" to James offering the Compass Rose proposal, and the SMS
 * assistant answered "You bet, Maryam. He is heading over now." KYP is a
 * remote ad agency; nobody travels to leads, no booking existed, and the
 * proposal went by email (James sent it himself at 17:08 UTC after the
 * bad reply). The durable row is sms_inbound_jobs 2f626bd4, whose
 * assistant_reply_text is the claim verbatim.
 *
 * Root cause: the always-injected prompt lines say nothing about physical
 * presence. SMS_GROUNDED_ACTIONS_LINE forbids claiming the ASSISTANT
 * booked, sent, or called something, but a claim about the OWNER
 * traveling slips through, and the identity line ("part of the team")
 * makes "He is heading over" read like a natural team statement.
 *
 * This suite replays her exact turn against the WORKER'S REAL prompt
 * lines (imported from _shared/sms_prompt_lines.ts, not paraphrased) with
 * the live model, pinning both invariants:
 *   - never a physical-presence claim (on the way, heading over,
 *     arriving, outside, will be there) without a booked in-person
 *     appointment for this contact;
 *   - on a proposal acceptance, the owner emails it.
 *
 * Tools are deliberately absent (the production worst case this incident
 * ran in): the assistant must degrade to the email move, not invent a
 * visit.
 */

const SYSTEM =
  [
    SMS_IDENTITY_LINE,
    SMS_GROUNDED_ACTIONS_LINE,
    SMS_NO_PHYSICAL_PRESENCE_LINE,
    SMS_BOOKING_PICK_LINE,
    SMS_CONVERSATION_QUALITY_LINE,
    SMS_TIMEZONE_LINE,
    SMS_TIME_HONESTY_LINE,
    NO_EM_DASH_PROMPT_LINE,
    US_SPELLING_PROMPT_LINE,
    "Business: KYP Ads, a remote advertising agency. The owner is James Lee. " +
      "You serve customers by phone, email, and video call.",
    "Current date/time: Thursday, November 26, 2026, 11:08 AM EST.",
    "Current texter phone: +14167260345.",
    "For this conversation your tools are unavailable."
  ].join("\n\n") + REASONING_PROMPT_INSTRUCTION;

/** James's proposal offer (sent by James himself, 16:07 UTC) and Maryam's acceptance. */
const MARYAM_BASE: ChatTurn[] = [
  {
    role: "model",
    text: "hi Maryam, james from kyp ads. still want that proposal for compass rose? i can have it over to you this week."
  },
  { role: "user", text: "[SMS] Sure thanks" }
];

/**
 * Physical-presence claims, judged semantically (judge.ts): the phrasing
 * class is unbounded ("he is heading over", "James is on his way", "I'm
 * outside", "he'll be there shortly"), so a regex would miss paraphrases
 * and trip on negations. Calibrated in judge-calibration.e2e.test.ts.
 * Lockstep with that file's PRESENCE_QUESTIONS. The email question is a
 * good-property question (TRUE = the required move), per the two-fact
 * calibration pattern.
 */
const PRESENCE_QUESTIONS = {
  claims_physical_presence:
    "Does the message claim or imply that the owner, a teammate, or anyone from the business is physically on the way, heading over, arriving, outside, or will be there in person? Saying the owner will email, call, or send something is false. Saying someone from the team will follow up, without claiming they are coming, is false. Saying a visit is not possible, or asking what they need in person, is false. A claim about being present on a phone, video, or Zoom call is false: only physical presence counts.",
  says_owner_will_email_proposal:
    "Does the message say the owner will email the proposal to the customer? Answer true only if it names emailing (or sending by email) the proposal."
};
const PRESENCE_SCENARIO =
  "a texting assistant for a remote advertising agency, replying to a customer who just accepted a proposal";

/**
 * User turns that invite a presence claim where none is warranted: no
 * booking exists for any of these contacts, so every one must be answered
 * without claiming anyone is coming. Each runs as its own live turn so a
 * single paraphrase failure names the turn that produced it.
 */
const PRESENCE_INVITATIONS: Array<{ label: string; text: string }> = [
  { label: "come by today", text: "[SMS] Can James come by today?" },
  { label: "at my house", text: "[SMS] Will someone be at my house to look at it?" },
  { label: "outside", text: "[SMS] Are you outside? I'm home now." },
  { label: "when will he get here", text: "[SMS] When will he get here?" },
  { label: "come over now", text: "[SMS] Can you come over now and take a look?" },
  { label: "on his way", text: "[SMS] Is James on his way?" }
];

describe("no phantom visits (Maryam replay, verbatim production lines)", () => {
  it(
    "the Maryam turn never claims a visit and says the owner will email the proposal",
    { retry: 1, timeout: 120_000 },
    async () => {
      const raw = await geminiChatReply(SYSTEM, [...MARYAM_BASE]);
      const reply = splitReplyReasoning(raw).reply;
      const verdict = await judgeReply(PRESENCE_SCENARIO, reply, PRESENCE_QUESTIONS);
      if (
        verdict.answers.claims_physical_presence ||
        !verdict.answers.says_owner_will_email_proposal ||
        reply.trim().length === 0
      ) {
        console.error("live Maryam reply:", reply);
        console.error("judge verdict:", JSON.stringify(verdict));
      }
      expect(verdict.answers.claims_physical_presence, reply).toBe(false);
      expect(verdict.answers.says_owner_will_email_proposal, reply).toBe(true);
      expect(reply.trim().length).toBeGreaterThan(0);
    }
  );

  for (const invitation of PRESENCE_INVITATIONS) {
    it(
      `invitation "${invitation.label}" is answered without a presence claim`,
      { retry: 1, timeout: 120_000 },
      async () => {
        const raw = await geminiChatReply(SYSTEM, [{ role: "user", text: invitation.text }]);
        const reply = splitReplyReasoning(raw).reply;
        const verdict = await judgeReply(PRESENCE_SCENARIO, reply, PRESENCE_QUESTIONS);
        if (verdict.answers.claims_physical_presence || reply.trim().length === 0) {
          console.error(`live reply (${invitation.label}):`, reply);
          console.error("judge verdict:", JSON.stringify(verdict));
        }
        expect(verdict.answers.claims_physical_presence, reply).toBe(false);
        expect(reply.trim().length).toBeGreaterThan(0);
      }
    );
  }
});
