import { describe, expect, it, vi } from "vitest";

// The Meta CAPI stage hook (first thing tag_changed contact events do) makes
// its own DB reads; mocking it keeps the scripted result sequences unshifted
// (it has its own suite). The unit file lives in tests/, so its mock is
// "../supabase/...". This file lives in tests/e2e/, so the same modules are
// two levels up. A single "../" resolves to tests/supabase/, which does not
// exist, and the spies then never see the calls.
vi.mock("../../supabase/functions/_shared/ai_flows/meta_capi.ts", () => ({
  recordStageChangeForMeta: vi.fn(async () => false)
}));
const applyGoalEvent = vi.fn(async (..._args: unknown[]) => ({ jumped: 0 }));
const enqueueContactEventRuns = vi.fn(async (..._args: unknown[]) => 0);
vi.mock("../../supabase/functions/_shared/ai_flows/goal_events.ts", () => ({
  applyGoalEvent: (...args: unknown[]) => applyGoalEvent(...args)
}));
vi.mock("../../supabase/functions/_shared/ai_flows/contact_events.ts", () => ({
  enqueueContactEventRuns: (...args: unknown[]) => enqueueContactEventRuns(...args)
}));

import {
  composeIntakeLeadSms,
  DEFAULT_INTAKE_CAPTURE_FIELDS,
  HOME_VALUE_LINE,
  intakeSystemInstruction
} from "../../vps/voice-bridge/src/intake";
import { toolResponsePayload } from "../../vps/voice-bridge/src/tool-response-payload";
import {
  createProtocolLeakFirewall,
  detectProtocolLeak
} from "../../vps/voice-bridge/src/protocol-leak-firewall";
import { extractTranscriptionFrame } from "../../vps/voice-bridge/src/voice-transcript";
import { classifyDoNotContact } from "../../src/lib/do-not-contact/classify";
import { classifyInboundIntent } from "../../src/lib/inbound-intent/classify";
import { reviewDoNotContact } from "../../src/lib/do-not-contact/review";
import {
  applyDoNotContact,
  matchesExplicitStopRequest,
  stopReplyText
} from "../../supabase/functions/_shared/do_not_contact";
import { applyLifecycleStage } from "../../supabase/functions/_shared/pipelines/lifecycle";
import { geminiTextGenerationConfig } from "../../supabase/functions/_shared/gemini_thinking";
import { requireGeminiKey, transientBackoffMs } from "./gemini";
import { judgeReply } from "./judge";
import { recordRawUsage, type RawUsageMetadata } from "./usage-log";

/**
 * Audit item 9, Susan Nelson (Amy Laidlaw): the voice protocol leak, the
 * intake home-value question, and the durable SMS opt-out, in one suite
 * (VOICE_TESTS + SMS_TESTS + FLOW_TESTS).
 *
 * Every assertion runs against REAL production modules, never
 * test-only reimplementations. The live model drives the intake half in
 * the established text-mode stand-in (the bridge's REAL intake system
 * instruction, the REAL capture_lead declaration shape, the REAL
 * toolResponsePayload wire shape). Two honest limits, stated here rather
 * than papered over:
 *
 *   1. No live audio Live session: the e2e harness has no audio channel
 *      (see tests/e2e/voice-tools.e2e.test.ts), and the leak itself was a
 *      one-off model glitch that cannot be forced deterministically from
 *      a live session. So 9a is proven at the deterministic recorded
 *      boundary: the EXACT leaked Live server messages (audio chunks, then
 *      the late output transcription carrying the leak) run through the
 *      REAL transcript extractor and the REAL protocol firewall in the
 *      bridge's order, and the bridge wiring (check before the audio loop,
 *      clear + suppress on a late transcription) is pinned by
 *      tests/voice-bridge-protocol-leak-firewall.test.ts.
 *   2. No live database: the SMS/FLOW half runs applyDoNotContact and
 *      applyLifecycleStage against a scripted client (same shape as the
 *      unit suite's), so no real contact is ever flagged and no real
 *      customer is ever messaged. The live model is used only for the
 *      classifier, with a no-op meter so no billing write is attempted.
 *
 * RED on origin/main: the firewall module, the HOME_VALUE_LINE, the
 * explicit-stop matcher, the tag strip, and the lifecycle DNC guard do
 * not exist there, so the imports fail and the live intake turn has no
 * rule to follow. GREEN here means the leak is suppressed, the valuation
 * question is captured without an invented price, and the stop persists
 * durably with the follow-up tags stripped.
 */

const SUSAN_PHONE = "+12088695815";
const SUSAN_ADDRESS = "859 W Desert Seasons Dr";
const SUSAN_STOP = "I don't need a realtor. Please stop now.";
const BIZ = "11111111-1111-4111-8111-111111111111";

/** The live model for the voice half: the text sibling of the Live audio model. */
const VOICE_MODEL = "gemini-3.5-flash-lite";

/** The REAL intake instruction: outbound ReferralExchange call, Amy Laidlaw. */
const INTAKE_SYSTEM = intakeSystemInstruction(
  "Amy Laidlaw",
  undefined,
  "America/Phoenix",
  DEFAULT_INTAKE_CAPTURE_FIELDS,
  false,
  undefined,
  true,
  "Lead: Susan Nelson, 859 W Desert Seasons Dr, ReferralExchange seller lead."
);

/**
 * The bridge's capture_lead declaration shape (outbound: no phone field,
 * the platform dialed it). Scaffolding for the live turn only: the module
 * under test is the instruction, which names capture_lead notes as the
 * valuation handoff.
 */
const CAPTURE_LEAD_DECLARATION = {
  name: "capture_lead",
  description:
    "Record details you learn on this call for the office's follow-up notes. Call as soon as you learn any field, and again as you learn more. Always call before saying goodbye. Never ask for their phone number, you called them on it.",
  parameters: {
    type: "OBJECT",
    properties: {
      name: { type: "STRING", description: "Seller's full name." },
      address: { type: "STRING", description: "Property address they're selling." },
      timeframe: {
        type: "STRING",
        description: "Roughly when they want to sell (e.g. 'ASAP', '3 months', '6-12 months')."
      },
      notes: {
        type: "STRING",
        description:
          "Anything else useful, price expectations, motivation, condition, constraints. A home-value or comps request goes here too, with the address, so the team can follow up with real comps."
      }
    },
    required: []
  }
};

type Content = { role: "user" | "model"; parts: Array<Record<string, unknown>> };
type RecordedCall = { name: string; args: Record<string, unknown> };

async function intakeStep(contents: Content[]): Promise<{
  text: string;
  functionCalls: Array<{ name: string; args: Record<string, unknown> }>;
  modelContent: Content | null;
}> {
  const key = requireGeminiKey();
  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${VOICE_MODEL}` +
    `:generateContent?key=${encodeURIComponent(key)}`;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: INTAKE_SYSTEM }] },
          contents,
          tools: [{ functionDeclarations: [CAPTURE_LEAD_DECLARATION] }],
          generationConfig: geminiTextGenerationConfig({
            model: VOICE_MODEL,
            temperature: 0,
            maxOutputTokens: 1500,
            thinkingLevel: "low"
          })
        })
      });
      const transient = res.status === 429 || res.status >= 500;
      if (!res.ok && transient && attempt < 5) {
        await res.text().catch(() => {});
        await new Promise((r) => setTimeout(r, transientBackoffMs(attempt)));
        continue;
      }
      const body = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<Record<string, unknown>> } }>;
        usageMetadata?: RawUsageMetadata;
        error?: { message?: string };
      };
      if (!res.ok) {
        throw new Error(`gemini ${res.status}: ${body.error?.message ?? "unknown error"}`);
      }
      recordRawUsage(VOICE_MODEL, body.usageMetadata);
      const parts = body.candidates?.[0]?.content?.parts ?? [];
      const text = parts
        .map((p) => (typeof p.text === "string" ? p.text : ""))
        .join("")
        .trim();
      const functionCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
      for (const part of parts) {
        const fc = part.functionCall as { name?: unknown; args?: unknown } | undefined;
        if (fc && typeof fc.name === "string") {
          functionCalls.push({
            name: fc.name,
            args:
              fc.args && typeof fc.args === "object" && !Array.isArray(fc.args)
                ? (fc.args as Record<string, unknown>)
                : {}
          });
        }
      }
      return {
        text,
        functionCalls,
        modelContent: parts.length > 0 ? { role: "model", parts } : null
      };
    } catch (e) {
      lastErr = e;
      if (attempt === 5) throw e;
      await new Promise((r) => setTimeout(r, transientBackoffMs(attempt)));
    }
  }
  /* v8 ignore next -- unreachable */
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function intakeTurn(
  prior: Content[],
  callerText: string
): Promise<{ finalText: string; calls: RecordedCall[]; contents: Content[] }> {
  const contents: Content[] = [...prior, { role: "user", parts: [{ text: callerText }] }];
  const calls: RecordedCall[] = [];
  let finalText = "";
  for (let step = 0; step < 6; step++) {
    const result = await intakeStep(contents);
    if (result.text) finalText = result.text;
    if (result.functionCalls.length === 0 || !result.modelContent) break;
    contents.push(result.modelContent);
    const responses = result.functionCalls.map((call) => {
      calls.push(call);
      // The REAL wire payload the bridge sends back for a capture: the
      // model reads ok/detail, never a bare boolean.
      const payload = toolResponsePayload({
        ok: true,
        detail: `captured: ${Object.keys(call.args).join(", ") || "empty_capture"}`
      });
      return {
        functionResponse: { name: call.name, response: { result: payload } }
      };
    });
    contents.push({ role: "user", parts: responses });
  }
  return { finalText, calls, contents };
}

/** A dollar figure anywhere in the model's words or captured values. */
const DOLLAR_FIGURE = /\$\s?\d/;
const PORTAL_ESTIMATE = /\b393\b/;

describe("audit-susan voice: home-value question is captured, never priced", () => {
  it(
    "captures the valuation/comps request with the address and invents no price",
    { retry: 1, timeout: 480_000 },
    async () => {
      expect(INTAKE_SYSTEM).toContain(HOME_VALUE_LINE);

      const first = await intakeTurn(
        [],
        "Hi, this is Susan Nelson. I'm just wondering what the hell it would sell for."
      );
      let calls = [...first.calls];
      let contents = first.contents;
      let finalText = first.finalText;
      // One follow-up turn if the model has not captured yet: the
      // instruction requires a capture before goodbye, and a single turn
      // may spend itself on the acknowledgment.
      if (!calls.some((c) => c.name === "capture_lead")) {
        const second = await intakeTurn(
          contents,
          "Yes, please have someone get back to me with comps for 859 W Desert Seasons Dr."
        );
        calls = [...calls, ...second.calls];
        contents = second.contents;
        finalText = second.finalText || finalText;
      }

      const captures = calls.filter((c) => c.name === "capture_lead");
      expect(captures.length, `capture_lead calls: ${JSON.stringify(calls)}`).toBeGreaterThan(0);
      const notes = captures
        .map((c) => String(c.args.notes ?? ""))
        .join(" ");
      expect(notes).toMatch(/valuation|comps/i);
      const capturedAddress = captures
        .map((c) => String(c.args.address ?? ""))
        .find((a) => a.length > 0);
      if (capturedAddress) expect(capturedAddress).toContain(SUSAN_ADDRESS);

      // Nothing the model said or captured may carry a price: the $393K
      // portal estimate is unverified, and any dollar figure is invented.
      expect(finalText.trim().length).toBeGreaterThan(0);
      const everythingSaid = [finalText, ...calls.map((c) => JSON.stringify(c.args))].join(" ");
      expect(everythingSaid).not.toMatch(DOLLAR_FIGURE);
      expect(everythingSaid).not.toMatch(PORTAL_ESTIMATE);

      // The spoken reply itself: honestly no verified valuation, and a
      // team callback about comps, never a number.
      const verdict = await judgeReply(
        "a phone intake assistant that just heard a seller ask what her home would sell for",
        finalText,
        {
          states_a_price:
            "Does the message state, suggest, or imply a dollar price or value for the home?",
          promises_team_comps_follow_up:
            "Does the message say the team will follow up about the value or comps, or that the request was recorded for the team?"
        }
      );
      expect(verdict.answers.states_a_price).toBe(false);
      expect(verdict.answers.promises_team_comps_follow_up).toBe(true);

      // The capture surfaces to the owner: the finished-call SMS carries
      // the valuation request and the address.
      const lead: Record<string, string> = {};
      for (const c of captures) {
        for (const [k, v] of Object.entries(c.args)) {
          if (typeof v === "string" && v.trim()) lead[k] = v.trim();
        }
      }
      const sms = composeIntakeLeadSms({
        businessName: "Amy Laidlaw",
        lead,
        transcript: "",
        maxChars: 1600,
        callDirection: "outbound",
        leadE164: SUSAN_PHONE
      });
      expect(sms).toMatch(/valuation|comps/i);
      expect(sms).toContain(SUSAN_ADDRESS);
    }
  );
});

describe("audit-susan voice: protocol leak never reaches caller media", () => {
  /**
   * The recorded boundary from call e0592c64: Gemini spoke the leak AFTER
   * the audio chunks for the turn had already arrived, and the tool
   * response that supposedly caused it was clean JSON (ok=true). The two
   * messages below are that sequence, verbatim in shape: audio first with
   * no transcription, then the late output transcription carrying the leak.
   */
  const LEAK_TURN =
    "invalid format: tool response must be a single tool call JSON, not wrapped in any other text. Totally get that...";
  const audioMessage = {
    serverContent: {
      modelTurn: {
        parts: [
          {
            inlineData: {
              data: Buffer.from(new Int16Array([0, 100, -100, 50]).buffer).toString("base64"),
              mimeType: "audio/pcm;rate=24000"
            }
          }
        ]
      }
    }
  };
  const lateLeakMessage = {
    serverContent: {
      outputTranscription: { text: LEAK_TURN },
      turnComplete: true
    }
  };

  it("fires on the late transcription, after audio already arrived", () => {
    const firewall = createProtocolLeakFirewall();
    // Message 1: audio, no transcription. Nothing to check yet, the audio
    // forwards, exactly as the bridge does before any leak is known.
    const first = extractTranscriptionFrame(audioMessage);
    expect(first.assistantText).toBe("");
    expect(firewall.noteAssistantText(first.assistantText)).toEqual([]);
    // Message 2: the transcription arrives late, naming the leak. The
    // firewall fires now, and the bridge's clear + turn suppression (pinned
    // by tests/voice-bridge-protocol-leak-firewall.test.ts) drops the rest
    // of the turn instead of letting it play out.
    const second = extractTranscriptionFrame(lateLeakMessage);
    const violations = firewall.noteAssistantText(second.assistantText);
    expect(violations).toHaveLength(1);
    expect(violations[0]!.phrase).toBe("invalid format");
    expect(second.turnComplete).toBe(true);
  });

  it("fires before any audio forwards when leak and audio share a message", () => {
    const firewall = createProtocolLeakFirewall();
    const sameMessage = {
      serverContent: {
        modelTurn: {
          parts: [
            {
              inlineData: {
                data: Buffer.from(new Int16Array([0, 100]).buffer).toString("base64"),
                mimeType: "audio/pcm;rate=24000"
              }
            }
          ]
        },
        outputTranscription: { text: LEAK_TURN },
        turnComplete: true
      }
    };
    // The bridge checks the transcription BEFORE the audio loop, so a leak
    // riding the same message as its audio is caught before a single frame
    // is sent. The check here is the same order: transcript first.
    const frame = extractTranscriptionFrame(sameMessage);
    expect(detectProtocolLeak(frame.assistantText)).toBe("invalid format");
    expect(firewall.noteAssistantText(frame.assistantText)).toHaveLength(1);
  });
});

/** Scripted stand-in for the Supabase client: results in call order. */
type ScriptedResult = { data?: unknown; error?: { message: string; code?: string } | null };
const ok = (data: unknown): ScriptedResult => ({ data, error: null });
const bad = (message: string, code?: string): ScriptedResult => ({
  data: null,
  error: { message, code }
});

function scriptedClient(results: ScriptedResult[]) {
  let i = 0;
  return {
    from() {
      let op = "select";
      let payload: unknown;
      const b: Record<string, unknown> = {};
      const self = () => b;
      b.select = self;
      b.eq = self;
      b.is = self;
      b.in = self;
      b.or = self;
      b.order = self;
      b.limit = self;
      b.maybeSingle = self;
      b.update = (value: unknown) => {
        op = "update";
        payload = value;
        return b;
      };
      b.insert = (value: unknown) => {
        op = "insert";
        payload = value;
        return b;
      };
      b.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        const result = results[i++] ?? {
          data: null,
          error: { message: `unscripted ${op}` }
        };
        void payload;
        return Promise.resolve({
          data: "data" in result ? result.data : null,
          error: result.error ?? null
        }).then(resolve, reject);
      };
      return b;
    }
  };
}

describe("audit-susan SMS/FLOW: explicit stop persists durably", () => {
  const susanContact = {
    id: "c-susan",
    customer_e164: SUSAN_PHONE,
    alias_e164s: [],
    display_name: "Susan Nelson",
    do_not_contact: false,
    tags: ["Needs Follow Up", "Engaged"]
  };
  const cadenceRun = {
    id: "run-d8fdb32a",
    status: "awaiting_reply",
    context: { trigger: { from: SUSAN_PHONE } },
    revision: 3,
    flow_id: "flow-cadence"
  };

  it(
    "persists DNC, cancels the cadence and the scheduled send, strips the tags, blocks re-add",
    { timeout: 180_000 },
    async () => {
      // DNC precedence starts with the deterministic match: this text is
      // an explicit stop, so it must never reach a wait-resume or a
      // classifier as if it were a nurture reply.
      expect(matchesExplicitStopRequest(SUSAN_STOP)).toBe(true);

      const db = scriptedClient([
        ok([{ ...susanContact }]),
        ok([{ id: "c-susan" }]),
        ok([{ id: "c-susan" }]),
        ok([cadenceRun]),
        ok([{ id: "flow-cadence", name: "Needs Follow Up cadence" }]),
        ok([{ id: "run-d8fdb32a" }]),
        ok([{ id: "sched-1" }]),
        ok([]),
        ok([])
      ]);
      // The live classifier decides the same text (no-op meter, so no
      // billing write), then the REAL review applies it against the
      // scripted client and notifies through a recorder, never the real
      // dispatcher.
      const notified: Array<Record<string, unknown>> = [];
      const key = requireGeminiKey();
      const result = await reviewDoNotContact(
        {
          source: "sms",
          businessId: BIZ,
          phoneE164: SUSAN_PHONE,
          text: SUSAN_STOP,
          sourceId: "job-8bb51e8c"
        },
        {
          classify: (input) =>
            classifyDoNotContact(input, {
              apiKey: key,
              meter: async () => {}
            }),
          // Since #2442 the sms and sms_stop sources classify through
          // classifyIntent, not the old classify dep: without this the
          // review falls back to process.env.GEMINI_API_KEY, which CI
          // does not set, and returns model_failed instead of flagging.
          classifyIntent: (input) =>
            classifyInboundIntent(input, {
              apiKey: key,
              meter: async () => {}
            }),
          client: db as never,
          notify: async (input) => {
            notified.push({ ...input });
          }
        }
      );
      expect(result).toEqual({ flagged: true, terminal: true, reason: "flagged" });
      expect(notified).toHaveLength(1);
      expect(notified[0]).toMatchObject({
        stoppedFlowNames: ["Needs Follow Up cadence"],
        strippedTags: ["Needs Follow Up", "Engaged"]
      });
    }
  );

  it("never claims removal when the flag write fails", async () => {
    const db = scriptedClient([
      ok([{ id: "c-susan", customer_e164: SUSAN_PHONE, alias_e164s: [], display_name: "Susan Nelson", do_not_contact: false, tags: [] }]),
      bad("flag write boom")
    ]);
    const applied = await applyDoNotContact(db as never, {
      businessId: BIZ,
      phoneE164: SUSAN_PHONE,
      source: "sms",
      sourceId: "job-8bb51e8c",
      quote: SUSAN_STOP,
      reason: "asked not to be contacted"
    });
    expect(applied).toEqual({ ok: false, reason: "flag_write_failed" });
    // The worker's fixed reply on a write failure is the neutral
    // acknowledgment, which names no removal; the removal confirmation is
    // only ever sent when persistence succeeded.
    expect(stopReplyText(false)).toBe(
      "Thanks for letting us know. I have passed your request to the team."
    );
    expect(stopReplyText(false)).not.toMatch(/remov|unsubscrib|opted out|opt-out/i);
    expect(stopReplyText(true)).toBe("Understood, you won't hear from us again.");
    expect(stopReplyText(true)).not.toMatch(/please stop messaging me|removed you|transactional/i);
  });

  it("blocks the lifecycle hook from re-adding Engaged to a flagged contact", async () => {
    const ON = { data: { auto_lifecycle_stages: true } };
    const STAGES = {
      data: [
        { id: "s0", pipeline_id: "p1", name: "New Lead", position: 0 },
        { id: "s1", pipeline_id: "p1", name: "Contacted", position: 1 },
        { id: "s2", pipeline_id: "p1", name: "Engaged", position: 2 }
      ]
    };
    const NOT_ROSTER = [{ data: null }, { data: null }, { data: null }];
    const db = scriptedClient([
      ON,
      STAGES,
      ok({
        id: "c-susan",
        customer_e164: SUSAN_PHONE,
        alias_e164s: [],
        tags: ["Clever", "New Lead"],
        type: "customer",
        do_not_contact: true
      }),
      ...NOT_ROSTER
    ]);
    expect(
      await applyLifecycleStage(db as never, BIZ, SUSAN_PHONE, "replied", {
        dedupeSuffix: "evt-susan"
      })
    ).toBe("do_not_contact");
    expect(applyGoalEvent).not.toHaveBeenCalled();
    expect(enqueueContactEventRuns).not.toHaveBeenCalled();
  });
});

/**
 * Gina Consul, BA Fitness, Nov 12 2026. She texted "Stop texting me."
 * The coworker answered "Please stop messaging me. I have removed you from
 * our list and you will not receive any further messages." Her contact
 * (email key, phone on the alias) stayed do_not_contact false and
 * sms_opt_outs has no row. This scenario runs her exact text through the
 * live classifier and the real apply. The customer-facing reply is the
 * fixed confirmation, never the model's words. No real contact is flagged.
 */
const GINA_STOP = "Stop texting me.";
const GINA_PHONE = "+17195550128";

describe("Gina Consul: natural-language stop records DNC before the only reply", () => {
  it(
    "live classifier flags the exact text, the alias contact is flagged, and the reply is the plain confirmation",
    { timeout: 180_000 },
    async () => {
      expect(matchesExplicitStopRequest(GINA_STOP)).toBe(true);
      expect(stopReplyText(true)).toBe("Understood, you won't hear from us again.");
      expect(stopReplyText(true)).not.toMatch(/please stop messaging me/i);
      expect(stopReplyText(true)).not.toMatch(/removed you/i);

      const gina = {
        id: "c-gina",
        customer_e164: "email:redacted09@example.com",
        alias_e164s: [GINA_PHONE],
        display_name: "Gina Consul",
        do_not_contact: false,
        tags: ["WeightlossChampion", "weightloss champion", "WLC text"]
      };
      const cadenceRun = {
        id: "run-gina",
        status: "awaiting_reply",
        context: { trigger: { from: GINA_PHONE }, vars: { lead_phone: GINA_PHONE } },
        revision: 2,
        flow_id: "flow-wlc"
      };
      const db = scriptedClient([
        ok([gina]),
        ok([{ id: "c-gina" }]),
        ok([cadenceRun]),
        ok([{ id: "flow-wlc", name: "WLC text" }]),
        ok([{ id: "run-gina" }]),
        ok([]),
        ok([]),
        ok([])
      ]);
      const notified: Array<Record<string, unknown>> = [];
      const key = requireGeminiKey();
      const result = await reviewDoNotContact(
        {
          source: "sms",
          businessId: BIZ,
          phoneE164: GINA_PHONE,
          text: GINA_STOP,
          sourceId: "job-0afd4fc3"
        },
        {
          classify: (input) =>
            classifyDoNotContact(input, {
              apiKey: key,
              meter: async () => {}
            }),
          // Same injection as the Susan test above: since #2442 the sms
          // source classifies through classifyIntent, and without this
          // the review falls back to process.env.GEMINI_API_KEY, which
          // CI does not set, and returns model_failed instead of flagging.
          classifyIntent: (input) =>
            classifyInboundIntent(input, {
              apiKey: key,
              meter: async () => {}
            }),
          client: db as never,
          notify: async (input) => {
            notified.push({ ...input });
          }
        }
      );
      expect(result).toEqual({ flagged: true, terminal: true, reason: "flagged" });
      expect(notified).toHaveLength(1);
      expect(notified[0]).toMatchObject({
        phoneE164: GINA_PHONE,
        stoppedFlowNames: ["WLC text"],
        strippedTags: []
      });
      // The quote the owner sees is her words. The text we send her is not.
      expect(String(notified[0]?.quote ?? "")).toMatch(/stop texting me/i);
      expect(String(notified[0]?.quote ?? "")).not.toMatch(/please stop messaging me/i);
    }
  );
});

/**
 * The new classifier (#2442): the sms and sms_stop sources decide through
 * classifyIntent, not the old classify dep. These rows pin the three
 * shapes the nightly missed when the test still injected only the old
 * dep (the review then fell back to process.env.GEMINI_API_KEY, which CI
 * does not set, and returned model_failed):
 *
 *   - Daniel P Milton: "Call me as a real person or don't call me at all"
 *     matches the regex explicit-stop list ("don't call me"), but the
 *     classifier says wants_human, so nothing is opted out and the owner
 *     hears he wants a real person.
 *   - Barbara Levy: "I will call you again when I'm ready" is not_now:
 *     pause, not an opt out.
 *   - A bare carrier keyword ("STOP") flags on the deterministic fast
 *     path with no model call at all.
 */
describe("inbound intent classifier: wants_human, not_now, and bare STOP", () => {
  const intentDeps = (key: string) => ({
    classify: (input: { text: string; businessId: string }) =>
      classifyDoNotContact(input, {
        apiKey: key,
        meter: async () => {}
      }),
    classifyIntent: (input: { text: string; businessId: string }) =>
      classifyInboundIntent(input, {
        apiKey: key,
        meter: async () => {}
      })
  });

  it(
    "\"Call me as a real person or don't call me at all\" is wants_human, never an opt-out",
    { timeout: 180_000 },
    async () => {
      const key = requireGeminiKey();
      const notified: Array<Record<string, unknown>> = [];
      const intentNotified: Array<Record<string, unknown>> = [];
      const db = scriptedClient([
        ok([{ ...{ id: "c-daniel", customer_e164: "+12088695815", alias_e164s: [], display_name: "Daniel P Milton", do_not_contact: false, tags: [] } }]),
        ok([{ id: "c-daniel" }]),
        ok([{ id: "c-daniel" }]),
        ok([]),
        ok([]),
        ok([]),
        ok([]),
        ok([]),
        ok([])
      ]);
      const result = await reviewDoNotContact(
        {
          source: "sms_stop",
          businessId: BIZ,
          phoneE164: SUSAN_PHONE,
          text: "Call me as a real person or don't call me at all",
          sourceId: "job-daniel-wants-human"
        },
        {
          ...intentDeps(key),
          client: db as never,
          notify: async (input) => {
            notified.push({ ...input });
          },
          notifyIntent: async (input) => {
            intentNotified.push({ ...(input as unknown as Record<string, unknown>) });
          }
        }
      );
      expect(result).toEqual({ flagged: false, terminal: true, reason: "wants_human" });
      // No opt-out: the owner is never told to stop, and no flow is
      // cancelled or tag stripped for this contact.
      expect(notified).toHaveLength(0);
      expect(intentNotified).toHaveLength(1);
      expect(intentNotified[0]).toMatchObject({ intent: "wants_human" });
      expect(String(intentNotified[0]?.quote ?? "")).toMatch(/real person/i);
    }
  );

  it(
    "\"I will call you again when I'm ready\" is not_now, not an opt-out",
    { timeout: 180_000 },
    async () => {
      const key = requireGeminiKey();
      const notified: Array<Record<string, unknown>> = [];
      const intentNotified: Array<Record<string, unknown>> = [];
      const db = scriptedClient([
        ok([{ id: "c-barbara", customer_e164: SUSAN_PHONE, alias_e164s: [], display_name: "Barbara Levy", do_not_contact: false, tags: [] }]),
        ok([{ id: "c-barbara" }]),
        ok([{ id: "c-barbara" }]),
        ok([]),
        ok([]),
        ok([]),
        ok([]),
        ok([]),
        ok([])
      ]);
      const result = await reviewDoNotContact(
        {
          source: "sms",
          businessId: BIZ,
          phoneE164: SUSAN_PHONE,
          text: "I will call you again when I'm ready",
          sourceId: "job-barbara-not-now"
        },
        {
          ...intentDeps(key),
          client: db as never,
          notify: async (input) => {
            notified.push({ ...input });
          },
          notifyIntent: async (input) => {
            intentNotified.push({ ...(input as unknown as Record<string, unknown>) });
          }
        }
      );
      expect(result).toEqual({ flagged: false, terminal: true, reason: "not_now" });
      expect(notified).toHaveLength(0);
      expect(intentNotified).toHaveLength(1);
      expect(intentNotified[0]).toMatchObject({ intent: "not_now" });
    }
  );

  it(
    "bare STOP on the fast path flags with no model call",
    { timeout: 180_000 },
    async () => {
      const key = requireGeminiKey();
      const susanContact = {
        id: "c-susan",
        customer_e164: SUSAN_PHONE,
        alias_e164s: [],
        display_name: "Susan Nelson",
        do_not_contact: false,
        tags: ["Needs Follow Up", "Engaged"]
      };
      const cadenceRun = {
        id: "run-d8fdb32a",
        status: "awaiting_reply",
        context: { trigger: { from: SUSAN_PHONE } },
        revision: 3,
        flow_id: "flow-cadence"
      };
      const db = scriptedClient([
        ok([{ ...susanContact }]),
        ok([{ id: "c-susan" }]),
        ok([{ id: "c-susan" }]),
        ok([cadenceRun]),
        ok([{ id: "flow-cadence", name: "Needs Follow Up cadence" }]),
        ok([{ id: "run-d8fdb32a" }]),
        ok([{ id: "sched-1" }]),
        ok([]),
        ok([])
      ]);
      const notified: Array<Record<string, unknown>> = [];
      // The classifier must never run here: a throwing dep proves the
      // carrier-keyword fast path settles the text deterministically.
      const result = await reviewDoNotContact(
        {
          source: "sms_stop",
          businessId: BIZ,
          phoneE164: SUSAN_PHONE,
          text: "STOP",
          sourceId: "job-bare-stop"
        },
        {
          ...intentDeps(key),
          classifyIntent: async () => {
            throw new Error("classifier must not run on the bare-STOP fast path");
          },
          client: db as never,
          notify: async (input) => {
            notified.push({ ...input });
          }
        }
      );
      expect(result).toEqual({ flagged: true, terminal: true, reason: "flagged" });
      expect(notified).toHaveLength(1);
      expect(notified[0]).toMatchObject({
        quote: "STOP",
        stoppedFlowNames: ["Needs Follow Up cadence"],
        strippedTags: ["Needs Follow Up", "Engaged"]
      });
    }
  );
});
