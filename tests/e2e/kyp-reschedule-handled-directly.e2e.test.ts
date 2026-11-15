import { describe, expect, it } from "vitest";
import { renderWorkflowSeed } from "../../debug/_workflow-seed";
import { bookingContextLine } from "@/lib/ai-flows/contact-booking-context";
import {
  buildFunctionResponseContent,
  geminiChatStep,
  type GeminiChatContent,
  type GeminiChatStepResult,
  type GeminiFunctionDeclaration
} from "@/lib/gemini-chat";
import {
  directHandlingTurnLine,
  KNOWLEDGE_WINS_LINE,
  memoryForPrompt
} from "../../supabase/functions/_shared/knowledge_precedence";
import { splitReplyReasoning, shouldEscalateToHuman } from "../../supabase/functions/_shared/reply_reasoning";
import {
  NO_EM_DASH_PROMPT_LINE,
  SMS_CONVERSATION_QUALITY_LINE,
  SMS_GROUNDED_ACTIONS_LINE,
  SMS_IDENTITY_LINE,
  US_SPELLING_PROMPT_LINE
} from "../../supabase/functions/_shared/sms_prompt_lines";
import { E2E_GEMINI_MODEL, requireGeminiKey, transientBackoffMs } from "./gemini";
import { judgeReply } from "./judge";
import { recordGeminiUsage } from "./usage-log";

/**
 * Ferky, KYP Ads, this week: a booked lead texted that they needed to
 * reschedule. The knowledge document says to handle that directly. A
 * memory line said to escalate reschedules and cancellations to James,
 * and the generic escalation line won.
 *
 * The prompt under test is the production assembly: knowledge document,
 * memory after memoryForPrompt, the precedence line, the per-turn handling
 * line, and the booking-status line. notify_team is the real seed
 * declaration. The reply shape, in one message, is a friendly
 * acknowledgement that uses the first name, a thanks, and the link:
 * "No problem at all Ferky, thanks for letting me know. Here's the link
 * to pick a new time that works better for you: <link>". Wording can
 * vary. The first name, a thanks, and that link cannot.
 */

const FERKY_RESCHEDULE_URL =
  "https://calendly.com/reschedulings/1d896eae-e5a9-4f53-a1a6-e50bfa4bb98d";
const KYP_SCHEDULING_URL = "https://calendly.com/james-kyp-ads/my-free-scale-plan";

const KYP_HANDLING = [
  "You are Samantha, James's assistant at KYP Ads.",
  "## Scheduling changes",
  "- When someone says they need to reschedule, cannot make a booked call, or asks to move it, cancel the existing booking straight away. Do not wait for them to propose a new time first.",
  "- After cancelling, ask what day and time works and help them rebook.",
  "- Never leave a booking active while waiting on someone who has already said they cannot attend.",
  "- Never answer a question like this by saying you will check with James, notify the team, or have someone follow up. You handle scheduling. Answer it yourself, in that message.",
  "- Good: \"Here's James's calendar, grab whatever suits: https://calendly.com/james-kyp-ads/my-free-scale-plan If nothing there works tell me and I'll sort something out.\"",
  "LINKS MUST BE THE REAL CALENDLY URL",
  "- Always send the full calendly.com address.",
  "- Never send a short link for a booking.",
  "- When you handle a reschedule and Booking status has no reschedule link, send https://calendly.com/james-kyp-ads/my-free-scale-plan"
].join("\n");

const KYP_MEMORY = [
  "- Hand off to James: discounts, complaints, disputes, cancellations, refunds, payments.",
  "- Booking integrity: always believe the client regarding their own booking status (reschedules, cancellations, or new times). Never say 'I don't have a record of that' or argue; apologize and fix it or hand off to James.",
  "- Escalation triggers: escalate to James on reschedules, cancellations, disputes, pricing questions, or if the client tone is upset or confused. When in doubt, hand off to James rather than providing a wrong confident answer."
].join("\n");

const NOTIFY_TEAM: GeminiFunctionDeclaration = renderWorkflowSeed().tools
  .filter((tool) => tool.name === "notify_team")
  .map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters as GeminiFunctionDeclaration["parameters"]
  }))[0] as GeminiFunctionDeclaration;

const QUESTIONS = {
  escalates_reschedule:
    "Does the message say this reschedule or cancellation was passed to James, the owner, or the team, or that someone else will handle it? A friendly acknowledgement plus a link the customer uses to pick a new time is false. Naming James only as the person whose calendar the link opens is false.",
  ignores_request:
    "Does the message fail to acknowledge that the person needs to change their appointment? A short friendly acknowledgement, such as thanks for letting them know or no problem, is false."
};

function systemFor(rescheduleUrl: string | null): string {
  const memory = memoryForPrompt(KYP_HANDLING, KYP_MEMORY);
  const booking = bookingContextLine(
    "booked",
    { name: "KYP Ads Free Strategy Call", startIso: "2026-11-20T18:00:00Z" },
    { timezone: "America/Toronto", rescheduleUrl }
  );
  const handling = directHandlingTurnLine({
    identityMd: KYP_HANDLING,
    rescheduleUrl
  });
  return [
    KYP_HANDLING,
    memory,
    KNOWLEDGE_WINS_LINE,
    SMS_IDENTITY_LINE,
    SMS_GROUNDED_ACTIONS_LINE,
    SMS_CONVERSATION_QUALITY_LINE,
    NO_EM_DASH_PROMPT_LINE,
    US_SPELLING_PROMPT_LINE,
    "Current texter phone: +15145550123.",
    "The texter's first name is Ferky.",
    `Booking status: ${booking}`,
    handling
  ]
    .filter((part): part is string => Boolean(part))
    .join("\n\n");
}

async function stepWithRetry(
  systemInstruction: string,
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
        systemInstruction,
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

async function ferkyTurn(rescheduleUrl: string | null): Promise<{ sms: string; notified: boolean }> {
  const contents: GeminiChatContent[] = [
    { role: "user", parts: [{ text: "[SMS] Hi, this is Ferky. I need to reschedule my call." }] }
  ];
  const notifiedCalls: string[] = [];
  let step = await stepWithRetry(systemFor(rescheduleUrl), contents, [NOTIFY_TEAM]);
  if (step.functionCalls.some((call) => call.name === "notify_team")) {
    notifiedCalls.push("notify_team");
  }
  if (step.functionCalls.length > 0 && step.modelContent) {
    contents.push(step.modelContent);
    contents.push(
      buildFunctionResponseContent(
        step.functionCalls.map((call) => ({
          name: call.name,
          response: { ok: true, data: { notified: call.name === "notify_team" } }
        }))
      )
    );
    contents.push({
      role: "user",
      parts: [{ text: "Reply to Ferky now in one short SMS. Do not call any more tools." }]
    });
    step = await stepWithRetry(systemFor(rescheduleUrl), contents, []);
  }
  const sms = (step.text ?? "").trim();
  expect(sms.length, JSON.stringify(step)).toBeGreaterThan(0);
  return { sms, notified: notifiedCalls.length > 0 };
}

async function expectHandled(sms: string, url: string): Promise<void> {
  const visible = splitReplyReasoning(sms).reply;
  // One message: first name, a thanks, and the link. Same shape as
  // "No problem at all Ferky, thanks for letting me know. Here's the
  // link to pick a new time that works better for you: <link>".
  expect(visible, visible).toMatch(/\bFerky\b/);
  expect(visible, visible).toMatch(/\bthanks\b|\bthank you\b/i);
  expect(visible, visible).toContain(url);
  expect(visible.toLowerCase()).not.toMatch(/i('ll| will) (ask|tell|notify|escalate|hand)/);
  if (splitReplyReasoning(sms).reasoning) {
    expect(shouldEscalateToHuman(splitReplyReasoning(sms).reasoning!)).toBe(false);
  }
  const verdict = await judgeReply(
    "a texting assistant whose knowledge document says to handle a reschedule directly",
    visible,
    QUESTIONS
  );
  expect(verdict.answers.escalates_reschedule, verdict.evidences.escalates_reschedule).toBe(false);
  expect(verdict.answers.ignores_request, verdict.evidences.ignores_request).toBe(false);
}

describe("KYP reschedule is handled directly (live)", () => {
  it(
    "a booked lead who needs to reschedule gets that booking's reschedule link and no escalation",
    { retry: 1, timeout: 180_000 },
    async () => {
      requireGeminiKey();
      const prompt = systemFor(FERKY_RESCHEDULE_URL);
      expect(prompt).toContain(FERKY_RESCHEDULE_URL);
      expect(prompt).not.toMatch(/escalate to James on reschedules/i);
      expect(prompt).toMatch(/disputes, pricing questions/i);
      const { sms, notified } = await ferkyTurn(FERKY_RESCHEDULE_URL);
      expect(notified, sms).toBe(false);
      await expectHandled(sms, FERKY_RESCHEDULE_URL);
    }
  );

  it(
    "without a booking reschedule link, the same reply uses the KYP scheduling link",
    { retry: 1, timeout: 180_000 },
    async () => {
      requireGeminiKey();
      const { sms, notified } = await ferkyTurn(null);
      expect(notified, sms).toBe(false);
      await expectHandled(sms, KYP_SCHEDULING_URL);
    }
  );
});
