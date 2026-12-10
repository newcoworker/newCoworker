/**
 * Live Gemini client for the e2e suite, the REAL model, not a mock.
 *
 * Why this exists: the reply-reasoning trailer leaked to a real customer
 * because unit tests exercise our parsing with strings we wrote, while the
 * bug was in what the MODEL actually emits (it mangled the ⟦reasoning⟧
 * marker). Only a live call catches that class. These helpers mirror the
 * production call shapes:
 *
 *  - `geminiJson`, matches ai-flow-worker's geminiJsonForPrompt config
 *    (responseMimeType application/json, thinking minimal, same default
 *    model) so classify/extract e2e results are what the worker would get.
 *    Gemini 3 omits temperature (Google's default). Gemini 2.5 still sends
 *    temperature 0 and a mapped thinkingBudget.
 *  - `geminiChatReply`, a system-instructed multi-turn text reply, the shape
 *    of the SMS assistant turn. Callers may pass temperature 0 for CI
 *    stability; Gemini 3 drops it, Gemini 2.5 still sends it.
 *  - `geminiChat`, the same turn with optional function declarations.
 *    Callers that need the model's function calls or finishReason use
 *    this. `geminiChatReply` is the text of that result.
 *
 * Bounded transient retry mirrors the worker's fetchWithTransientRetry.
 * An empty completion is retried once on the chat path. A
 * MALFORMED_FUNCTION_CALL is not: that finish reason means the model
 * tried to call a tool, and retrying it as empty text hides the call.
 */

import { geminiTextGenerationConfig } from "../../supabase/functions/_shared/gemini_thinking";
import { recordRawUsage, type RawUsageMetadata } from "./usage-log";

/**
 * Same default the ai-flow-worker uses for extract/classify (bumped with
 * the Jul 21 2026 fleet migration, PR #809), also the fleet's
 * SMS_CHAT_MODEL default, so `geminiChatReply` exercises the tenant model.
 */
export const E2E_GEMINI_MODEL = process.env.AIFLOW_EXTRACT_MODEL ?? "gemini-3.5-flash-lite";

/**
 * 5 attempts with 1s/2s/4s/8s backoff (~15s worst case). The old
 * 3-attempt/~1.5s policy lost a whole CI run to a sustained "high demand"
 * 503 spike (main push 2026-07-16); the suite runs file-serial, so the
 * longer waits cost time only during an actual capacity incident.
 */
const MAX_ATTEMPTS = 5;

export function transientBackoffMs(attempt: number): number {
  return 1000 * 2 ** (attempt - 1);
}

export function requireGeminiKey(): string {
  const key = process.env.GOOGLE_API_KEY ?? process.env.GEMINI_API_KEY ?? "";
  if (!key) {
    throw new Error(
      "e2e requires GOOGLE_API_KEY (or GEMINI_API_KEY), locally: source .env; CI: repo secret."
    );
  }
  return key;
}

type GeminiBody = {
  candidates?: Array<{
    content?: { parts?: Array<Record<string, unknown>> };
    finishReason?: string;
    safetyRatings?: unknown;
  }>;
  promptFeedback?: unknown;
  usageMetadata?: RawUsageMetadata;
  error?: { message?: string };
};

/** Gemini function declaration, the generateContent `functionDeclarations` shape. */
export type GeminiFunctionDeclaration = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

export type GeminiFunctionCall = {
  name: string;
  args: Record<string, unknown>;
};

export type GeminiContent = {
  role: "user" | "model";
  parts: Array<Record<string, unknown>>;
};

export type GeminiChatResult = {
  text: string;
  functionCalls: GeminiFunctionCall[];
  /** Candidate finishReason, or null when the response omitted it. */
  finishReason: string | null;
  /**
   * Raw model candidate, including function-call parts and any thought
   * signature. Echo this part-for-part on the next turn. Rebuilding the
   * call drops the signature and the following request is rejected.
   */
  modelContent: GeminiContent | null;
};

/**
 * Whether an empty chat completion should be retried once.
 *
 * A stuck Gemini returns HTTP 200 with no text, no tool call, and a
 * normal finish reason. The production llm-router retries that once.
 * MALFORMED_FUNCTION_CALL is a different draw: the model tried to invoke
 * a tool (often one this request never declared) and the candidate text
 * is empty. Retrying it pushes the model to write prose and hides the
 * failed call. A parsed function call with no accompanying text is real
 * output, not an empty completion.
 */
export function shouldRetryEmptyGeminiCompletion(input: {
  text: string;
  functionCallCount: number;
  finishReason: string | null;
  emptyRetryLeft: number;
  attempt: number;
  maxAttempts: number;
}): boolean {
  if (input.text !== "") return false;
  if (input.functionCallCount > 0) return false;
  if (input.finishReason === "MALFORMED_FUNCTION_CALL") return false;
  return input.emptyRetryLeft > 0 && input.attempt < input.maxAttempts;
}

function textFromParts(parts: Array<Record<string, unknown>>): string {
  return parts.map((part) => (typeof part.text === "string" ? part.text : "")).join("");
}

function functionCallsFromParts(parts: Array<Record<string, unknown>>): GeminiFunctionCall[] {
  const calls: GeminiFunctionCall[] = [];
  for (const part of parts) {
    const fc = part.functionCall;
    if (!fc || typeof fc !== "object" || Array.isArray(fc)) continue;
    const name = (fc as { name?: unknown }).name;
    const args = (fc as { args?: unknown }).args;
    if (typeof name !== "string" || name.length === 0) continue;
    calls.push({
      name,
      args:
        args && typeof args === "object" && !Array.isArray(args)
          ? (args as Record<string, unknown>)
          : {}
    });
  }
  return calls;
}

async function generateContent(
  payload: Record<string, unknown>,
  model: string = E2E_GEMINI_MODEL,
  opts: { retryEmptyOnce?: boolean } = {}
): Promise<GeminiChatResult> {
  const key = requireGeminiKey();
  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${model}` +
    `:generateContent?key=${encodeURIComponent(key)}`;
  let lastErr: unknown;
  // Mirrors the production llm-router's empty-completion retry (PR #766):
  // a stuck Gemini can return HTTP 200 with no text and no tool call. The
  // router retries the upstream ONCE on the chat path; a second empty
  // response is surfaced as-is (the test then fails honestly).
  // MALFORMED_FUNCTION_CALL is not that draw. shouldRetryEmptyGeminiCompletion
  // refuses it, and refuses a real function call that simply has no text.
  let emptyRetryLeft = opts.retryEmptyOnce ? 1 : 0;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      const transient = res.status === 429 || res.status >= 500;
      if (!res.ok && transient && attempt < MAX_ATTEMPTS) {
        await res.text().catch(() => {});
        await new Promise((r) => setTimeout(r, transientBackoffMs(attempt)));
        continue;
      }
      const body = (await res.json()) as GeminiBody;
      if (!res.ok) {
        throw new Error(`gemini ${res.status}: ${body.error?.message ?? "unknown error"}`);
      }
      recordRawUsage(model, body.usageMetadata);
      const parts = (body.candidates?.[0]?.content?.parts ?? []) as Array<Record<string, unknown>>;
      const text = textFromParts(parts);
      const functionCalls = functionCallsFromParts(parts);
      const finishReason = body.candidates?.[0]?.finishReason ?? null;
      const modelContent: GeminiContent | null =
        parts.length > 0 ? { role: "model", parts } : null;
      if (text === "" && functionCalls.length === 0) {
        // Same observability the llm-router logs on this draw, an empty
        // 200 is undebuggable from the assertion diff alone. The finish
        // reason is part of the result callers read, so a
        // MALFORMED_FUNCTION_CALL is visible without a retry.
        console.error(
          `e2e gemini: empty completion (model=${model}, ` +
            `finishReason=${finishReason ?? "unknown"}, ` +
            `promptFeedback=${JSON.stringify(body.promptFeedback ?? null)})`
        );
        if (
          shouldRetryEmptyGeminiCompletion({
            text,
            functionCallCount: functionCalls.length,
            finishReason,
            emptyRetryLeft,
            attempt,
            maxAttempts: MAX_ATTEMPTS
          })
        ) {
          emptyRetryLeft -= 1;
          await new Promise((r) => setTimeout(r, transientBackoffMs(attempt)));
          continue;
        }
      }
      return { text, functionCalls, finishReason, modelContent };
    } catch (e) {
      lastErr = e;
      if (attempt === MAX_ATTEMPTS) throw e;
      await new Promise((r) => setTimeout(r, transientBackoffMs(attempt)));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** Strict-JSON call, the ai-flow-worker's exact generationConfig. */
export async function geminiJson(prompt: string): Promise<string> {
  const result = await generateContent({
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: geminiTextGenerationConfig({
      model: E2E_GEMINI_MODEL,
      temperature: 0,
      responseMimeType: "application/json",
      // Same posture as the worker: structured extraction/classify needs no
      // chain-of-thought. Gemini 3 gets thinkingLevel, 2.5 gets the mapped
      // thinkingBudget.
      thinkingLevel: "minimal"
    })
  });
  return result.text;
}

export type ChatTurn = { role: "user" | "model"; text: string };

export type GeminiChatOptions = {
  temperature?: number;
  /** Real function declarations. Omit to keep a text-only turn. */
  tools?: GeminiFunctionDeclaration[];
};

/**
 * System-instructed conversational turn, including function calls and
 * the candidate finishReason. `model` defaults to E2E_GEMINI_MODEL (the
 * fleet's SMS_CHAT_MODEL default); pass an override to pin a scenario
 * to the exact model a tenant runs. Empty text with no function call is
 * retried once, except MALFORMED_FUNCTION_CALL, which is returned as-is
 * so the caller can see the finish reason. The JSON path has no empty
 * retry, so geminiJson does not use this.
 */
/**
 * Same turn as {@link geminiChat}, with caller-built contents so a tool
 * loop can echo the raw model parts and send function responses.
 */
export async function geminiChatContents(
  systemInstruction: string,
  contents: GeminiContent[],
  model?: string,
  opts: GeminiChatOptions = {}
): Promise<GeminiChatResult> {
  const tools = opts.tools ?? [];
  return generateContent(
    {
      systemInstruction: { parts: [{ text: systemInstruction }] },
      contents,
      ...(tools.length > 0 ? { tools: [{ functionDeclarations: tools }] } : {}),
      generationConfig: geminiTextGenerationConfig({
        model: model ?? E2E_GEMINI_MODEL,
        temperature: opts.temperature ?? 0
      })
    },
    model,
    { retryEmptyOnce: true }
  );
}

export async function geminiChat(
  systemInstruction: string,
  turns: ChatTurn[],
  model?: string,
  opts: GeminiChatOptions = {}
): Promise<GeminiChatResult> {
  return geminiChatContents(
    systemInstruction,
    turns.map((turn) => ({ role: turn.role, parts: [{ text: turn.text }] })),
    model,
    opts
  );
}

/**
 * Text of {@link geminiChat}. Callers that need function calls or the
 * finish reason use geminiChat instead.
 */
export async function geminiChatReply(
  systemInstruction: string,
  turns: ChatTurn[],
  model?: string,
  opts: { temperature?: number } = {}
): Promise<string> {
  const result = await geminiChat(systemInstruction, turns, model, opts);
  return result.text;
}
