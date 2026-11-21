/**
 * The local-model guardrails for over-cap turns (PR #2291 rework).
 *
 * Deno lockstep mirror of src/lib/dashboard-chat/local-gate.ts. The SMS
 * worker cannot import that Next.js module, so this file carries the same
 * exports with the same behavior and no imports. Keep the two in step; the
 * Brett fixtures in tests/local-gate.test.ts are the shared regression set.
 *
 * When a tenant's AI budget is used up and their over-cap choice is the free
 * local model, the local model (OwnerCoworkerLocal / Qwen) answers ONLY
 * simple turns. BA Fitness, Nov 13-14 2026: all four over-cap owner turns
 * fell back to local and all four were nonsense (a made-up policy
 * complaint, a "[Customer]..." echo, fake dashboard_run_aiflow JSON and
 * Python instead of acting, plus a memory write of an empty fact).
 *
 * Three rules, all pure and unit-tested here:
 *   (a) complexity gate: greetings, acknowledgements, and short factual
 *       questions only. Anything needing tools, flow/automation creation,
 *       lead lookups, scheduling, pricing, or multi-step work is refused
 *       with the honest message before the local model ever sees it.
 *   (b) output filter: a local reply carrying tool-call syntax, code
 *       blocks, JSON, a "[Customer]" echo, or a write claim is rejected and
 *       replaced with the honest message.
 *   (c) no memory writes: enforced where turns run (the chat-worker skips
 *       background capture for local turns and the local agent carries no
 *       memory tool), not here; this module only decides what local may say.
 */

/** What the tenant chose for over-cap turns. Default 'local'. */
export type OverCapBehavior = "local" | "pause";

/**
 * Parse a stored over_cap_behavior value. Null (a pre-migration row) means
 * the migration default, 'local'. An unknown string falls back to 'local'
 * (Brian's default): local mode sends the short handoff line once per
 * conversation per cap period instead of a flat refusal, so a corrupt
 * value must never silently pause a tenant that never chose pause.
 */
export function parseOverCapBehavior(value: unknown): OverCapBehavior {
  if (value === null || value === undefined) return "local";
  if (value === "local") return "local";
  if (value === "pause") return "pause";
  return "local";
}

/**
 * Honest reply for an over-cap turn the local model must not answer (complex
 * request, or a reply the output filter rejected). Owner-facing: the owner
 * is the one who can buy more or change the choice. Kept in lockstep with
 * the Next.js and worker copies.
 */
export const LOCAL_TURN_HONEST_MESSAGE =
  "I'm on the free model while your AI budget is used up, so I can't help with that one. Buy more usage in billing to restore full replies.";

/**
 * Customer-facing line for a local-mode turn the local model must not
 * answer (a complex ask, or a reply the output filter rejected). The
 * honest message above names billing, which only the owner can act on,
 * so customers get this handoff instead: it promises a human follow-up
 * without naming the budget. Sent at most once per conversation per cap
 * period (callers dedupe on the delivered copy), then silence; pause
 * mode never sends it. Kept in lockstep with the Next.js and worker copies.
 */
export const LOCAL_HANDOFF_LINE = "Let me have someone get back to you.";

/** The turn refers to the conversation itself; the stateless local model has no reliable memory of it. */
const CONVERSATION_REFERENCE =
  /\b(what are you talking about|what did you (\w+\s+)?(say|mean)|what do you mean|you (said|just said)|earlier (you|in this)|this conversation|as I (said|mentioned)|like I said)\b/i;

/** Tool, flow, scheduling, pricing, lookup, or multi-step work. */
const COMPLEX_SIGNALS = [
  /\b(create|run|add|build|set\s+up|make|start|edit|update|change|delete|remove|connect)\b.{0,40}\b(flow|automation|aiflow|workflow|campaign|sequence)\b/i,
  /\b(flow|automation|aiflow|workflow)\b/i,
  /\b(schedule|book|reschedule|cancel|move|push|postpone)\b.{0,30}\b(appointment|call|meeting|booking|slot)\b/i,
  /\b(how\s+much|price|pricing|cost|quote|charge)\b/i,
  /\b(look\s+up|find|search|show\s+me|pull\s+up)\b.{0,30}\b(lead|contact|customer|client)\b/i,
  /\bwhere\s+(is|did|does)\b.{0,40}\b(from|come\s+from)\b/i,
  /\bas\s+a\s+lead\b/i,
  /\b(call|text|message|email)\b.{0,30}\b(lead|contact|customer|client|patient|them|him|her)\b/i,
  /\b(remember|save|note|record|store)\b.{0,30}\b(for|this|that|it|me)\b/i,
  /https?:\/\/\S+/i,
  /\b(sheet|spreadsheet|csv|doc)\b/i
];

const TOOL_CALL_SYNTAX =
  /\b(?:dashboard_\w+|dashboardrun_\w+|run_aiflow|create_aiflow)\b/i;

/** A JSON object (quoted key followed by a colon) anywhere in the reply. */
const JSON_OBJECT = /"[^"\n]{1,60}"\s*:/;

/** The "[Customer]..." echo signature from the Nov 13 Brett turn. */
const CUSTOMER_ECHO = /\[customer\]/i;

/**
 * A completion verb the model uses to claim it already did the work. The
 * local model has no tools in a gated turn, so any such claim is a lie.
 * Mirrors the owner-SMS fallback write-claim patterns (which the SMS
 * worker cannot import from here).
 */
const WRITE_CLAIM =
  /\b(?:i(?:'ve| have)?|we(?:'ve| have)?)\s+(?:just\s+|already\s+)?(?:made|saved|set|recorded|updated|changed|stored|noted|logged|enabled|disabled|scheduled|booked|added|captured|written)\b/i;

function isShortSingleAsk(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > 200) return false;
  const sentences = trimmed.split(/[.!?]+/).filter((s) => s.trim().length > 0);
  return sentences.length <= 1;
}

/**
 * Decide whether the local model may answer this owner message. "simple"
 * covers greetings, acknowledgements, and short questions that do not match
 * any complex signal. Everything else is "complex" and gets the honest
 * message instead of a local turn.
 *
 * Order matters: the conversation-reference, length, and signal checks run
 * first, so a greeting never overrides them. "Hi, where is Jesse Wadley
 * from?" is still a lead lookup, and "Hi. Can you add the sheet?" is still
 * multi-sentence work. A greeting is simple only when it also passes every
 * check above.
 */
export function classifyLocalTurn(message: string): "simple" | "complex" {
  const text = message.trim();
  if (text.length === 0) return "complex";
  if (CONVERSATION_REFERENCE.test(text)) return "complex";
  if (!isShortSingleAsk(text)) return "complex";
  for (const signal of COMPLEX_SIGNALS) {
    if (signal.test(text)) return "complex";
  }
  return "simple";
}

/**
 * Decide whether a local model's reply may be shown. False when the reply
 * carries tool-call syntax, a fenced or inline code block, a JSON object,
 * a "[Customer]" echo, or a claim that work was done.
 */
export function localReplyPassesFilter(reply: string): boolean {
  const text = reply.trim();
  if (text.length === 0) return false;
  if (text.includes("```")) return false;
  if (TOOL_CALL_SYNTAX.test(text)) return false;
  if (JSON_OBJECT.test(text)) return false;
  if (CUSTOMER_ECHO.test(text)) return false;
  if (WRITE_CLAIM.test(text)) return false;
  return true;
}
