import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  buildFunctionResponseContent,
  geminiChatStep,
  type GeminiChatContent,
  type GeminiFunctionDeclaration
} from "@/lib/gemini-chat";
import { aiFlowDefinitionSchema } from "@/lib/ai-flows/schema";

const TOOLS: GeminiFunctionDeclaration[] = [
  {
    name: "webchat_capture_lead",
    description: "capture",
    parameters: { type: "object", properties: {}, required: [] }
  }
];

const BASE = {
  apiKey: "test-key",
  model: "gemini-2.5-flash-lite",
  systemInstruction: "You are a widget.",
  contents: [{ role: "user" as const, parts: [{ text: "hi" }] }],
  tools: TOOLS
};

function okResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("geminiChatStep", () => {
  it("returns joined text + usage on a plain answer", async () => {
    fetchMock.mockResolvedValueOnce(
      okResponse({
        candidates: [
          {
            finishReason: "STOP",
            content: { parts: [{ text: "Hello " }, { text: "there." }] }
          }
        ],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, thoughtsTokenCount: 2 }
      })
    );
    const res = await geminiChatStep(BASE);
    expect(res.text).toBe("Hello there.");
    expect(res.functionCalls).toEqual([]);
    expect(res.usage).toEqual({ promptTokens: 10, outputTokens: 6 });
    expect(res.finishReason).toBe("STOP");
    expect(res.modelContent).toEqual({
      role: "model",
      parts: [{ text: "Hello " }, { text: "there." }]
    });

    // Request shape: tools attached, system instruction + defaults present.
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent"
    );
    const body = JSON.parse(String(init.body));
    expect(body.systemInstruction.parts[0].text).toBe("You are a widget.");
    expect(body.tools).toEqual([{ functionDeclarations: TOOLS }]);
    expect(body.generationConfig).toEqual({ temperature: 0.2, maxOutputTokens: 1500 });
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe("test-key");
  });

  it("omits the tools field entirely when the caller passes none", async () => {
    fetchMock.mockResolvedValueOnce(
      okResponse({ candidates: [{ content: { parts: [{ text: "final" }] } }] })
    );
    const res = await geminiChatStep({ ...BASE, tools: [], temperature: 0.7, maxOutputTokens: 99 });
    expect(res.text).toBe("final");
    const body = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body));
    expect(body.tools).toBeUndefined();
    expect(body.generationConfig).toEqual({ temperature: 0.7, maxOutputTokens: 99 });
  });

  it("maps thinkingLevel to thinkingBudget on the 2.5 widget model", async () => {
    fetchMock.mockResolvedValueOnce(
      okResponse({ candidates: [{ content: { parts: [{ text: "ok" }] } }] })
    );
    await geminiChatStep({ ...BASE, temperature: 0.3, thinkingLevel: "minimal" });
    const body = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body));
    expect(body.generationConfig).toEqual({
      temperature: 0.3,
      maxOutputTokens: 1500,
      thinkingConfig: { thinkingBudget: 0 }
    });
    expect(JSON.stringify(body)).not.toContain("thinkingLevel");
    expect(body.generationConfig).not.toHaveProperty("topP");
    expect(body.generationConfig).not.toHaveProperty("topK");
  });

  it("omits temperature, topP, topK, and thinkingBudget on a Gemini 3 model", async () => {
    fetchMock.mockResolvedValueOnce(
      okResponse({ candidates: [{ content: { parts: [{ text: "ok" }] } }] })
    );
    await geminiChatStep({
      ...BASE,
      model: "gemini-3.8-flash",
      temperature: 0,
      thinkingLevel: "low"
    });
    const body = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body));
    expect(body.generationConfig).toEqual({
      maxOutputTokens: 1500,
      thinkingConfig: { thinkingLevel: "low" }
    });
    expect(body.generationConfig).not.toHaveProperty("temperature");
    expect(body.generationConfig).not.toHaveProperty("topP");
    expect(body.generationConfig).not.toHaveProperty("topK");
    expect(body.generationConfig.thinkingConfig).not.toHaveProperty("thinkingBudget");
  });

  it("extracts functionCall parts and coerces malformed args to {}", async () => {
    fetchMock.mockResolvedValueOnce(
      okResponse({
        candidates: [
          {
            content: {
              parts: [
                { functionCall: { name: "webchat_capture_lead", args: { name: "Ann" } } },
                { functionCall: { name: "webchat_calendar_find_slots", args: ["not-an-object"] } },
                { functionCall: { name: "" } },
                { functionCall: { args: {} } },
                null
              ]
            }
          }
        ]
      })
    );
    const res = await geminiChatStep(BASE);
    expect(res.text).toBeNull();
    expect(res.functionCalls).toEqual([
      { name: "webchat_capture_lead", args: { name: "Ann" } },
      { name: "webchat_calendar_find_slots", args: {} }
    ]);
    // Null parts are filtered from the echoed model content.
    expect(res.modelContent?.parts).toHaveLength(4);
  });

  it("returns empty result when the response has no candidates / no parts", async () => {
    fetchMock.mockResolvedValueOnce(okResponse({ candidates: [] }));
    const empty = await geminiChatStep(BASE);
    expect(empty).toEqual({
      text: null,
      functionCalls: [],
      modelContent: null,
      usage: null,
      finishReason: null
    });

    fetchMock.mockResolvedValueOnce(okResponse({ candidates: [{ content: { parts: [] } }] }));
    const noParts = await geminiChatStep(BASE);
    expect(noParts.modelContent).toBeNull();

    fetchMock.mockResolvedValueOnce(okResponse({}));
    const bare = await geminiChatStep(BASE);
    expect(bare.modelContent).toBeNull();

    fetchMock.mockResolvedValueOnce(
      okResponse({ candidates: [{ finishReason: "", content: { parts: [{ text: "x" }] } }] })
    );
    expect((await geminiChatStep(BASE)).finishReason).toBeNull();

    fetchMock.mockResolvedValueOnce(
      okResponse({ candidates: [{ finishReason: 1, content: { parts: [{ text: "x" }] } }] })
    );
    expect((await geminiChatStep(BASE)).finishReason).toBeNull();
  });

  it("treats whitespace-only text parts as no text", async () => {
    fetchMock.mockResolvedValueOnce(
      okResponse({ candidates: [{ content: { parts: [{ text: "   " }] } }] })
    );
    const res = await geminiChatStep(BASE);
    expect(res.text).toBeNull();
  });

  it("throws gemini_http_<status> with a bounded body excerpt on non-OK", async () => {
    fetchMock.mockResolvedValueOnce(new Response("boom".repeat(100), { status: 500 }));
    await expect(geminiChatStep(BASE)).rejects.toThrow(/^gemini_http_500:/);
  });

  it("swallows a body read failure on the non-OK path", async () => {
    const res = new Response(null, { status: 429 });
    vi.spyOn(res, "text").mockRejectedValueOnce(new Error("read fail"));
    fetchMock.mockResolvedValueOnce(res);
    await expect(geminiChatStep(BASE)).rejects.toThrow("gemini_http_429:");
  });

  it("throws gemini_http_parse on an unparseable success body", async () => {
    fetchMock.mockResolvedValueOnce(new Response("not-json", { status: 200 }));
    await expect(geminiChatStep(BASE)).rejects.toThrow("gemini_http_parse");
  });
});

describe("buildFunctionResponseContent", () => {
  function echoedResult(content: GeminiChatContent): unknown {
    return (
      content.parts[0] as {
        functionResponse: { response: { result: unknown } };
      }
    ).functionResponse.response.result;
  }

  it("wraps each result in a functionResponse part on one user turn", () => {
    const content = buildFunctionResponseContent([
      { name: "a", response: { ok: true } },
      { name: "b", response: { ok: false, detail: "x" } }
    ]);
    expect(content).toEqual({
      role: "user",
      parts: [
        { functionResponse: { name: "a", response: { result: { ok: true } } } },
        { functionResponse: { name: "b", response: { result: { ok: false, detail: "x" } } } }
      ]
    });
  });

  it("strips $ref pointers from a get_flow_schema-style result (Gemini __schema0 400)", () => {
    // Regression: the Nov 18 inline-turn 400s (Amy Laidlaw, 12:14 / 12:15 /
    // 12:34 / 12:37 PM MST). get_flow_schema returns json_schema from
    // z.toJSONSchema(aiFlowDefinitionSchema), which carries
    // $defs { __schema0 } and $ref "#/$defs/__schema0" nodes; echoed verbatim
    // into function_response.response, Gemini 400s the follow-up turn.
    const jsonSchema = z.toJSONSchema(aiFlowDefinitionSchema, {
      io: "input",
      unrepresentable: "any"
    });
    // Prove the fixture carries the failing shape before asserting the fix.
    expect(JSON.stringify(jsonSchema)).toContain("#/$defs/__schema0");

    const result = {
      step_types: ["send_sms", "wait"],
      json_schema: jsonSchema
    };
    const content = buildFunctionResponseContent([{ name: "get_flow_schema", response: result }]);
    const serialized = JSON.stringify(content);
    expect(serialized).not.toContain('"$ref"');
    // The rest of the result survives: the $defs block stays (inert without
    // a $ref pointing at it) and the vocabulary is intact.
    const echoed = echoedResult(content) as {
      step_types: string[];
      json_schema: Record<string, unknown>;
    };
    expect(echoed.step_types).toEqual(["send_sms", "wait"]);
    expect(echoed.json_schema.$defs).toBeDefined();
    // And the input was not mutated: the original still carries the $refs.
    expect(JSON.stringify(jsonSchema)).toContain("#/$defs/__schema0");
  });

  it("strips $ref keys at any depth and leaves everything else untouched", () => {
    const input = {
      a: { $ref: "#/$defs/__schema0", type: "object" },
      b: [{ $ref: "#/elsewhere", keep: 1 }, "plain", { nested: { $ref: "https://example.com/x" } }],
      c: "$ref is only special as a key",
      d: 0,
      e: null
    };
    const content = buildFunctionResponseContent([{ name: "t", response: input }]);
    expect(echoedResult(content)).toEqual({
      a: { type: "object" },
      b: [{ keep: 1 }, "plain", { nested: {} }],
      c: "$ref is only special as a key",
      d: 0,
      e: null
    });
    // Input untouched.
    expect((input.a as Record<string, unknown>).$ref).toBe("#/$defs/__schema0");
  });

  it("passes primitive results through and degrades a cycle to a dropped node", () => {
    expect(
      echoedResult(buildFunctionResponseContent([{ name: "t", response: "x" }]))
    ).toBe("x");
    expect(
      echoedResult(buildFunctionResponseContent([{ name: "t", response: null }]))
    ).toBeNull();
    const cyclic: Record<string, unknown> = { ok: true };
    cyclic.self = cyclic;
    expect(
      echoedResult(buildFunctionResponseContent([{ name: "t", response: cyclic }]))
    ).toEqual({ ok: true });
  });

  it("covers the defensive guards: cyclic arrays, class instances, null-prototype objects", () => {
    const cyclicArr: unknown[] = [];
    cyclicArr.push(cyclicArr);
    expect(
      echoedResult(buildFunctionResponseContent([{ name: "t", response: cyclicArr }]))
    ).toEqual([undefined]);

    const when = new Date("2026-11-18T12:14:00.000Z");
    expect(
      echoedResult(buildFunctionResponseContent([{ name: "t", response: { at: when } }]))
    ).toEqual({ at: when });

    const bare = Object.assign(Object.create(null) as Record<string, unknown>, {
      $ref: "#/x",
      keep: 1
    });
    expect(
      echoedResult(buildFunctionResponseContent([{ name: "t", response: bare }]))
    ).toEqual({ keep: 1 });
  });
});

describe("geminiChatStep thinking-level rejection retry", () => {
  // The live Google body observed 2026-08-14 on gemini-3.7-flash.
  const REJECTION = JSON.stringify({
    error: {
      code: 400,
      message:
        "Thinking level MINIMAL is not supported for this model. Please retry with other thinking level.",
      status: "INVALID_ARGUMENT"
    }
  });

  it("retries once at low when the model rejects thinkingLevel minimal", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(REJECTION, { status: 400, headers: { "content-type": "application/json" } })
    );
    fetchMock.mockResolvedValueOnce(
      okResponse({ candidates: [{ content: { parts: [{ text: "recovered" }] } }] })
    );
    const res = await geminiChatStep({
      ...BASE,
      model: "gemini-3.7-flash",
      thinkingLevel: "minimal"
    });
    expect(res.text).toBe("recovered");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const first = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body));
    const second = JSON.parse(String((fetchMock.mock.calls[1] as [string, RequestInit])[1].body));
    expect(first.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "minimal" });
    expect(second.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "low" });
    expect(first.generationConfig).not.toHaveProperty("temperature");
    expect(second.generationConfig).not.toHaveProperty("temperature");
    expect(first.generationConfig.thinkingConfig).not.toHaveProperty("thinkingBudget");
  });

  it("does not retry a 400 unrelated to thinking config", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: "API key not valid" } }), { status: 400 })
    );
    await expect(
      geminiChatStep({ ...BASE, model: "gemini-3.7-flash", thinkingLevel: "minimal" })
    ).rejects.toThrow(/^gemini_http_400:.*API key not valid/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry error statuses when no thinkingLevel was requested", async () => {
    fetchMock.mockResolvedValueOnce(new Response(REJECTION, { status: 400 }));
    await expect(geminiChatStep(BASE)).rejects.toThrow(/^gemini_http_400:/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("surfaces the retry's own failure without looping", async () => {
    fetchMock.mockResolvedValueOnce(new Response(REJECTION, { status: 400 }));
    fetchMock.mockResolvedValueOnce(new Response("overloaded", { status: 503 }));
    await expect(
      geminiChatStep({ ...BASE, model: "gemini-3.7-flash", thinkingLevel: "minimal" })
    ).rejects.toThrow(/^gemini_http_503:overloaded$/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("uses an empty suffix when the retry response body is unreadable", async () => {
    fetchMock.mockResolvedValueOnce(new Response(REJECTION, { status: 400 }));
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 502,
      text: () => Promise.reject(new Error("broken stream"))
    } as unknown as Response);
    await expect(
      geminiChatStep({ ...BASE, model: "gemini-3.7-flash", thinkingLevel: "minimal" })
    ).rejects.toThrow(/^gemini_http_502:$/);
  });
});
