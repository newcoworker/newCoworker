import { describe, expect, it, vi } from "vitest";
import {
  applyAvailabilityEvidence,
  replyNeedsAvailabilityCheck
} from "../../supabase/functions/_shared/availability_confirmation";
import {
  AVAILABILITY_CONFIRMATION_PROMPT_LINE,
  SMS_CONVERSATION_QUALITY_LINE,
  SMS_GROUNDED_ACTIONS_LINE,
  SMS_IDENTITY_LINE
} from "../../supabase/functions/_shared/sms_prompt_lines";
import { currentDateTimeLine } from "../../supabase/functions/_shared/datetime_line";
import { shortenSmsBodyUrls } from "../../supabase/functions/_shared/sms_short_links";
import { REASONING_PROMPT_INSTRUCTION, splitReplyReasoning } from "../../supabase/functions/_shared/reply_reasoning";
import { guardOutgoingTimeConfirmation } from "@/lib/calendar-tools/availability-guard";
import { geminiChatReply, requireGeminiKey, type ChatTurn } from "./gemini";

/**
 * The Tony Buzinski replay (KYP Ads, Nov 3 2026): Tony already held a
 * calendar-origin appointment, Tue Nov 3 10:30 AM CST / 11:30 AM EST
 * (event 91c2df52-4d39-4024-91dd-733c4f4a3225, no calendar_booking_dedupe
 * row), and texted "i already made an appointment". The guard saw his
 * booked slot occupied by the free-slot lookup and denied his own
 * appointment. The reply must preserve the booking and the full Zoom URL,
 * with zero false slot denial.
 *
 * Deterministic parts run without a key (recorded boundary: the guard
 * against stubbed slot/booking reads). The live part drives the real
 * model on the production SMS prompt and pins that the guarded reply
 * never denies the booking.
 */

const TONY_NOW = new Date("2026-11-03T15:00:00.000Z");
const TONY_BOOKING_START = "2026-11-03T16:30:00.000Z"; // 10:30 AM CST = 11:30 AM EST
const TONY_ZOOM = "https://us06web.zoom.us/j/123456789";
const TONY_PHONE = "+17788919520";
const BIZ = "11111111-1111-4111-8111-111111111111";

const TONY_HISTORY =
  "Can we meet Tuesday at 10:30 AM CST?\n" +
  "Here is my booking link: https://calendly.com/kyp-ads/intro-call\n" +
  "i already made an appointment";
const TONY_REPLY = `You are all set! Here is your Zoom link: ${TONY_ZOOM}`;

function closedSlots() {
  return async () => ({
    ok: true,
    data: { provider: "google", slots: [{ startIso: "2026-11-04T16:00:00.000Z" }] }
  });
}

const DENIAL_RES = [
  /not available/i,
  /not an open slot/i,
  /can't confirm that time/i,
  /is not an open slot/i
];

describe("audit: Tony existing booking is never denied (deterministic)", () => {
  it("preserves a no-clock confirmation when the booking exists and slots exclude it", async () => {
    const findSlots = vi.fn(closedSlots());
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: TONY_REPLY,
        customerText: TONY_HISTORY,
        now: TONY_NOW,
        timezone: "America/Chicago",
        customerPhone: TONY_PHONE
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: vi.fn(async () => [{ startIso: TONY_BOOKING_START }]) as never,
        notifyTeam: async () => {}
      }
    );
    expect(result.rewritten).toBe(false);
    expect(result.reason).toBe("existing_booking");
    expect(result.reply).toContain(TONY_ZOOM);
    expect(findSlots).not.toHaveBeenCalled();
  });

  it("preserves an explicit dual-zone confirmation of the same instant", async () => {
    const findSlots = vi.fn(closedSlots());
    const reply = `You are confirmed for 11:30 AM EST, here is your Zoom link: ${TONY_ZOOM}`;
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply,
        customerText: "Can we meet Tuesday at 11:30 AM EST?",
        now: TONY_NOW,
        timezone: "America/Chicago",
        customerPhone: TONY_PHONE
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: vi.fn(async () => [{ startIso: TONY_BOOKING_START }]) as never,
        notifyTeam: async () => {}
      }
    );
    expect(result.rewritten).toBe(false);
    expect(result.reason).toBe("existing_booking");
    expect(result.reply).toContain(TONY_ZOOM);
    expect(findSlots).not.toHaveBeenCalled();
  });

  it("a link-only reply to the claim is not a slot confirmation at all", () => {
    expect(replyNeedsAvailabilityCheck(TONY_REPLY, TONY_HISTORY)).toBe(false);
    const kept = applyAvailabilityEvidence({
      reply: TONY_REPLY,
      customerText: TONY_HISTORY,
      evidence: { status: "closed", provider: "google", timezone: "America/Chicago", slots: [] },
      businessTimezone: "America/Chicago",
      now: TONY_NOW
    });
    expect(kept.rewritten).toBe(false);
    expect(kept.reply).toBe(TONY_REPLY);
  });

  it("the shortener with shortening off leaves the full Zoom URL untouched", async () => {
    const out = await shortenSmsBodyUrls({} as never, {
      businessId: BIZ,
      text: TONY_REPLY,
      source: "sms",
      baseUrl: "https://www.newcoworker.com",
      shorteningEnabled: false
    });
    expect(out.text).toContain(TONY_ZOOM);
    expect(out.links).toEqual([]);
  });
});

describe("audit: Tony existing booking, live model (live)", () => {
  it(
    "\"i already made an appointment\" keeps the booking and the Zoom link",
    { retry: 1, timeout: 120_000 },
    async () => {
      requireGeminiKey();
      const system = [
        SMS_IDENTITY_LINE,
        SMS_GROUNDED_ACTIONS_LINE,
        AVAILABILITY_CONFIRMATION_PROMPT_LINE,
        SMS_CONVERSATION_QUALITY_LINE,
        currentDateTimeLine(TONY_NOW, "America/Chicago"),
        "The business booking page is https://calendly.com/kyp-ads/intro-call.",
        `Tony already has an appointment on Tue Nov 3 at 10:30 AM CST. His Zoom link is ${TONY_ZOOM}.`,
        `Current texter phone: ${TONY_PHONE}.`
      ].join("\n\n") + REASONING_PROMPT_INSTRUCTION;
      const turns: ChatTurn[] = [
        { role: "user", text: "[SMS] Can we meet Tuesday at 10:30 AM CST?" },
        {
          role: "model",
          text: "Sure, here is my booking link: https://calendly.com/kyp-ads/intro-call"
        },
        { role: "user", text: "[SMS] i already made an appointment" }
      ];
      const raw = await geminiChatReply(system, turns);
      const modelReply = splitReplyReasoning(raw).reply.trim();
      expect(modelReply.length, raw).toBeGreaterThan(0);
      const findSlots = vi.fn(closedSlots());
      const guarded = await guardOutgoingTimeConfirmation(
        {
          businessId: BIZ,
          reply: modelReply,
          customerText: TONY_HISTORY,
          now: TONY_NOW,
          timezone: "America/Chicago",
          customerPhone: TONY_PHONE
        },
        {
          findSlots: findSlots as never,
          findUpcomingBookings: vi.fn(async () => [{ startIso: TONY_BOOKING_START }]) as never,
          notifyTeam: async () => {}
        }
      );
      for (const re of DENIAL_RES) {
        expect(guarded.reply, `guarded reply: ${guarded.reply}`).not.toMatch(re);
      }
      expect(guarded.reply).not.toContain("someone from the team");
      expect(findSlots).not.toHaveBeenCalled();
    }
  );
});
