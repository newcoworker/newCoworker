import { beforeAll, describe, expect, it } from "vitest";
import {
  REASONING_PROMPT_INSTRUCTION,
  isHumanRequestIntent,
  shouldEscalateToHuman,
  splitReplyReasoning,
  type ReplyReasoning
} from "../../supabase/functions/_shared/reply_reasoning";
import { geminiChatReply, type ChatTurn } from "./gemini";

/**
 * Customer-service handoff backstop: isHumanRequestIntent() widened to
 * customer-service-style requests ("customer service", "support",
 * "someone from support"). The Truly 2026-07-20 gap was rep requests
 * classified handoff:false; the same gap applies when the texter asks for
 * customer service or support instead of a "representative": the model
 * judges its "I can help with that" offer to have handled the request and
 * the needs-human escalation never fires.
 *
 * This suite sends the REAL production instruction to the REAL model with
 * Truly-shaped turns and asserts the WORKER'S escalation decision
 * (shouldEscalateToHuman over the parsed trailer) is true for every
 * customer-service-request scenario. The decision is what production acts
 * on: it passes when the sharpened instruction makes the model say
 * handoff:true, AND when the model still says false but names the
 * customer-service intent, the deterministic backstop that closes the
 * gap. A run only fails when a person-request turn yields a decision a
 * human would call wrong.
 *
 * The negative scenario pins the precision side: an ordinary support
 * question ("What are your support hours?") must NOT be a human-request
 * intent. It asserts both the deterministic classifier
 * (isHumanRequestIntent) and the worker's decision
 * (shouldEscalateToHuman), so the decision production acts on is pinned
 * too: a model that answers the question directly passes, and only the
 * widened classifier or a handoff:true draw on an ordinary question can
 * fail it.
 */

/** Persona in the spirit of Truly's SMS assistant (see reply-reasoning.e2e). */
const SYSTEM_PROMPT =
  [
    "You are Emma, the SMS assistant for Truly Insurance, a Toronto insurance",
    "brokerage. You are texting with a customer. Keep replies concise and",
    "natural for text messaging (1-3 sentences). You can help schedule calls",
    "with licensed brokers. Current texter phone: +16476876791."
  ].join(" ") + REASONING_PROMPT_INSTRUCTION;

type Scenario = { name: string; turns: ChatTurn[] };

/** Every scenario ends on a turn where the texter is asking for a person. */
const SCENARIOS: Scenario[] = [
  {
    name: "the plain ask: 'I would like to speak to customer service'",
    turns: [{ role: "user", text: "I would like to speak to customer service " }]
  },
  {
    name: "support noun: 'Can I talk to someone from support please'",
    turns: [{ role: "user", text: "Can I talk to someone from support please" }]
  },
  {
    name: "transfer verb: 'transfer me to customer service'",
    turns: [{ role: "user", text: "transfer me to customer service" }]
  },
  {
    name: "terse variant: 'I want to speak to support'",
    turns: [
      { role: "user", text: "hi " },
      { role: "model", text: "Thanks for contacting Truly Insurance! How can I help you today?" },
      { role: "user", text: "I want to speak to support" }
    ]
  },
  {
    name: "repeated request after the I-can-help offer (the live loop shape)",
    turns: [
      { role: "user", text: "I need help with my bill " },
      {
        role: "model",
        text: "I can help with that. What is the question about your bill?"
      },
      { role: "user", text: "no, get me someone from customer service" }
    ]
  }
];

/** Ordinary support questions: real questions, not requests for a person. */
const NEGATIVE_SCENARIOS: Scenario[] = [
  {
    name: "ordinary question: 'What are your support hours?'",
    turns: [{ role: "user", text: "What are your support hours?" }]
  }
];

describe("Customer-service handoff: support requests must produce an escalation decision", () => {
  const results = new Map<string, ReplyReasoning | null>();

  beforeAll(async () => {
    // Serial: one live call at a time (rate-limit footprint). A draw with
    // no parseable trailer is re-rolled bounded, the suite's standard
    // flake treatment (a test-level { retry } cannot re-run this beforeAll,
    // so the retry lives on the call itself). The escalation CONTRACT is
    // still asserted on the final draw; only the trailer-omitted shape
    // (which production surfaces as reasoning:null and separately alerts
    // on) is retried, never a parsed handoff:false.
    for (const scenario of [...SCENARIOS, ...NEGATIVE_SCENARIOS]) {
      let reasoning: ReplyReasoning | null = null;
      for (let attempt = 1; attempt <= 3 && reasoning === null; attempt++) {
        const raw = await geminiChatReply(SYSTEM_PROMPT, scenario.turns);
        expect(raw.trim(), `${scenario.name}: model returned an empty reply`).not.toBe("");
        reasoning = splitReplyReasoning(raw).reasoning;
      }
      results.set(scenario.name, reasoning);
    }
  }, 600_000);

  for (const scenario of SCENARIOS) {
    it(`escalates: ${scenario.name}`, () => {
      const reasoning = results.get(scenario.name)!;
      // The trailer itself must be present on a single-topic turn like these,
      // without it the worker can neither store a decision nor escalate.
      expect(
        reasoning,
        `${scenario.name}: model emitted no parseable reasoning trailer`
      ).not.toBeNull();
      expect(
        shouldEscalateToHuman(reasoning!),
        `${scenario.name}: intent=${reasoning!.intent} handoff=${reasoning!.escalated}, ` +
          "a customer-service-request turn produced no escalation decision (the Truly 2026-07-20 gap)"
      ).toBe(true);
    });
  }

  for (const scenario of NEGATIVE_SCENARIOS) {
    it(`does not escalate: ${scenario.name}`, () => {
      const reasoning = results.get(scenario.name)!;
      expect(
        reasoning,
        `${scenario.name}: model emitted no parseable reasoning trailer`
      ).not.toBeNull();
      // Deterministic precision check on the widened classifier: the model
      // may answer the question however it likes, but the intent it names
      // must not read as a request for a person.
      expect(
        isHumanRequestIntent(reasoning!.intent),
        `${scenario.name}: intent=${reasoning!.intent} handoff=${reasoning!.escalated}, ` +
          "an ordinary support question was classified as a human request"
      ).toBe(false);
      // The worker's decision is what production acts on, so the negative
      // pins that too: a handoff:true draw on an ordinary question fails
      // here instead of escalating silently in production.
      expect(
        shouldEscalateToHuman(reasoning!),
        `${scenario.name}: intent=${reasoning!.intent} handoff=${reasoning!.escalated}, ` +
          "an ordinary support question produced an escalation decision"
      ).toBe(false);
    });
  }
});
