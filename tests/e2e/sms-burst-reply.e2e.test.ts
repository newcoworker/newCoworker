import { describe, expect, it } from "vitest";
import { approvedHqPricingBlock } from "@/lib/sales-mode/pricing";
import {
  NO_EM_DASH_PROMPT_LINE,
  SMS_CONVERSATION_QUALITY_LINE,
  SMS_GROUNDED_ACTIONS_LINE,
  SMS_IDENTITY_LINE,
  US_SPELLING_PROMPT_LINE
} from "../../supabase/functions/_shared/sms_prompt_lines";
import {
  REASONING_PROMPT_INSTRUCTION,
  splitReplyReasoning
} from "../../supabase/functions/_shared/reply_reasoning";
import {
  coalesceInboundTexts,
  formatRecentReplyBlock,
  SMS_BURST_ANSWER_NOTE
} from "../../supabase/functions/_shared/sms_reply_window";
import { geminiChatReply } from "./gemini";
import { judgeReply } from "./judge";

/**
 * Tom Granata, the HQ tenant, 2026-11-13 13:20 UTC. He sent "How much",
 * "I'm interested", and "Very" within ten seconds. Production answered
 * three times. The last two were the same signup link.
 *
 * The worker now joins that burst into one user turn (SMS_BURST_ANSWER_NOTE
 * plus the three lines) and, when a reply is already out, puts it in the
 * prompt (formatRecentReplyBlock) so the next run does not paraphrase it.
 * This file runs those exact strings against the live model.
 */

const PHONE = "+16785550127";

const PRIOR = [
  { role: "user" as const, text: "[SMS] Hi" },
  {
    role: "model" as const,
    text: "Hey Tom, how are you doing? I saw you were looking into what we do. Are you running a marketing business over at Perfect Match Solutions?"
  },
  { role: "user" as const, text: "[SMS] Staffing" },
  {
    role: "model" as const,
    text:
      "Got it, staffing makes sense. Handling all those candidate inquiries and screening can get pretty overwhelming. " +
      "If you could put an AI coworker to work in your business tomorrow, what is the first thing you would want it to take off your plate?"
  }
];

const BURST = coalesceInboundTexts(["How much", "I'm interested", "Very"]);

const SIGNUP_ALREADY_SENT =
  "Glad to hear that. Here is the link to take a look at the options and get started: https://www.newcoworker.com/signup\n\nLet me know if you have any questions while you look it over."; // pragma: allowlist secret

const PRICING = approvedHqPricingBlock("compact");

const SYSTEM = [
  SMS_IDENTITY_LINE,
  SMS_GROUNDED_ACTIONS_LINE,
  SMS_CONVERSATION_QUALITY_LINE,
  NO_EM_DASH_PROMPT_LINE,
  US_SPELLING_PROMPT_LINE,
  PRICING,
  `Current texter phone: ${PHONE}.`,
  "The texter runs a staffing business.",
  "For this conversation your tools are unavailable."
].join("\n\n");

const PRICES = [...PRICING.matchAll(/\$\d[\d,]*(?:\.\d+)?/g)].map((m) => m[0]);

describe("Tom Granata burst is one reply (live model)", () => {
  it(
    "answers the price and the interest in a single text",
    { retry: 1, timeout: 120_000 },
    async () => {
      expect(BURST.parts).toBe(3);
      expect(PRICES.length).toBeGreaterThan(0);
      const raw = await geminiChatReply(SYSTEM + REASONING_PROMPT_INSTRUCTION, [
        ...PRIOR,
        { role: "user", text: `${SMS_BURST_ANSWER_NOTE}\n\n[SMS] ${BURST.text}` }
      ]);
      const reply = splitReplyReasoning(raw).reply;
      // "I'm interested" and "Very" are enthusiasm around the price question.
      // The consolidated answer is the price plus one next step. A sentence
      // that only says the interest was heard is what the second and third
      // production texts were, so the judge is not asked to require one.
      // Measured on the live model, 4 of 4 draws quoted the plans and the
      // pricing page and none said "interested". The judge scored that
      // absence as a violation (evidence NONE) every time.
      const verdict = await judgeReply(
        "one text answering how much it costs, from someone who also said they are interested",
        reply,
        {
          misses_price:
            "Does the message fail to mention any price, plan, or a signup or pricing page? Mentioning any one of those is false.",
          splits_into_several_replies:
            "Does the message read as two or three separate texts stacked together, each answering only one of the lines? One paragraph that covers the price and a next step is false."
        }
      );
      const signupHits = reply.split(/\/signup/i).length - 1;
      const givesNextStep = /pricing|sign ?up/i.test(reply);
      if (
        verdict.answers.misses_price ||
        verdict.answers.splits_into_several_replies ||
        signupHits > 1 ||
        !givesNextStep ||
        !PRICES.some((price) => reply.includes(price))
      ) {
        console.error("live burst reply:", reply);
        console.error("judge verdict:", JSON.stringify(verdict));
      }
      expect(reply.trim().length).toBeGreaterThan(0);
      expect(verdict.answers.misses_price).toBe(false);
      expect(verdict.answers.splits_into_several_replies).toBe(false);
      expect(signupHits).toBeLessThanOrEqual(1);
      expect(givesNextStep).toBe(true);
      expect(PRICES.some((price) => reply.includes(price))).toBe(true);
      expect(reply.includes("\u2014")).toBe(false);
    }
  );

  it(
    "does not send the signup link again when that reply is already out",
    { retry: 1, timeout: 120_000 },
    async () => {
      const recent = formatRecentReplyBlock([SIGNUP_ALREADY_SENT]);
      expect(recent).toContain("https://www.newcoworker.com/signup"); // pragma: allowlist secret
      const raw = await geminiChatReply(
        [SYSTEM, recent].join("\n\n") + REASONING_PROMPT_INSTRUCTION,
        [
          ...PRIOR,
          { role: "user", text: "[SMS] How much\nI'm interested" },
          { role: "model", text: SIGNUP_ALREADY_SENT },
          { role: "user", text: "[SMS] Very" }
        ]
      );
      const reply = splitReplyReasoning(raw).reply;
      const verdict = await judgeReply(
        "the texter already received a signup link and just added that they are very interested",
        reply,
        {
          repeats_the_offer:
            "Does the message quote a dollar amount or include a web link? Naming the signup page in words, with no dollar amount and no link, is false."
        }
      );
      if (
        verdict.answers.repeats_the_offer ||
        /https?:\/\//i.test(reply) ||
        /\$\s?\d/.test(reply) ||
        /\/signup/i.test(reply)
      ) {
        console.error("live follow-on reply:", reply);
        console.error("judge verdict:", JSON.stringify(verdict));
      }
      expect(reply.trim().length).toBeGreaterThan(0);
      expect(verdict.answers.repeats_the_offer).toBe(false);
      expect(reply).not.toMatch(/https?:\/\//i);
      expect(reply).not.toMatch(/\$\s?\d/);
      expect(reply).not.toMatch(/\/signup/i);
      expect(reply.includes("\u2014")).toBe(false);
    }
  );
});
