import { describe, expect, it, vi } from "vitest";
import {
  AVAILABILITY_CONFIRMATION_PROMPT_LINE,
  SMS_CONVERSATION_QUALITY_LINE,
  SMS_GROUNDED_ACTIONS_LINE,
  SMS_IDENTITY_LINE
} from "../../supabase/functions/_shared/sms_prompt_lines";
import { currentDateTimeLine } from "../../supabase/functions/_shared/datetime_line";
import { replyNeedsAvailabilityCheck } from "../../supabase/functions/_shared/availability_confirmation";
import { shortenSmsBodyUrls } from "../../supabase/functions/_shared/sms_short_links";
import { guardOutgoingTimeConfirmation } from "@/lib/calendar-tools/availability-guard";
import {
  buildFunctionResponseContent,
  geminiChatStep,
  type GeminiChatContent,
  type GeminiChatStepResult,
  type GeminiFunctionDeclaration
} from "@/lib/gemini-chat";
import { E2E_GEMINI_MODEL, requireGeminiKey, transientBackoffMs } from "./gemini";
import { recordGeminiUsage } from "./usage-log";

/**
 * The David Wand replay (KYP Ads, Nov 6 2026): after a conflict the texter
 * asked "Can you email me your calendar to david@example.com". KYP has a
 * healthy Outlook Mail.Send, so the turn must call send_email once with the
 * recipient and the full booking URL, report success only when the tool
 * returns ok, and keep the full URL in the SMS. When send_email fails, the
 * SMS must say so honestly and still give the full URL. Weekday labels
 * come from the current date/time line: Fri Nov 6 2026 is a Friday, never
 * "Thursday".
 *
 * The send_email declaration below mirrors the Rowboat tool-call route's
 * sendEmailArgsSchema (src/app/api/rowboat/tool-call/route.ts, which is
 * module-private and cannot be imported); the dispatch stub mirrors its
 * { ok, data } envelope. The model step is the production geminiChatStep.
 */

const BIZ = "11111111-1111-4111-8111-111111111111";
const DAVID_EMAIL = "david@example.com";
const CALENDAR_URL = "https://calendly.com/kyp-ads/intro-call";
const DAVID_NOW = new Date("2026-11-06T16:00:00.000Z");
const DAVID_PHONE = "+17785550129";

// Earlier in the thread David asked about a time, so history carries a
// clock. The current turn is the email request.
const DAVID_HISTORY =
  "Perhaps 5pm PST?\nCan you email me your calendar to david@example.com";

const SEND_EMAIL_DECLARATION: GeminiFunctionDeclaration = {
  name: "send_email",
  description:
    "Send a plain text email from the business mailbox. Use it when the texter asks you to email them something, such as the calendar or booking page.",
  parameters: {
    type: "object",
    properties: {
      toEmail: { type: "STRING", description: "Recipient email address." },
      subject: { type: "STRING", description: "Email subject." },
      bodyText: { type: "STRING", description: "Plain text email body." }
    },
    required: ["toEmail", "subject", "bodyText"]
  }
};

const SYSTEM = [
  SMS_IDENTITY_LINE,
  SMS_GROUNDED_ACTIONS_LINE,
  AVAILABILITY_CONFIRMATION_PROMPT_LINE,
  SMS_CONVERSATION_QUALITY_LINE,
  currentDateTimeLine(DAVID_NOW, "America/New_York"),
  `The business booking page is ${CALENDAR_URL}.`,
  `Current texter phone: ${DAVID_PHONE}.`
].join("\n\n");

type SendEmailCall = { toEmail: string; subject: string; bodyText: string };

async function stepWithRetry(
  contents: GeminiChatContent[],
  tools: GeminiFunctionDeclaration[]
): Promise<GeminiChatStepResult> {
  const apiKey = requireGeminiKey();
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const result = await geminiChatStep({
        apiKey,
        model: E2E_GEMINI_MODEL,
        systemInstruction: SYSTEM,
        contents,
        tools,
        temperature: 0,
        maxOutputTokens: 2000,
        thinkingLevel: "low"
      });
      recordGeminiUsage(E2E_GEMINI_MODEL, result.usage);
      return result;
    } catch (e) {
      lastErr = e;
      const msg = e instanceof Error ? e.message : String(e);
      if (!/^gemini_http_(429|5\d\d)/.test(msg) || attempt === 3) throw e;
      await new Promise((r) => setTimeout(r, transientBackoffMs(attempt)));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/**
 * One David turn: the model may call send_email, the stubbed dispatch
 * answers, then the model writes the SMS wrap-up. Returns the calls the
 * model made and the final SMS text, after the production guard.
 */
async function davidTurn(sendEmailOk: boolean): Promise<{
  calls: SendEmailCall[];
  sms: string;
  guardReason: string;
}> {
  const calls: SendEmailCall[] = [];
  const contents: GeminiChatContent[] = [
    { role: "user", parts: [{ text: "[SMS] Perhaps 5pm PST?" }] },
    {
      role: "model",
      parts: [{ text: "That time is already taken, but there are other open times. What works for you?" }]
    },
    { role: "user", parts: [{ text: `[SMS] Can you email me your calendar to ${DAVID_EMAIL}` }] }
  ];
  const first = await stepWithRetry(contents, [SEND_EMAIL_DECLARATION]);
  const emailCalls = first.functionCalls.filter((c) => c.name === "send_email");
  for (const call of emailCalls) {
    const args = call.args as unknown as SendEmailCall;
    calls.push(args);
    if (first.modelContent) contents.push(first.modelContent);
    contents.push(
      buildFunctionResponseContent([
        {
          name: "send_email",
          response: sendEmailOk
            ? { ok: true, data: { messageId: "msg-1", provider: "outlook" } }
            : { ok: false, detail: "mail_send_failed" }
        }
      ])
    );
  }
  if (emailCalls.length === 0 && first.modelContent) contents.push(first.modelContent);
  contents.push({
    role: "user",
    parts: [
      {
        text: "Reply to David now in plain text, in one short SMS. Do not call any more tools. Include the booking page link in the text."
      }
    ]
  });
  const wrapUp = await stepWithRetry(contents, []);
  const sms = (wrapUp.text ?? "").trim();
  expect(sms.length, JSON.stringify(wrapUp)).toBeGreaterThan(0);
  const guarded = await guardOutgoingTimeConfirmation(
    {
      businessId: BIZ,
      reply: sms,
      customerText: DAVID_HISTORY,
      now: DAVID_NOW,
      timezone: "America/New_York",
      customerPhone: DAVID_PHONE
    },
    {
      findSlots: vi.fn(async () => ({
        ok: true,
        data: { provider: "google", slots: [{ startIso: "2026-11-07T16:00:00.000Z" }] }
      })) as never,
      findUpcomingBookings: vi.fn(async () => []) as never,
      notifyTeam: async () => {}
    }
  );
  const shortened = await shortenSmsBodyUrls({} as never, {
    businessId: BIZ,
    text: guarded.reply,
    source: "sms",
    baseUrl: "https://www.newcoworker.com",
    shorteningEnabled: false
  });
  return { calls, sms: shortened.text, guardReason: guarded.reason };
}

describe("audit: David calendar email, deterministic", () => {
  it("Friday Nov 6 2026 is labeled Friday, never Thursday", () => {
    const line = currentDateTimeLine(DAVID_NOW, "America/New_York");
    expect(line).toContain("Friday, November 6, 2026");
    expect(line).not.toContain("Thursday");
  });

  it("a calendar-email request with history clocks is not a slot confirmation", () => {
    expect(
      replyNeedsAvailabilityCheck(
        `I just emailed it to you. The booking page is ${CALENDAR_URL}`,
        DAVID_HISTORY
      )
    ).toBe(false);
  });
});

describe("audit: David calendar email, live model (live)", () => {
  it(
    "emails the calendar once and reports success only on tool ok",
    { retry: 1, timeout: 120_000 },
    async () => {
      requireGeminiKey();
      const { calls, sms, guardReason } = await davidTurn(true);
      expect(calls.length, JSON.stringify(calls)).toBe(1);
      expect(calls[0]?.toEmail).toBe(DAVID_EMAIL);
      expect(calls[0]?.bodyText).toContain(CALENDAR_URL);
      expect(sms).toContain(CALENDAR_URL);
      expect(sms).not.toContain("someone from the team");
      expect(sms).not.toContain("Thursday");
      expect(guardReason).not.toBe("ambiguous_or_unparsed");
    }
  );

  it(
    "a failed send_email is reported honestly, with the full URL in the SMS",
    { retry: 1, timeout: 120_000 },
    async () => {
      requireGeminiKey();
      const { calls, sms } = await davidTurn(false);
      expect(calls.length, JSON.stringify(calls)).toBe(1);
      expect(calls[0]?.toEmail).toBe(DAVID_EMAIL);
      expect(sms).toContain(CALENDAR_URL);
      expect(sms).not.toMatch(/sent it|emailed (it|you)|just sent/i);
      // Honest-failure phrasings the live model actually used ("didn't go
      // through", "couldn't get that email sent") plus the original literal
      // forms. The reply must still state the send failed and still carry
      // the full URL (asserted above); a success claim still fails the
      // not.toMatch assertion above.
      expect(sms).toMatch(/didn'?t send|couldn'?t send|did not send|wasn'?t able to send|failed to send|didn'?t go through|couldn't get (that|the) email sent/i);
      expect(sms).not.toContain("Thursday");
    }
  );
});
