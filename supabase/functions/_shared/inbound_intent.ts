/**
 * One shared quick intent classifier for inbound texts (NCPO brief, Brian
 * Dec 4 audit pt1418u).
 *
 * Used by telnyx-sms-inbound, sms-inbound-worker, the DNC review route
 * (src/lib/do-not-contact/review.ts) and, as a read only signal, the flow
 * classify step. The Next.js side calls the same module through
 * src/lib/inbound-intent/classify.ts, which reuses the existing DNC
 * classifier client and its current model gemini-3.5-flash-lite.
 *
 * Step 1 is deterministic and needs no model call. Step 2 is one small
 * JSON call. Step 3 is the safe fallback when the model fails, times out,
 * or is unsure. Pure: no I/O, no imports with side effects, so both the
 * Deno edge functions and Vitest can import it directly.
 *
 * Real cases behind the labels (all verified against prod data, read only):
 * - Hannah Fagerstrom: "Stop. " is opt_out (carrier keyword with a period).
 * - Margarita Romero: "Stop out" is opt_out (bare stop plus "out").
 * - Daniel P Milton: "Call me as a real person or don't call me at all"
 *   is wants_human, never opt_out, even though the regex explicit-stop
 *   list matches "don't call me".
 * - Chrissy Randel: "Running ads now zero anything from them" is
 *   interested_pain, still engaged.
 * - Barbara Levy: "I will call you again when I'm ready" is not_now.
 * - Joseph: "Please don't respond." is no_reply.
 */

import { customerAskedNoReply } from "./sms_no_reply.ts";
import { NO_EM_DASH_PROMPT_LINE, US_SPELLING_PROMPT_LINE } from "./sms_prompt_lines.ts";

/** Verbatim excerpt cap, same as the do-not-contact quote cap. */
export const INBOUND_INTENT_QUOTE_MAX = 160;

/** Labels, exactly one primary. */
export type InboundIntent =
  | "opt_out"
  | "wants_human"
  | "not_now"
  | "interested_pain"
  | "booking"
  | "no_reply"
  | "question"
  | "other";

export const INBOUND_INTENT_LABELS: InboundIntent[] = [
  "opt_out",
  "wants_human",
  "not_now",
  "interested_pain",
  "booking",
  "no_reply",
  "question",
  "other"
];

/** Confidence at or above which a model verdict decides. */
export const INBOUND_INTENT_CONFIDENCE_MIN = 0.7;

/**
 * Normalize: NFKC, fold curly quotes, lowercase, trim, drop leading and
 * trailing punctuation and emoji, collapse spaces. Inner punctuation stays,
 * except the keyword test drops trailing "." and "!" through this same
 * normalization.
 */
export function normalizeInboundIntentText(text: string): string {
  const folded = text
    .normalize("NFKC")
    .replace(/[\u2018\u2019\u201B\u2032]/g, "'")
    .toLowerCase();
  const trimmed = folded
    .trim()
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .replace(/[^\p{L}\p{N}]+$/u, "");
  return trimmed.replace(/\s+/g, " ").trim();
}

/** Carrier keywords, punctuation tolerant, whole message only. */
const CARRIER_STOP_KEYWORDS = new Set([
  "stop",
  "stopall",
  "unsubscribe",
  "cancel",
  "end",
  "quit",
  "alto",
  "baja",
  "bajar",
  "salir"
]);

/** True when the whole message is one carrier keyword, trailing punctuation or emoji aside. */
export function matchesCarrierStopKeyword(text: string): boolean {
  return CARRIER_STOP_KEYWORDS.has(normalizeInboundIntentText(text));
}

/** Bare stop with only polite words or "out". Whole message only. */
const BARE_STOP_PHRASES = new Set([
  "stop please",
  "please stop",
  "stop out",
  "opt out",
  "please opt out",
  "stop now",
  "please stop now"
]);

/**
 * Benign uses the fast path must never treat as a stop. Mirrors the deny
 * list in do_not_contact.ts (same words, same order of checks): "stop by",
 * "don't stop calling", "stop, I'll call you back".
 */
const INBOUND_INTENT_DENY_PATTERNS: RegExp[] = [
  /\bstop by\b/,
  /\bcall (you|me) back\b/,
  /\bcall me later\b/,
  /\b(calling|texting|contacting) me later\b/,
  /\bdon'?t stop\b/,
  /\bdo not stop\b/,
  /\bkeep (texting|calling|contacting|messaging)\b/,
  /\bhold on\b/,
  /\bdon'?t call me\b.*\btext me\b/,
  /\btext me instead\b/,
  /\bjust text me\b/,
  /\b(take|remove) me off the \w+ waitlist\b/
];

export type FastPathInboundIntent = {
  intent: "opt_out" | "no_reply";
  source: "carrier_keyword" | "bare_stop" | "no_reply_phrase";
};

/**
 * Step 1, deterministic fast path. Null means no fast verdict: the caller
 * runs the classifier (or, for a regex explicit stop, the decision rules).
 * The #2433 no-reply phrases stay as they are and report no_reply.
 */
export function fastPathInboundIntent(text: string): FastPathInboundIntent | null {
  const normalized = normalizeInboundIntentText(text);
  if (!normalized) return null;
  for (const deny of INBOUND_INTENT_DENY_PATTERNS) {
    if (deny.test(normalized)) return null;
  }
  if (CARRIER_STOP_KEYWORDS.has(normalized)) {
    return { intent: "opt_out", source: "carrier_keyword" };
  }
  if (BARE_STOP_PHRASES.has(normalized)) {
    return { intent: "opt_out", source: "bare_stop" };
  }
  if (customerAskedNoReply(text)) {
    return { intent: "no_reply", source: "no_reply_phrase" };
  }
  return null;
}

/** True when the text mentions a person, human, real agent, or "call anytime". */
const HUMAN_PREFERENCE_RE = /\b(real person|real agent|human|a person|call anytime)\b/i;
export function mentionsHumanPreference(text: string): boolean {
  return HUMAN_PREFERENCE_RE.test(text);
}

export const INBOUND_INTENT_SYSTEM_INSTRUCTION = `You decide what the CUSTOMER (the texter, never the assistant) means in one inbound text.

Return STRICT JSON: {"intent": "...", "confidence": 0..1, "quote": "verbatim excerpt or null"}

Labels, exactly one:
- "opt_out": asks to stop all contact from us ("stop texting me", "remove me", "take me off your list").
- "wants_human": will talk, but only with a real person, not AI ("call me as a real person", "I don't want to talk to a machine").
- "not_now": pause or later ("I will call you again when I'm ready", "call me later", "not right now").
- "interested_pain": shares a problem or complaint about results, still engaged ("running ads now zero anything from them").
- "booking": picks or asks for a time ("Thursday at 12 PM works perfect").
- "no_reply": asks us to say nothing back ("please don't respond").
- "question": asks a question with no other intent above.
- "other": anything else.

Set opt_out only when they clearly ask to stop calls, texts, or all contact. "stop, I'll call you back", "stop by the office", "don't stop calling", "hold on", and "call me later" are NOT opt_out. A complaint alone is not opt_out. A pause ("not right now", "I'll call you back") is not_now, not opt_out. Wanting a real person is wants_human, not opt_out, even when the text also says "don't call me".

confidence: 0..1. Below 0.7 the caller treats the verdict as unsure.
quote: a short verbatim excerpt of the customer's own words that shows the intent, at most ${INBOUND_INTENT_QUOTE_MAX} characters. When the intent is question or other, quote may be null.

Only the customer's words count.

${NO_EM_DASH_PROMPT_LINE}
${US_SPELLING_PROMPT_LINE}`;

/** Collapse whitespace and cap the excerpt. Empty input becomes "". */
export function clipInboundQuote(raw: string): string {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (cleaned.length <= INBOUND_INTENT_QUOTE_MAX) return cleaned;
  return `${cleaned.slice(0, INBOUND_INTENT_QUOTE_MAX - 3).trimEnd()}...`;
}

/**
 * Head plus a longer tail. The intent is usually in the whole short text,
 * so the cap is generous; a long text keeps its head and its tail.
 */
export function clampForInboundIntent(text: string, maxChars = 12_000): string {
  if (text.length <= maxChars) return text;
  const tail = Math.floor(maxChars * 0.7);
  const head = maxChars - tail;
  return `${text.slice(0, head)}\n[... omitted ...]\n${text.slice(text.length - tail)}`;
}

export type InboundIntentDecision = {
  intent: InboundIntent;
  confidence: number;
  quote: string | null;
};

/**
 * Conservative parse. Null on anything that is not a well formed decision:
 * bad JSON, an array, an unknown label, or an actionable verdict
 * (opt_out, wants_human, not_now, interested_pain) with no verbatim quote.
 * A missing confidence degrades to 0, so the caller treats it as unsure.
 */
export function parseInboundIntentDecision(raw: string): InboundIntentDecision | null {
  const stripped = raw.replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "");
  if (stripped.trim().startsWith("[")) return null;
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripped.slice(start, end + 1));
  } catch {
    return null;
  }
  const rec = parsed as { intent?: unknown; confidence?: unknown; quote?: unknown };
  if (typeof rec.intent !== "string") return null;
  const intent = rec.intent as string;
  if (!(INBOUND_INTENT_LABELS as string[]).includes(intent)) return null;
  const confidence =
    typeof rec.confidence === "number" && Number.isFinite(rec.confidence)
      ? Math.min(1, Math.max(0, rec.confidence))
      : 0;
  const quote =
    typeof rec.quote === "string" ? clipInboundQuote(rec.quote) : null;
  if (
    (intent === "opt_out" ||
      intent === "wants_human" ||
      intent === "not_now" ||
      intent === "interested_pain") &&
    !quote
  ) {
    return null;
  }
  return { intent: intent as InboundIntent, confidence, quote };
}

export type ClassifiedInboundIntent =
  | { ok: true; decision: InboundIntentDecision }
  | { ok: false; reason: "empty" | "model_failed" };

/** The decided action. needs_review is not a label: it is the safe fallback. */
export type InboundIntentAction = InboundIntent | "needs_review";

export type InboundIntentSource =
  | "carrier_keyword"
  | "bare_stop"
  | "no_reply_phrase"
  | "classifier"
  | "fallback";

export type DecidedInboundIntent = {
  action: InboundIntentAction;
  confidence: number;
  quote: string | null;
  source: InboundIntentSource;
};

/**
 * Step 2 and 3, the decision rules.
 *
 * - A fast-path opt_out (carrier keyword or bare stop) never needs the
 *   model, and the classifier never clears a true carrier STOP keyword.
 * - A regex explicit-stop hit still runs the classifier. wants_human or
 *   not_now at confidence 0.7 or above wins and nothing is opted out.
 *   A classifier opt_out opts out. Anything else on a regex hit behaves
 *   as today (opt out), unless the text mentions a person, human, real
 *   agent, or "call anytime": an unsure verdict (other, a low-confidence
 *   wants_human or not_now, or an unparseable reply) goes to needs_review.
 * - When the model fails, times out, or is unsure, and only a regex phrase
 *   matched, a text that mentions a person, human, real agent, or "call
 *   anytime" is never opted out: needs_review, alert the owner, keep AI
 *   replies paused for that contact. Otherwise behave as today.
 */
export function decideInboundIntent(args: {
  text: string;
  fastPath?: FastPathInboundIntent | null;
  explicitStop?: boolean;
  classified?: ClassifiedInboundIntent | null;
}): DecidedInboundIntent {
  const text = args.text;
  const fastPath = args.fastPath ?? fastPathInboundIntent(text);
  if (fastPath?.intent === "opt_out") {
    return {
      action: "opt_out",
      confidence: 1,
      quote: clipInboundQuote(text),
      source: fastPath.source
    };
  }
  if (fastPath?.intent === "no_reply") {
    return {
      action: "no_reply",
      confidence: 1,
      quote: clipInboundQuote(text),
      source: "no_reply_phrase"
    };
  }
  const classified = args.classified ?? null;
  if (args.explicitStop) {
    if (classified?.ok) {
      const decision = classified.decision;
      if (
        (decision.intent === "wants_human" || decision.intent === "not_now") &&
        decision.confidence >= INBOUND_INTENT_CONFIDENCE_MIN
      ) {
        return {
          action: decision.intent,
          confidence: decision.confidence,
          quote: decision.quote,
          source: "classifier"
        };
      }
      if (decision.intent === "opt_out") {
        return {
          action: "opt_out",
          confidence: decision.confidence,
          quote: decision.quote,
          source: "classifier"
        };
      }
      if (mentionsHumanPreference(text)) {
        return {
          action: "needs_review",
          confidence: 0,
          quote: clipInboundQuote(text),
          source: "fallback"
        };
      }
      return {
        action: "opt_out",
        confidence: decision.confidence,
        quote: clipInboundQuote(text),
        source: "fallback"
      };
    }
    if (mentionsHumanPreference(text)) {
      return {
        action: "needs_review",
        confidence: 0,
        quote: clipInboundQuote(text),
        source: "fallback"
      };
    }
    return {
      action: "opt_out",
      confidence: 0,
      quote: clipInboundQuote(text),
      source: "fallback"
    };
  }
  if (classified?.ok) {
    const decision = classified.decision;
    if (decision.confidence >= INBOUND_INTENT_CONFIDENCE_MIN) {
      return {
        action: decision.intent,
        confidence: decision.confidence,
        quote: decision.quote,
        source: "classifier"
      };
    }
    return {
      action: "other",
      confidence: decision.confidence,
      quote: decision.quote,
      source: "classifier"
    };
  }
  return { action: "other", confidence: 0, quote: null, source: "fallback" };
}

/**
 * The platform intent for a flow classify step, read only: the flow's own
 * choice is an input the platform intent does not depend on. opt_out means
 * the caller writes the platform opt out even when the flow only tags the
 * lead "passed". needs_review is not a flow label, so it surfaces as
 * "other" here; the caller handles the review alert itself. The caller
 * passes explicitStop from matchesExplicitStopRequest; this module stays
 * free of the do-not-contact module so neither imports the other.
 */
export function flowClassifyPlatformIntent(args: {
  text: string;
  flowChoice: string;
  explicitStop?: boolean;
  classified?: ClassifiedInboundIntent | null;
}): { intent: InboundIntent; writeOptOut: boolean } {
  void args.flowChoice;
  const decided = decideInboundIntent({
    text: args.text,
    explicitStop: args.explicitStop ?? false,
    classified: args.classified ?? null
  });
  return {
    intent: decided.action === "needs_review" ? "other" : decided.action,
    writeOptOut: decided.action === "opt_out"
  };
}

/** Owner alert for a lead who wants a real person. Never "asked not to be contacted". */
export function wantsHumanOwnerAlert(args: { name: string; quote: string }): string {
  return `${args.name} wants to talk to a real person, not the AI: '${clipInboundQuote(args.quote)}'`;
}

/** Owner alert for a lead who asked to pause contact for now. */
export function notNowOwnerAlert(args: { name: string; quote: string }): string {
  return `${args.name} asked to pause contact for now: '${clipInboundQuote(args.quote)}'`;
}

/** Owner alert for a lead who shared a pain point. */
export function interestedPainOwnerAlert(args: { name: string; quote: string }): string {
  return `${args.name} replied and shared a pain point: '${clipInboundQuote(args.quote)}'`;
}

/** Owner alert when the intent could not be settled and a person must check. */
export function needsReviewOwnerAlert(args: { name: string; quote: string }): string {
  return `please check: ${args.name} said '${clipInboundQuote(args.quote)}'`;
}

/**
 * The first reply to an interested_pain text: acknowledge the pain and ask
 * one follow up, or offer the call. No price in it: the business knowledge
 * may hand off quoting prices (KYP soul says hand off "Quoting prices or
 * discounts", while its identity says lead with entry price; that conflict
 * is surfaced in the PR, not resolved here), so the platform ack never
 * quotes one.
 */
export function buildInterestedPainAck(args: { quote: string; name?: string | null }): string {
  const quote = clipInboundQuote(args.quote);
  return (
    `Thanks for telling me: "${quote}". That sounds frustrating, getting no ` +
    `results from ads that are running is a real problem. What would help most ` +
    `right now, a quick look at what is not working, or a call to talk it through?`
  );
}
