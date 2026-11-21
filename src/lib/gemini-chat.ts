/**
 * Gemini Developer API `generateContent` with FUNCTION CALLING, the
 * multi-turn sibling of src/lib/gemini-generate-content.ts (which is
 * deliberately single-shot text-only and used by many surfaces; extending
 * its contract for tools would ripple through every caller).
 *
 * One call = one model step. The caller owns the tool loop: when the
 * response carries `functionCall` parts, execute them, append the model
 * content + a `functionResponse` user turn to `contents`, and call again.
 * See src/lib/webchat/gemini-engine.ts for the consumer.
 *
 * @see https://ai.google.dev/gemini-api/docs/function-calling
 */

import {
  extractGeminiUsage,
  isThinkingLevelRejection,
  thinkingLevelFallback,
  type GeminiUsage
} from "@/lib/gemini-generate-content";
import { geminiTextGenerationConfig } from "../../supabase/functions/_shared/gemini_thinking";
import {
  geminiAuthHeaders,
  geminiEndpoint,
  resolveModelSurface,
  type ModelSurface
} from "../../supabase/functions/_shared/hipaa_model_surface";

/** JSON-schema-shaped tool declaration (same shape the Rowboat seed uses). */
export type GeminiFunctionDeclaration = {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
};

export type GeminiFunctionCall = {
  name: string;
  /** Parsed args object; `{}` when the model sent none. */
  args: Record<string, unknown>;
};

/**
 * One content entry in the `contents` array. Parts are kept as raw JSON
 * (text / functionCall / functionResponse) so a model turn can be echoed
 * back verbatim on the next step, Gemini requires the functionCall part
 * to precede its functionResponse in history.
 */
export type GeminiChatContent = {
  role: "user" | "model";
  parts: Array<Record<string, unknown>>;
};

export type GeminiChatStepParams = {
  apiKey: string;
  /**
   * Where to send this call. Omitted by every existing caller, which resolves
   * to the AI Studio surface from `apiKey` exactly as before. A HIPAA tenant's
   * caller passes the BAA-covered Google Cloud surface instead; see
   * supabase/functions/_shared/hipaa_model_surface.ts.
   */
  surface?: ModelSurface;
  /** Short model id, e.g. `gemini-2.5-flash-lite` (no `models/` prefix). */
  model: string;
  systemInstruction: string;
  contents: GeminiChatContent[];
  tools: GeminiFunctionDeclaration[];
  /**
   * Sampling temperature. Sent only for Gemini 2.5 and older. Gemini 3 and
   * newer omit it (Google's default). `null` also omits it on 2.5.
   */
  temperature?: number | null;
  maxOutputTokens?: number;
  /**
   * Desired reasoning. Gemini 3 receives `thinkingConfig.thinkingLevel`.
   * Gemini 2.5 and older receive the mapped `thinkingConfig.thinkingBudget`
   * (they reject `thinkingLevel`). Gemini 3 models default to dynamic
   * thinking which BILLS as output and counts against `maxOutputTokens`;
   * under a small cap the hidden reasoning can consume the whole budget
   * and yield an empty step. A thinking-level 400 retries once at
   * {@link thinkingLevelFallback}.
   */
  thinkingLevel?: "minimal" | "low" | "medium" | "high";
  signal?: AbortSignal;
};

export type GeminiChatStepResult = {
  /** Concatenated text parts, null when the step produced none. */
  text: string | null;
  /** Tool invocations requested by this step (empty = final answer). */
  functionCalls: GeminiFunctionCall[];
  /**
   * The model's content verbatim, for appending to `contents` before the
   * functionResponse turn. Null only when the response had no candidate
   * content at all (callers treat that as empty).
   */
  modelContent: GeminiChatContent | null;
  /** Billed token counts; null when usageMetadata was absent. */
  usage: GeminiUsage | null;
  /** Candidate finishReason, null when the response did not include one. */
  finishReason?: string | null;
};

function extractFinishReason(json: unknown): string | null {
  const root = json as Record<string, unknown> | null;
  const candidates = root?.candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const first = candidates[0] as Record<string, unknown> | undefined;
  const reason = first?.finishReason;
  return typeof reason === "string" && reason.length > 0 ? reason : null;
}

function extractCandidateContent(json: unknown): GeminiChatContent | null {
  const root = json as Record<string, unknown> | null;
  const candidates = root?.candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const first = candidates[0] as Record<string, unknown> | undefined;
  const content = first?.content as Record<string, unknown> | undefined;
  const parts = content?.parts;
  if (!Array.isArray(parts) || parts.length === 0) return null;
  return {
    role: "model",
    parts: parts.filter((p): p is Record<string, unknown> => !!p && typeof p === "object")
  };
}

/**
 * One generateContent step with tools attached. A 400 rejecting the requested
 * thinkingLevel retries once at the shared fallback (same model, same signal),
 * mirroring geminiGenerateTextDetailed: thinking-level support varies by
 * model and the model id is operator-configurable on every chat surface.
 * @throws Error `gemini_http_<status>:...` on non-OK HTTP
 * @throws Error `gemini_http_parse` on an unparseable body
 */
export async function geminiChatStep(params: GeminiChatStepParams): Promise<GeminiChatStepResult> {
  // Endpoint AND auth come from the surface resolver, so a HIPAA tenant
  // can never be sent to the AI Studio host no BAA covers. Non-HIPAA
  // callers pass no surface and resolve to exactly the previous URL.
  const surface = params.surface ?? resolveModelSurface(false, params.apiKey);
  const url = geminiEndpoint(surface, params.model);

  const requestOnce = (thinkingLevel: GeminiChatStepParams["thinkingLevel"]) =>
    fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...geminiAuthHeaders(surface)
      },
      signal: params.signal,
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: params.systemInstruction }] },
        contents: params.contents,
        ...(params.tools.length > 0
          ? { tools: [{ functionDeclarations: params.tools }] }
          : {}),
        generationConfig: geminiTextGenerationConfig({
          model: params.model,
          maxOutputTokens: params.maxOutputTokens ?? 1500,
          temperature: params.temperature,
          thinkingLevel
        })
      })
    });

  let response = await requestOnce(params.thinkingLevel);
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    if (params.thinkingLevel && isThinkingLevelRejection(response.status, text)) {
      response = await requestOnce(thinkingLevelFallback(params.thinkingLevel));
    } else {
      throw new Error(`gemini_http_${response.status}:${text.slice(0, 200)}`);
    }
    if (!response.ok) {
      const retryText = await response.text().catch(() => "");
      throw new Error(`gemini_http_${response.status}:${retryText.slice(0, 200)}`);
    }
  }

  let json: unknown;
  try {
    json = await response.json();
  } catch {
    throw new Error("gemini_http_parse");
  }

  const modelContent = extractCandidateContent(json);
  const usage = extractGeminiUsage(json);

  const finishReason = extractFinishReason(json);
  if (!modelContent) {
    return { text: null, functionCalls: [], modelContent: null, usage, finishReason };
  }

  const textJoined = modelContent.parts
    .map((p) => (typeof p.text === "string" ? p.text : ""))
    .join("")
    .trim();

  const functionCalls: GeminiFunctionCall[] = [];
  for (const part of modelContent.parts) {
    const fc = part.functionCall as { name?: unknown; args?: unknown } | undefined;
    if (fc && typeof fc.name === "string" && fc.name.length > 0) {
      const args =
        fc.args && typeof fc.args === "object" && !Array.isArray(fc.args)
          ? (fc.args as Record<string, unknown>)
          : {};
      functionCalls.push({ name: fc.name, args });
    }
  }

  return {
    text: textJoined.length > 0 ? textJoined : null,
    functionCalls,
    modelContent,
    usage,
    finishReason
  };
}

/**
 * Strip JSON-Schema `$ref` pointers from a tool result before it is echoed
 * back to Gemini in a `functionResponse`.
 *
 * Root cause of the Nov 18 inline-turn 400s (Amy Laidlaw, 12:14 / 12:15 /
 * 12:34 / 12:37 PM MST): `get_flow_schema` returns `json_schema` from
 * `z.toJSONSchema(aiFlowDefinitionSchema)`, which emits `$defs: { __schema0 }`
 * plus `$ref: "#/$defs/__schema0"` nodes. Echoed verbatim into
 * `function_response.response`, Gemini 400s: "The referenced name
 * `#/$defs/__schema0` in function_response.response does not match to a
 * display_name in the function_response.parts". The `$ref` is in the tool
 * RESULT, not the declaration, so omitting `parameters` on zero-arg tools
 * cannot fix it.
 *
 * A `$ref` is a schema pointer, never business data the model needs, so the
 * key is dropped wherever it appears, at any depth. `$defs` blocks are left
 * in place: inert without a `$ref` pointing at them, and still useful
 * context for the model. The input is never mutated; a cyclic input degrades
 * to a dropped node instead of recursing forever.
 */
export function stripFunctionResponseRefs(value: unknown): unknown {
  return stripRefs(value, new Set<object>());
}

function stripRefs(value: unknown, ancestors: Set<object>): unknown {
  if (Array.isArray(value)) {
    if (ancestors.has(value)) return undefined;
    ancestors.add(value);
    try {
      return value.map((item) => stripRefs(item, ancestors));
    } finally {
      ancestors.delete(value);
    }
  }
  if (value !== null && typeof value === "object") {
    if (ancestors.has(value)) return undefined;
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    ancestors.add(value);
    try {
      const out: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        if (key === "$ref") continue;
        const stripped = stripRefs(child, ancestors);
        if (stripped !== undefined) out[key] = stripped;
      }
      return out;
    } finally {
      ancestors.delete(value);
    }
  }
  return value;
}

/** Build the `functionResponse` user turn answering one model step's calls. */
export function buildFunctionResponseContent(
  results: Array<{ name: string; response: unknown }>
): GeminiChatContent {
  return {
    role: "user",
    parts: results.map((r) => ({
      functionResponse: { name: r.name, response: { result: stripFunctionResponseRefs(r.response) } }
    }))
  };
}
