/**
 * Fail-first tests for the shared inbound intent classifier (NCPO brief,
 * Brian Dec 4 audit pt1418u): one quick classifier for inbound texts, plus
 * booking confirmations only after a confirmed booking.
 *
 * Real texts from the brief:
 * - Hannah Fagerstrom: "Stop. " must opt out (carrier keyword, punctuation
 *   tolerant) and write the platform opt out even when a flow only tags
 *   the lead "passed".
 * - Margarita Romero: "Stop out" must opt out.
 * - Daniel P Milton: "Good morning Amy yeah you can call anytime. I really
 *   don't care but I'm not gonna talk to AI and I'm not going to coordinate
 *   things through a machine either. Call me as a real person or don't call
 *   me at all." must be wants_human, never an opt out.
 * - Chrissy Randel: "Running ads now zero anything from them" is
 *   interested_pain; the reply acknowledges the pain and asks one follow
 *   up, with no price in it.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/gemini-generate-content", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/gemini-generate-content")>();
  return { ...actual, geminiGenerateTextDetailed: vi.fn() };
});
vi.mock("@/lib/billing/ai-spend-meter", () => ({
  meterGeminiSpendForBusiness: vi.fn().mockResolvedValue(undefined)
}));

import { geminiGenerateTextDetailed, GeminiEmptyError } from "@/lib/gemini-generate-content";
import { classifyInboundIntent } from "@/lib/inbound-intent/classify";
import {
  buildInterestedPainAck,
  clampForInboundIntent,
  clipInboundQuote,
  decideInboundIntent,
  fastPathInboundIntent,
  flowClassifyPlatformIntent,
  interestedPainOwnerAlert,
  matchesCarrierStopKeyword,
  mentionsHumanPreference,
  needsReviewOwnerAlert,
  notNowOwnerAlert,
  parseInboundIntentDecision,
  wantsHumanOwnerAlert,
  type ClassifiedInboundIntent
} from "../supabase/functions/_shared/inbound_intent";
import { reviewDoNotContact } from "@/lib/do-not-contact/review";
import { guardBookingClaimText } from "../supabase/functions/_shared/booking_claim_guard";

const BIZ = "11111111-1111-4111-8111-111111111111";
const PHONE = "+15551234567";

const DANIEL_TEXT =
  "Good morning Amy yeah you can call anytime. I really don't care but I'm not gonna talk to AI " +
  "and I'm not going to coordinate things through a machine either. " +
  "Call me as a real person or don't call me at all.";

const CHRISSY_TEXT = "Running ads now zero anything from them";

const NOT_NOW_TEXT = "Please no messages, I will call you again when I'm ready.";

function wantsHumanDecision(): ClassifiedInboundIntent {
  return {
    ok: true,
    decision: {
      intent: "wants_human",
      confidence: 0.9,
      quote: "Call me as a real person or don't call me at all."
    }
  };
}

function notNowDecision(): ClassifiedInboundIntent {
  return {
    ok: true,
    decision: {
      intent: "not_now",
      confidence: 0.9,
      quote: "I will call you again when I'm ready"
    }
  };
}

function interestedPainDecision(): ClassifiedInboundIntent {
  return {
    ok: true,
    decision: {
      intent: "interested_pain",
      confidence: 0.9,
      quote: "Running ads now zero anything from them"
    }
  };
}

afterEach(() => {
  vi.clearAllMocks();
  delete process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_INBOUND_INTENT_MODEL;
});

describe("inbound intent fast path", () => {
  it("treats bare STOP with punctuation or emoji as a carrier keyword (Hannah)", () => {
    for (const text of ["Stop.", "Stop. ", "Stop!", "STOP 🛑", "stop", "STOP"]) {
      expect(matchesCarrierStopKeyword(text)).toBe(true);
      expect(fastPathInboundIntent(text)).toEqual({
        intent: "opt_out",
        source: "carrier_keyword"
      });
    }
  });

  it("treats bare stop phrases as opt out (Margarita)", () => {
    expect(fastPathInboundIntent("Stop out")).toEqual({
      intent: "opt_out",
      source: "bare_stop"
    });
    expect(fastPathInboundIntent("opt out")).toEqual({
      intent: "opt_out",
      source: "bare_stop"
    });
    expect(fastPathInboundIntent("please stop")).toEqual({
      intent: "opt_out",
      source: "bare_stop"
    });
    expect(fastPathInboundIntent("stop please")).toEqual({
      intent: "opt_out",
      source: "bare_stop"
    });
  });

  it("keeps the no-reply phrases as no_reply", () => {
    expect(fastPathInboundIntent("Please don't respond.")).toEqual({
      intent: "no_reply",
      source: "no_reply_phrase"
    });
  });

  it("does not opt out on the deny list", () => {
    expect(fastPathInboundIntent("stop by the office tomorrow")).toBeNull();
    expect(fastPathInboundIntent("don't stop calling")).toBeNull();
    expect(fastPathInboundIntent("stop, I'll call you back")).toBeNull();
    expect(mentionsHumanPreference("stop by the office tomorrow")).toBe(false);
  });
});

describe("decideInboundIntent", () => {
  it("labels Daniel wants_human and never opts out (explicit stop + classifier)", () => {
    const decided = decideInboundIntent({
      text: DANIEL_TEXT,
      explicitStop: true,
      classified: wantsHumanDecision()
    });
    expect(decided.action).toBe("wants_human");
    expect(decided.quote).toContain("real person");
    expect(mentionsHumanPreference(DANIEL_TEXT)).toBe(true);
    const alert = wantsHumanOwnerAlert({ name: "Daniel P Milton", quote: decided.quote ?? "" });
    expect(alert).toContain("wants to talk to a real person");
    expect(alert).toContain("Call me as a real person");
    expect(alert).not.toContain("asked not to be contacted");
  });

  it("labels a pause as not_now with no opt out", () => {
    const decided = decideInboundIntent({
      text: NOT_NOW_TEXT,
      classified: notNowDecision()
    });
    expect(decided.action).toBe("not_now");
    const alert = notNowOwnerAlert({ name: "Barbara Levy", quote: decided.quote ?? "" });
    expect(alert).toContain("asked to pause contact for now");
    expect(alert).toContain("I will call you again when I'm ready");
  });

  it("takes the fast-path no_reply verdict without a classifier call", () => {
    const decided = decideInboundIntent({ text: "Please don't respond." });
    expect(decided).toEqual({
      action: "no_reply",
      confidence: 1,
      quote: "Please don't respond.",
      source: "no_reply_phrase"
    });
  });

  it("opts out on a regex hit when the classifier says opt_out", () => {
    const decided = decideInboundIntent({
      text: "stop texting me",
      explicitStop: true,
      classified: {
        ok: true,
        decision: { intent: "opt_out", confidence: 0.9, quote: "stop texting me" }
      }
    });
    expect(decided.action).toBe("opt_out");
    expect(decided.source).toBe("classifier");
  });

  it("falls back to opt out on a regex hit the classifier cannot settle", () => {
    // The classifier says "other" with high confidence: no human
    // preference wins, so the regex hit behaves as today.
    const settled = decideInboundIntent({
      text: "stop texting me",
      explicitStop: true,
      classified: {
        ok: true,
        decision: { intent: "other", confidence: 0.9, quote: null }
      }
    });
    expect(settled).toEqual({
      action: "opt_out",
      confidence: 0.9,
      quote: "stop texting me",
      source: "fallback"
    });
    // No classifier verdict at all and no human preference: same fallback.
    const unclassified = decideInboundIntent({
      text: "stop texting me",
      explicitStop: true,
      classified: null
    });
    expect(unclassified.action).toBe("opt_out");
    expect(unclassified.source).toBe("fallback");
  });

  it("treats a low-confidence verdict as unsure without a regex hit", () => {
    const decided = decideInboundIntent({
      text: CHRISSY_TEXT,
      classified: {
        ok: true,
        decision: { intent: "booking", confidence: 0.5, quote: "Thursday at 12 PM" }
      }
    });
    expect(decided.action).toBe("other");
    expect(decided.source).toBe("classifier");
  });

  it("needs review when the classifier fails on a human-preference text", () => {
    const decided = decideInboundIntent({
      text: DANIEL_TEXT,
      explicitStop: true,
      classified: { ok: false, reason: "model_failed" }
    });
    expect(decided.action).toBe("needs_review");
    const alert = needsReviewOwnerAlert({ name: "Daniel P Milton", quote: DANIEL_TEXT });
    expect(alert).toContain("please check");
    expect(alert).not.toContain("asked not to be contacted");
  });

  it("needs review on an unparseable classifier reply on a human-preference text", () => {
    // An unparseable model reply comes back ok:true with intent other and
    // confidence 0. The human-preference check must apply here too, not
    // only when classified.ok is false.
    const decided = decideInboundIntent({
      text: DANIEL_TEXT,
      explicitStop: true,
      classified: { ok: true, decision: { intent: "other", confidence: 0, quote: null } }
    });
    expect(decided).toEqual({
      action: "needs_review",
      confidence: 0,
      quote: clipInboundQuote(DANIEL_TEXT),
      source: "fallback"
    });
  });

  it("needs review on a low-confidence wants_human verdict on a human-preference text", () => {
    const decided = decideInboundIntent({
      text: DANIEL_TEXT,
      explicitStop: true,
      classified: {
        ok: true,
        decision: {
          intent: "wants_human",
          confidence: 0.5,
          quote: "Call me as a real person"
        }
      }
    });
    expect(decided.action).toBe("needs_review");
    expect(decided.source).toBe("fallback");
  });

  it("needs review on a low-confidence not_now verdict on a human-preference text", () => {
    const decided = decideInboundIntent({
      text: DANIEL_TEXT,
      explicitStop: true,
      classified: {
        ok: true,
        decision: { intent: "not_now", confidence: 0.5, quote: "call me later" }
      }
    });
    expect(decided.action).toBe("needs_review");
    expect(decided.source).toBe("fallback");
  });

  it("still opts out on an unsure verdict when the text mentions no human", () => {
    const decided = decideInboundIntent({
      text: "stop texting me",
      explicitStop: true,
      classified: { ok: true, decision: { intent: "other", confidence: 0, quote: null } }
    });
    expect(decided.action).toBe("opt_out");
    expect(decided.source).toBe("fallback");
  });

  it("still opts out when the classifier says opt_out even on a human-preference text", () => {
    const decided = decideInboundIntent({
      text: DANIEL_TEXT,
      explicitStop: true,
      classified: {
        ok: true,
        decision: { intent: "opt_out", confidence: 0.9, quote: "don't call me at all" }
      }
    });
    expect(decided.action).toBe("opt_out");
    expect(decided.source).toBe("classifier");
  });

  it("opts out via the fast path even when the classifier fails (Stop.)", () => {
    const decided = decideInboundIntent({
      text: "Stop.",
      fastPath: fastPathInboundIntent("Stop."),
      explicitStop: false,
      classified: { ok: false, reason: "model_failed" }
    });
    expect(decided.action).toBe("opt_out");
  });

  it("labels Chrissy interested_pain", () => {
    const decided = decideInboundIntent({
      text: CHRISSY_TEXT,
      classified: interestedPainDecision()
    });
    expect(decided.action).toBe("interested_pain");
  });

  it("does not opt out on deny-list text with no classifier verdict", () => {
    for (const text of ["stop by the office tomorrow", "don't stop calling"]) {
      const decided = decideInboundIntent({ text, classified: null });
      expect(decided.action).not.toBe("opt_out");
    }
  });
});

describe("parseInboundIntentDecision", () => {
  it("parses a valid decision and rejects a confident verdict with no quote", () => {
    expect(
      parseInboundIntentDecision(
        '{"intent": "wants_human", "confidence": 0.9, "quote": "Call me as a real person"}'
      )
    ).toEqual({
      intent: "wants_human",
      confidence: 0.9,
      quote: "Call me as a real person"
    });
    expect(
      parseInboundIntentDecision('{"intent": "opt_out", "confidence": 0.9, "quote": ""}')
    ).toBeNull();
    expect(parseInboundIntentDecision("not json")).toBeNull();
    expect(
      parseInboundIntentDecision('{"intent": "bogus", "confidence": 0.9, "quote": "x"}')
    ).toBeNull();
    expect(parseInboundIntentDecision('{"intent": 5, "confidence": 0.9}')).toBeNull();
    expect(parseInboundIntentDecision('{"confidence": 0.9, "quote": "x"}')).toBeNull();
    expect(parseInboundIntentDecision('{"intent": "opt_out", "confidence": }')).toBeNull();
  });

  it("covers the array, missing-confidence, quoteless, and quoteless-actionable shapes", () => {
    expect(parseInboundIntentDecision('[{"intent": "opt_out"}]')).toBeNull();
    expect(
      parseInboundIntentDecision(
        '{"intent": "interested_pain", "confidence": "high", "quote": "x"}'
      )
    ).toEqual({ intent: "interested_pain", confidence: 0, quote: "x" });
    expect(parseInboundIntentDecision('{"intent": "other", "confidence": 0.5}')).toEqual({
      intent: "other",
      confidence: 0.5,
      quote: null
    });
    expect(
      parseInboundIntentDecision('{"intent": "not_now", "confidence": 0.9, "quote": ""}')
    ).toBeNull();
    expect(
      parseInboundIntentDecision(
        '{"intent": "interested_pain", "confidence": 0.9, "quote": ""}'
      )
    ).toBeNull();
  });
});

describe("clampForInboundIntent", () => {
  it("keeps a long text's head and tail around the omission marker", () => {
    const long = `${"head ".repeat(2000)}${"tail ".repeat(2000)}`;
    const clamped = clampForInboundIntent(long);
    expect(clamped).toContain("[... omitted ...]");
    expect(clamped.startsWith("head ")).toBe(true);
    expect(clamped.endsWith("tail ")).toBe(true);
    expect(clamped.length).toBeLessThan(long.length);
    expect(clampForInboundIntent("short text")).toBe("short text");
  });
});

describe("classifyInboundIntent", () => {
  it("uses the DNC classifier model and parses the intent", async () => {
    const generate = vi.fn<typeof geminiGenerateTextDetailed>(async () => ({
      text: '{"intent": "wants_human", "confidence": 0.9, "quote": "Call me as a real person"}',
      usage: { promptTokens: 1, outputTokens: 2 }
    }));
    const meter = vi.fn(async () => undefined);
    const result = await classifyInboundIntent(
      { text: DANIEL_TEXT, businessId: BIZ },
      { generate, meter, apiKey: "k" }
    );
    expect(result).toEqual({
      ok: true,
      decision: {
        intent: "wants_human",
        confidence: 0.9,
        quote: "Call me as a real person"
      }
    });
    expect(generate.mock.calls[0]?.[0]?.model).toBe("gemini-3.5-flash-lite");
    expect(meter).toHaveBeenCalledWith(
      expect.objectContaining({ surface: "inbound_intent", model: "gemini-3.5-flash-lite" })
    );
  });

  it("reports empty text and model failures without calling the model twice", async () => {
    const generate = vi.fn<typeof geminiGenerateTextDetailed>(async () => {
      throw new Error("boom");
    });
    await expect(
      classifyInboundIntent({ text: "   ", businessId: BIZ }, { generate, apiKey: "k" })
    ).resolves.toEqual({ ok: false, reason: "empty" });
    expect(generate).not.toHaveBeenCalled();
    await expect(
      classifyInboundIntent({ text: DANIEL_TEXT, businessId: BIZ }, { generate, apiKey: "k" })
    ).resolves.toEqual({ ok: false, reason: "model_failed" });
  });

  it("meters an empty model response before reporting the failure", async () => {
    const generate = vi.fn<typeof geminiGenerateTextDetailed>(async () => {
      throw new GeminiEmptyError({ promptTokens: 3, outputTokens: 0 });
    });
    const meter = vi.fn(async () => undefined);
    await expect(
      classifyInboundIntent({ text: DANIEL_TEXT, businessId: BIZ }, { generate, meter, apiKey: "k" })
    ).resolves.toEqual({ ok: false, reason: "model_failed" });
    expect(meter).toHaveBeenCalledWith(
      expect.objectContaining({
        surface: "inbound_intent",
        usage: { promptTokens: 3, outputTokens: 0 },
        outputChars: 0
      })
    );
  });

  it("reports model_failed with no API key and no injected deps", async () => {
    // The test env strips GEMINI_API_KEY, so the default dep chain ends at
    // the missing-key return without ever calling the model.
    await expect(
      classifyInboundIntent({ text: DANIEL_TEXT, businessId: BIZ })
    ).resolves.toEqual({ ok: false, reason: "model_failed" });
  });

  it("uses an injected model override instead of the default", async () => {
    const generate = vi.fn<typeof geminiGenerateTextDetailed>(async () => ({
      text: '{"intent": "other", "confidence": 0, "quote": null}',
      usage: { promptTokens: 1, outputTokens: 2 }
    }));
    const meter = vi.fn(async () => undefined);
    const result = await classifyInboundIntent(
      { text: DANIEL_TEXT, businessId: BIZ },
      { generate, meter, apiKey: "k", model: "gemini-2.0-flash" }
    );
    expect(result).toEqual({
      ok: true,
      decision: { intent: "other", confidence: 0, quote: null }
    });
    expect(generate.mock.calls[0]?.[0]?.model).toBe("gemini-2.0-flash");
  });

  it("treats an unparseable model verdict as other with zero confidence", async () => {
    const generate = vi.fn<typeof geminiGenerateTextDetailed>(async () => ({
      text: "not json",
      usage: null
    }));
    const meter = vi.fn(async () => undefined);
    await expect(
      classifyInboundIntent({ text: DANIEL_TEXT, businessId: BIZ }, { generate, meter, apiKey: "k" })
    ).resolves.toEqual({
      ok: true,
      decision: { intent: "other", confidence: 0, quote: null }
    });
  });
});

describe("reviewDoNotContact with the intent classifier", () => {
  const appliedResult = {
    ok: true as const,
    already: false,
    phoneE164: PHONE,
    displayName: "Daniel P Milton",
    contactId: "contact-1",
    canceledRuns: 0,
    stoppedFlowNames: [],
    runsSweepComplete: true,
    canceledScheduled: 0,
    scheduledSweepComplete: true,
    unsubscribedProspects: 0,
    prospectsSweepComplete: true,
    strippedTags: [],
    tagsSweepComplete: true
  };

  // The owner-alert input type is module-private in review.ts, so derive
  // the mock's parameter type from reviewDoNotContact's deps instead.
  type NotifyIntentFn = NonNullable<
    NonNullable<Parameters<typeof reviewDoNotContact>[1]>["notifyIntent"]
  >;

  it("does not flag Daniel and alerts the owner he wants a real person", async () => {
    const classifyIntent = vi.fn(async () => wantsHumanDecision());
    const apply = vi.fn(async () => appliedResult);
    const notifyIntent = vi.fn(async (...args: Parameters<NotifyIntentFn>) => undefined);
    const result = await reviewDoNotContact(
      {
        source: "sms_stop",
        businessId: BIZ,
        phoneE164: PHONE,
        text: DANIEL_TEXT,
        sourceId: "job-1"
      },
      { classifyIntent, apply, notifyIntent, client: {} }
    );
    expect(result).toEqual({ flagged: false, terminal: true, reason: "wants_human" });
    expect(apply).not.toHaveBeenCalled();
    expect(notifyIntent).toHaveBeenCalledTimes(1);
    const alert = notifyIntent.mock.calls[0]?.[0];
    expect(alert?.summary).toContain("wants to talk to a real person");
    expect(alert?.summary).not.toContain("asked not to be contacted");
  });

  it("flags a bare STOP keyword without calling the model", async () => {
    const classifyIntent = vi.fn(async () => wantsHumanDecision());
    const apply = vi.fn(async () => appliedResult);
    const notify = vi.fn(async () => undefined);
    const result = await reviewDoNotContact(
      {
        source: "sms_stop",
        businessId: BIZ,
        phoneE164: PHONE,
        text: "Stop.",
        sourceId: "job-1"
      },
      { classifyIntent, apply, notify, client: {} }
    );
    expect(result.flagged).toBe(true);
    expect(classifyIntent).not.toHaveBeenCalled();
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("needs review when the classifier fails on Daniel", async () => {
    const classifyIntent = vi.fn(async () => ({ ok: false as const, reason: "model_failed" as const }));
    const apply = vi.fn(async () => appliedResult);
    const notifyIntent = vi.fn(async () => undefined);
    const result = await reviewDoNotContact(
      {
        source: "sms_stop",
        businessId: BIZ,
        phoneE164: PHONE,
        text: DANIEL_TEXT,
        sourceId: "job-1"
      },
      { classifyIntent, apply, notifyIntent, client: {} }
    );
    expect(result).toEqual({ flagged: false, terminal: false, reason: "needs_review" });
    expect(apply).not.toHaveBeenCalled();
    expect(notifyIntent).toHaveBeenCalledTimes(1);
  });

  it("alerts with the text quote when the verdict has none (Daniel, sms_stop)", async () => {
    const classifyIntent = vi.fn(async () => ({
      ok: true as const,
      decision: { intent: "wants_human" as const, confidence: 0.9, quote: null }
    }));
    const apply = vi.fn(async () => appliedResult);
    const notifyIntent = vi.fn(async (...args: Parameters<NotifyIntentFn>) => undefined);
    const result = await reviewDoNotContact(
      {
        source: "sms_stop",
        businessId: BIZ,
        phoneE164: PHONE,
        text: DANIEL_TEXT,
        sourceId: "job-1"
      },
      { classifyIntent, apply, notifyIntent, client: {} }
    );
    expect(result).toEqual({ flagged: false, terminal: true, reason: "wants_human" });
    expect(apply).not.toHaveBeenCalled();
    expect(notifyIntent).toHaveBeenCalledTimes(1);
    expect(notifyIntent.mock.calls[0]?.[0]?.quote).toBe(clipInboundQuote(DANIEL_TEXT));
  });

  it("flags an sms opt_out verdict with no quote using the text quote", async () => {
    const classifyIntent = vi.fn(async () => ({
      ok: true as const,
      decision: { intent: "opt_out" as const, confidence: 0.9, quote: null }
    }));
    type ApplyFn = NonNullable<
      NonNullable<Parameters<typeof reviewDoNotContact>[1]>["apply"]
    >;
    const apply = vi.fn(async (...args: Parameters<ApplyFn>) => appliedResult);
    const notifyIntent = vi.fn(async (...args: Parameters<NotifyIntentFn>) => undefined);
    const notify = vi.fn(async () => undefined);
    const result = await reviewDoNotContact(
      {
        source: "sms",
        businessId: BIZ,
        phoneE164: PHONE,
        text: "Remove me from all messages please",
        sourceId: "job-2"
      },
      { classifyIntent, apply, notifyIntent, notify, client: {} }
    );
    expect(result).toEqual({ flagged: true, terminal: true, reason: "flagged" });
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls[0]?.[1]?.quote).toBe("Remove me from all messages please");
    expect(notifyIntent).not.toHaveBeenCalled();
  });

  it("alerts with the text quote when an sms verdict has none (wants_human)", async () => {
    const classifyIntent = vi.fn(async () => ({
      ok: true as const,
      decision: { intent: "wants_human" as const, confidence: 0.9, quote: null }
    }));
    const apply = vi.fn(async () => appliedResult);
    const notifyIntent = vi.fn(async (...args: Parameters<NotifyIntentFn>) => undefined);
    const result = await reviewDoNotContact(
      {
        source: "sms",
        businessId: BIZ,
        phoneE164: PHONE,
        text: "Please have a real person call me",
        sourceId: "job-2"
      },
      { classifyIntent, apply, notifyIntent, client: {} }
    );
    expect(result).toEqual({ flagged: false, terminal: true, reason: "wants_human" });
    expect(apply).not.toHaveBeenCalled();
    expect(notifyIntent).toHaveBeenCalledTimes(1);
    expect(notifyIntent.mock.calls[0]?.[0]?.quote).toBe("Please have a real person call me");
  });
});

describe("flowClassifyPlatformIntent", () => {
  it("writes the platform opt out when the flow only tags not_interested (Hannah)", () => {
    expect(
      flowClassifyPlatformIntent({ text: "Stop. ", flowChoice: "not_interested" })
    ).toEqual({ intent: "opt_out", writeOptOut: true });
  });

  it("exposes interested_pain without an opt out (Chrissy)", () => {
    expect(
      flowClassifyPlatformIntent({
        text: CHRISSY_TEXT,
        flowChoice: "not_interested",
        classified: interestedPainDecision()
      })
    ).toEqual({ intent: "interested_pain", writeOptOut: false });
  });

  it("surfaces needs_review as other without an opt out (Daniel, model failed)", () => {
    expect(
      flowClassifyPlatformIntent({
        text: DANIEL_TEXT,
        flowChoice: "not_interested",
        explicitStop: true,
        classified: { ok: false, reason: "model_failed" }
      })
    ).toEqual({ intent: "other", writeOptOut: false });
  });
});

describe("interested_pain reply", () => {
  it("acknowledges the pain, asks one follow up, and names no price (Chrissy)", () => {
    const reply = buildInterestedPainAck({ name: "Chrissy Randel", quote: CHRISSY_TEXT });
    expect(reply).toContain("Running ads now zero anything from them");
    expect(reply).toMatch(/zero|not (getting|working)|no results/i);
    expect(reply).not.toMatch(/\$\s?\d/);
    expect(reply).not.toMatch(/\bprice\b/i);
    expect(reply).toMatch(/\?/);
    const alert = interestedPainOwnerAlert({ name: "Chrissy Randel", quote: CHRISSY_TEXT });
    expect(alert).toContain("shared a pain point");
    expect(alert).toContain("Running ads now zero anything from them");
  });
});

describe("guardBookingClaimText", () => {
  const base = {
    businessId: BIZ,
    customerText: "Thursday at 12 PM works perfect",
    customerPhone: PHONE,
    timezone: "America/Denver",
    platformBaseUrl: "https://platform.example",
    bearer: "secret",
    path: "flow" as const
  };
  const mcpText =
    "You're all set, Sabrina! Brett will call you tomorrow, Thursday 12/3, at 12:00 PM Mountain time";

  it("rewrites an unbacked booking claim from the flow route verdict", async () => {
    const fetchFn = vi.fn(async () =>
      Response.json({
        ok: true,
        data: {
          reply: "Thanks, I've passed Thursday, December 3 at 12:00 PM to the team and they'll confirm shortly.",
          rewritten: true,
          reason: "no_upcoming_booking"
        }
      })
    );
    const result = await guardBookingClaimText({ ...base, body: mcpText, fetchFn });
    expect(result.rewritten).toBe(true);
    expect(result.body).toContain("Thanks, I've passed");
    expect(result.body).not.toContain("You're all set");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("leaves a backed claim untouched", async () => {
    const fetchFn = vi.fn(async () =>
      Response.json({ ok: true, data: { reply: mcpText, rewritten: false, reason: "existing_booking" } })
    );
    const result = await guardBookingClaimText({ ...base, body: mcpText, fetchFn });
    expect(result).toEqual({ body: mcpText, rewritten: false, reason: "existing_booking" });
  });

  it("never calls the route for a text that states no booking", async () => {
    const fetchFn = vi.fn(async () => Response.json({ ok: true, data: {} }));
    const result = await guardBookingClaimText({
      ...base,
      body: "Thanks for reaching out, what can I help with?",
      fetchFn
    });
    expect(result.rewritten).toBe(false);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("fails closed to the neutral handoff when the route is unreachable", async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error("unreachable");
    });
    const result = await guardBookingClaimText({ ...base, body: mcpText, fetchFn });
    expect(result.rewritten).toBe(true);
    expect(result.body).toContain("Thanks, I've passed");
  });

  it("falls back to the unverified rewrite when the route is unreachable and nothing is asserted", async () => {
    // "That time works" affirms a slot but asserts no booking, so the
    // unreachable route degrades to the unverified reply, not the
    // neutral booking handoff.
    const fetchFn = vi.fn(async () => {
      throw new Error("unreachable");
    });
    const result = await guardBookingClaimText({
      ...base,
      body: "That time works for Dave.",
      customerText: "Tell Dave that 5pm works for him",
      fetchFn
    });
    expect(result.rewritten).toBe(true);
    expect(result.body).toContain("can't confirm that time");
    expect(result.body).not.toContain("Thanks, I've passed");
  });

  it("falls back to the global fetch when no fetchFn is given", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("unreachable"));
    try {
      const result = await guardBookingClaimText({ ...base, body: mcpText });
      expect(result.rewritten).toBe(true);
      expect(result.body).toContain("Thanks, I've passed");
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("passes no customer phone when none is known", async () => {
    const fetchFn = vi.fn(async () =>
      Response.json({ ok: true, data: { reply: mcpText, rewritten: false, reason: "existing_booking" } })
    );
    const result = await guardBookingClaimText({
      ...base,
      body: mcpText,
      customerPhone: undefined,
      fetchFn
    });
    expect(result).toEqual({ body: mcpText, rewritten: false, reason: "existing_booking" });
    expect(fetchFn).toHaveBeenCalledWith(
      "https://platform.example/api/internal/availability-confirmation",
      expect.objectContaining({ body: expect.not.stringContaining("customerPhone") })
    );
  });

  it("fails closed to the neutral handoff when the route answers not-ok", async () => {
    const fetchFn = vi.fn(async () => ({ ok: false, status: 503 }));
    const result = await guardBookingClaimText({
      ...base,
      body: mcpText,
      fetchFn: fetchFn as unknown as typeof fetch
    });
    expect(result.rewritten).toBe(true);
    expect(result.body).toContain("Thanks, I've passed");
  });

  it("fails closed to the neutral handoff when the route answers no reply", async () => {
    const fetchFn = vi.fn(async () => Response.json({ ok: true, data: {} }));
    const result = await guardBookingClaimText({ ...base, body: mcpText, fetchFn });
    expect(result.rewritten).toBe(true);
    expect(result.body).toContain("Thanks, I've passed");
  });

  it("defaults a missing verdict reason to guarded", async () => {
    const fetchFn = vi.fn(async () =>
      Response.json({ ok: true, data: { reply: mcpText, rewritten: false } })
    );
    const result = await guardBookingClaimText({ ...base, body: mcpText, fetchFn });
    expect(result).toEqual({ body: mcpText, rewritten: false, reason: "guarded" });
  });

  it("fails closed on a non-Error route failure", async () => {
    const fetchFn = vi.fn(async () => {
      throw "boom";
    });
    const result = await guardBookingClaimText({ ...base, body: mcpText, fetchFn });
    expect(result.rewritten).toBe(true);
    expect(result.body).toContain("Thanks, I've passed");
  });

  it("falls back to the unverified rewrite with no timezone when the route is unreachable", async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error("unreachable");
    });
    const result = await guardBookingClaimText({
      ...base,
      body: "That time works for Dave.",
      customerText: "Tell Dave that 5pm works for him",
      timezone: undefined,
      fetchFn
    });
    expect(result.rewritten).toBe(true);
    expect(result.body).toContain("can't confirm that time");
    expect(result.body).not.toContain("Thanks, I've passed");
  });
});
