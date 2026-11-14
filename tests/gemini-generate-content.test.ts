import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GeminiEmptyError,
  geminiGenerateText,
  geminiGenerateTextDetailed
} from "@/lib/gemini-generate-content";

type FetchArgs = Parameters<typeof fetch>;

function okResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}

describe("geminiGenerateTextDetailed usage extraction", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const candidates = [{ content: { parts: [{ text: "hi" }] } }];

  async function runWith(usageMetadata: unknown) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (): Promise<Response> => okResponse({ candidates, usageMetadata }))
    );
    return geminiGenerateTextDetailed({
      apiKey: "k",
      model: "m",
      systemInstruction: "s",
      userText: "u"
    });
  }

  it("sums candidate and thinking tokens into outputTokens", async () => {
    const res = await runWith({
      promptTokenCount: 1200,
      candidatesTokenCount: 80,
      thoughtsTokenCount: 500
    });
    expect(res.text).toBe("hi");
    expect(res.usage).toEqual({ promptTokens: 1200, outputTokens: 580 });
  });

  it("defaults missing token fields to 0", async () => {
    const res = await runWith({ promptTokenCount: 10 });
    expect(res.usage).toEqual({ promptTokens: 10, outputTokens: 0 });
  });

  it("defaults a missing promptTokenCount to 0", async () => {
    const res = await runWith({ candidatesTokenCount: 5 });
    expect(res.usage).toEqual({ promptTokens: 0, outputTokens: 5 });
  });

  it("returns null usage when usageMetadata is absent", async () => {
    const res = await runWith(undefined);
    expect(res.usage).toBeNull();
  });

  it("returns null usage when usageMetadata is not an object", async () => {
    const res = await runWith("bogus");
    expect(res.usage).toBeNull();
  });

  it("returns null usage when promptTokenCount is non-numeric", async () => {
    const res = await runWith({ promptTokenCount: "x", candidatesTokenCount: 1 });
    expect(res.usage).toBeNull();
  });

  it("returns null usage when candidatesTokenCount is non-numeric", async () => {
    const res = await runWith({ promptTokenCount: 1, candidatesTokenCount: "x" });
    expect(res.usage).toBeNull();
  });

  it("returns null usage when thoughtsTokenCount is non-numeric", async () => {
    const res = await runWith({ promptTokenCount: 1, thoughtsTokenCount: "x" });
    expect(res.usage).toBeNull();
  });

  it("returns null usage when all counts are zero", async () => {
    const res = await runWith({ promptTokenCount: 0, candidatesTokenCount: 0 });
    expect(res.usage).toBeNull();
  });

  it("clamps negative counts to 0", async () => {
    const res = await runWith({
      promptTokenCount: -5,
      candidatesTokenCount: 7,
      thoughtsTokenCount: -3
    });
    expect(res.usage).toEqual({ promptTokens: 0, outputTokens: 7 });
  });

  it("returns the candidate finishReason so a cut-off answer is visible", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async (): Promise<Response> =>
          okResponse({
            candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: "Hi Tom, I am" }] } }]
          })
      )
    );
    const res = await geminiGenerateTextDetailed({
      apiKey: "k",
      model: "m",
      systemInstruction: "s",
      userText: "u"
    });
    expect(res.finishReason).toBe("MAX_TOKENS");
    expect(res.text).toBe("Hi Tom, I am");
  });

  it("returns a null finishReason when the candidate omits one", async () => {
    const res = await runWith({ promptTokenCount: 1, candidatesTokenCount: 1 });
    expect(res.finishReason).toBeNull();
  });

  it("returns a null finishReason for an empty string, a non-string, or no candidate", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (): Promise<Response> =>
        okResponse({
          candidates: [{ finishReason: "", content: { parts: [{ text: "ok" }] } }]
        })
      )
    );
    expect(
      (await geminiGenerateTextDetailed({ apiKey: "k", model: "m", systemInstruction: "s", userText: "u" }))
        .finishReason
    ).toBeNull();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (): Promise<Response> =>
        okResponse({
          candidates: [{ finishReason: 1, content: { parts: [{ text: "ok" }] } }]
        })
      )
    );
    expect(
      (await geminiGenerateTextDetailed({ apiKey: "k", model: "m", systemInstruction: "s", userText: "u" }))
        .finishReason
    ).toBeNull();

    for (const body of [{}, { candidates: [] }, { candidates: [null] }, { candidates: ["nope"] }]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (): Promise<Response> => okResponse(body))
      );
      await expect(
        geminiGenerateTextDetailed({ apiKey: "k", model: "m", systemInstruction: "s", userText: "u" })
      ).rejects.toThrow("gemini_empty");
    }
  });

  it("throws GeminiEmptyError carrying billed usage when text is empty (thinking-only output)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async (): Promise<Response> =>
          okResponse({
            candidates: [{ content: { parts: [] } }],
            usageMetadata: { promptTokenCount: 800, thoughtsTokenCount: 200 }
          })
      )
    );
    const pending = geminiGenerateTextDetailed({
      apiKey: "k",
      model: "m",
      systemInstruction: "s",
      userText: "u"
    });
    await expect(pending).rejects.toThrow("gemini_empty");
    const err = await pending.catch((e) => e);
    expect(err).toBeInstanceOf(GeminiEmptyError);
    expect((err as GeminiEmptyError).usage).toEqual({ promptTokens: 800, outputTokens: 200 });
  });
});

describe("geminiGenerateText", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("POSTs generateContent with x-goog-api-key and returns candidate text", async () => {
    const fetchMock = vi.fn(
      async (): Promise<Response> =>
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "  hello worlds  " }, { text: "!" }] } }]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
    );
    vi.stubGlobal("fetch", fetchMock);

    const out = await geminiGenerateText({
      apiKey: "test-key",
      model: " gemini-flash-preview ",
      systemInstruction: "sys",
      userText: "user",
      temperature: 0.3,
      maxOutputTokens: 99
    });
    expect(out).toBe("hello worlds  !");

    expect(fetchMock).toHaveBeenCalledOnce();
    const tuple = fetchMock.mock.calls.at(0) as FetchArgs | undefined;
    expect(tuple).toBeDefined();
    const [url, init] = tuple!;
    expect(url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-preview:generateContent"
    );
    const headers = new Headers(init?.headers ?? undefined);
    expect(headers.get("x-goog-api-key")).toBe("test-key");
    const parsed = JSON.parse(String(init?.body ?? "{}"));
    expect(parsed.systemInstruction.parts[0].text).toBe("sys");
    expect(parsed.contents[0].parts[0].text).toBe("user");
    expect(parsed.generationConfig).toMatchObject({ temperature: 0.3, maxOutputTokens: 99 });
  });

  it("appends inlineParts as inlineData parts on the user turn (PDF ingestion)", async () => {
    const fetchStub = vi.fn(
      async (): Promise<Response> =>
        new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
    );
    vi.stubGlobal("fetch", fetchStub);

    await geminiGenerateText({
      apiKey: "k",
      model: "m",
      systemInstruction: "sys",
      userText: "user",
      inlineParts: [{ mimeType: "application/pdf", dataBase64: "UERG" }]
    });
    const [, init] = fetchStub.mock.calls[0] as unknown as [string, RequestInit];
    const parsed = JSON.parse(String(init?.body ?? "{}"));
    expect(parsed.contents[0].parts).toEqual([
      { text: "user" },
      { inlineData: { mimeType: "application/pdf", data: "UERG" } }
    ]);
  });

  it("uses default generationConfig temperature and maxOutputTokens", async () => {
    const fetchStub = vi.fn(
      async (): Promise<Response> =>
        new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
    );
    vi.stubGlobal("fetch", fetchStub);

    await geminiGenerateText({
      apiKey: "k",
      model: "m",
      systemInstruction: "s",
      userText: "u"
    });

    const tup = fetchStub.mock.calls.at(0) as FetchArgs | undefined;
    expect(tup).toBeDefined();
    const [, init] = tup!;
    const parsed = JSON.parse(String(init?.body ?? "{}"));
    expect(parsed.generationConfig).toEqual({ temperature: 0.2, maxOutputTokens: 1500 });
  });

  it("forwards responseMimeType into generationConfig when provided (JSON mode)", async () => {
    const fetchStub = vi.fn(
      async (): Promise<Response> =>
        new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: "{}" }] } }] }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
    );
    vi.stubGlobal("fetch", fetchStub);

    await geminiGenerateText({
      apiKey: "k",
      model: "m",
      systemInstruction: "s",
      userText: "u",
      responseMimeType: "application/json"
    });

    const tup = fetchStub.mock.calls.at(0) as FetchArgs | undefined;
    expect(tup).toBeDefined();
    const [, init] = tup!;
    const parsed = JSON.parse(String(init?.body ?? "{}"));
    expect(parsed.generationConfig).toEqual({
      temperature: 0.2,
      maxOutputTokens: 1500,
      responseMimeType: "application/json"
    });
  });

  it("omits temperature, topP, topK, and thinkingBudget for a Gemini 3 model", async () => {
    const fetchStub = vi.fn(
      async (): Promise<Response> =>
        new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
    );
    vi.stubGlobal("fetch", fetchStub);

    await geminiGenerateText({
      apiKey: "k",
      model: "gemini-3.5-flash-lite",
      systemInstruction: "s",
      userText: "u",
      temperature: 0,
      responseMimeType: "application/json",
      thinkingLevel: "minimal"
    });

    const [, init] = fetchStub.mock.calls[0] as unknown as [string, RequestInit];
    const parsed = JSON.parse(String(init?.body ?? "{}"));
    expect(parsed.generationConfig).toEqual({
      maxOutputTokens: 1500,
      responseMimeType: "application/json",
      thinkingConfig: { thinkingLevel: "minimal" }
    });
    expect(parsed.generationConfig).not.toHaveProperty("temperature");
    expect(parsed.generationConfig).not.toHaveProperty("topP");
    expect(parsed.generationConfig).not.toHaveProperty("topK");
    expect(parsed.generationConfig.thinkingConfig).not.toHaveProperty("thinkingBudget");
  });

  it("maps thinkingLevel to thinkingBudget for a Gemini 2.5 model", async () => {
    const fetchStub = vi.fn(
      async (): Promise<Response> =>
        new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
    );
    vi.stubGlobal("fetch", fetchStub);

    await geminiGenerateText({
      apiKey: "k",
      model: "gemini-2.5-flash-lite",
      systemInstruction: "s",
      userText: "u",
      temperature: 0.3,
      thinkingLevel: "low"
    });

    const [, init] = fetchStub.mock.calls[0] as unknown as [string, RequestInit];
    const parsed = JSON.parse(String(init?.body ?? "{}"));
    expect(parsed.generationConfig).toEqual({
      temperature: 0.3,
      maxOutputTokens: 1500,
      thinkingConfig: { thinkingBudget: 1024 }
    });
    expect(JSON.stringify(parsed)).not.toContain("thinkingLevel");
  });

  it("forwards thinkingLevel into generationConfig.thinkingConfig when provided", async () => {
    const fetchStub = vi.fn(
      async (): Promise<Response> =>
        new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: "{}" }] } }] }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
    );
    vi.stubGlobal("fetch", fetchStub);

    await geminiGenerateText({
      apiKey: "k",
      model: "gemini-3-flash-preview",
      systemInstruction: "s",
      userText: "u",
      responseMimeType: "application/json",
      thinkingLevel: "low"
    });

    const tup = fetchStub.mock.calls.at(0) as FetchArgs | undefined;
    expect(tup).toBeDefined();
    const [, init] = tup!;
    const parsed = JSON.parse(String(init?.body ?? "{}"));
    expect(parsed.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "low" });
  });

  it("omits thinkingConfig from generationConfig when thinkingLevel not provided", async () => {
    const fetchStub = vi.fn(
      async (): Promise<Response> =>
        new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
    );
    vi.stubGlobal("fetch", fetchStub);

    await geminiGenerateText({
      apiKey: "k",
      model: "m",
      systemInstruction: "s",
      userText: "u"
    });

    const tup = fetchStub.mock.calls.at(0) as FetchArgs | undefined;
    expect(tup).toBeDefined();
    const [, init] = tup!;
    const parsed = JSON.parse(String(init?.body ?? "{}"));
    expect(parsed.generationConfig).not.toHaveProperty("thinkingConfig");
  });

  it("omits responseMimeType from generationConfig when not provided", async () => {
    const fetchStub = vi.fn(
      async (): Promise<Response> =>
        new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
    );
    vi.stubGlobal("fetch", fetchStub);

    await geminiGenerateText({
      apiKey: "k",
      model: "m",
      systemInstruction: "s",
      userText: "u"
    });

    const tup = fetchStub.mock.calls.at(0) as FetchArgs | undefined;
    expect(tup).toBeDefined();
    const [, init] = tup!;
    const parsed = JSON.parse(String(init?.body ?? "{}"));
    expect(parsed.generationConfig).not.toHaveProperty("responseMimeType");
  });

  it("throws gemini_http_<status> with a truncated body on non-OK responses", async () => {
    const longBody = "x".repeat(300);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async (): Promise<Response> =>
          new Response(longBody, { status: 403, headers: { "content-type": "application/json" } })
      )
    );

    await expect(
      geminiGenerateText({
        apiKey: "k",
        model: "m",
        systemInstruction: "s",
        userText: "u"
      })
    ).rejects.toThrow(/^gemini_http_403:x{200}$/);
  });

  it("uses an empty suffix when response.text rejects on error responses", async () => {
    vi.useFakeTimers();
    const brokenBody: Partial<Response> = {
      ok: false,
      status: 502,
      text: () => Promise.reject(new Error("broken stream"))
    };
    vi.stubGlobal("fetch", vi.fn(async () => brokenBody as Response));

    const pending = geminiGenerateText({
      apiKey: "k",
      model: "m",
      systemInstruction: "s",
      userText: "u"
    });
    const assertion = expect(pending).rejects.toThrow(/^gemini_http_502:$/);
    await vi.runAllTimersAsync();
    await assertion;
    vi.useRealTimers();
  });

  it("throws gemini_http_parse when JSON is invalid", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async (): Promise<Response> =>
          new Response("not-json", {
            status: 200,
            headers: { "content-type": "application/json" }
          })
      )
    );

    await expect(
      geminiGenerateText({
        apiKey: "k",
        model: "m",
        systemInstruction: "s",
        userText: "u"
      })
    ).rejects.toThrow("gemini_http_parse");
  });

  it("throws gemini_empty when there is no extractable candidate text", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async (): Promise<Response> =>
          new Response(
            JSON.stringify({ candidates: [] }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
      )
    );

    await expect(
      geminiGenerateText({
        apiKey: "k",
        model: "m",
        systemInstruction: "s",
        userText: "u"
      })
    ).rejects.toThrow("gemini_empty");
  });

  it("throws gemini_empty when candidates exist but candidate text trims to empty", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async (): Promise<Response> =>
          new Response(
            JSON.stringify({ candidates: [{ content: { parts: [{ text: "  \t" }] } }] }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
      )
    );

    await expect(
      geminiGenerateText({
        apiKey: "k",
        model: "m",
        systemInstruction: "s",
        userText: "u"
      })
    ).rejects.toThrow("gemini_empty");
  });

  it("throws gemini_empty when parts is empty array", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async (): Promise<Response> =>
          new Response(
            JSON.stringify({ candidates: [{ content: { parts: [] } }] }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
      )
    );

    await expect(
      geminiGenerateText({
        apiKey: "k",
        model: "m",
        systemInstruction: "s",
        userText: "u"
      })
    ).rejects.toThrow("gemini_empty");
  });

  it("throws gemini_empty when parts is missing or non-array content", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async (): Promise<Response> =>
          new Response(
            JSON.stringify({ candidates: [{ content: { parts: null } }] }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
      )
    );

    await expect(
      geminiGenerateText({
        apiKey: "k",
        model: "m",
        systemInstruction: "s",
        userText: "u"
      })
    ).rejects.toThrow("gemini_empty");
  });

  it("throws gemini_empty when parts omit text entirely", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async (): Promise<Response> =>
          new Response(
            JSON.stringify({ candidates: [{ content: { parts: [{}] } }] }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
      )
    );

    await expect(
      geminiGenerateText({
        apiKey: "k",
        model: "m",
        systemInstruction: "s",
        userText: "u"
      })
    ).rejects.toThrow("gemini_empty");
  });

  it("treats null JSON array entries as blank parts", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async (): Promise<Response> =>
          new Response(
            JSON.stringify({ candidates: [{ content: { parts: [null, { text: "x" }] } }] }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
      )
    );

    const out = await geminiGenerateText({
      apiKey: "k",
      model: "m",
      systemInstruction: "s",
      userText: "u"
    });
    expect(out).toBe("x");
  });
});

describe("thinking-level rejection retry", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // The live Google body observed 2026-08-14 on gemini-3.7-flash.
  const REJECTION = JSON.stringify({
    error: {
      code: 400,
      message:
        "Thinking level MINIMAL is not supported for this model. Please retry with other thinking level.",
      status: "INVALID_ARGUMENT"
    }
  });

  function errorResponse(status: number, body: string): Response {
    return new Response(body, { status, headers: { "content-type": "application/json" } });
  }

  function okText(text: string): Response {
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  }

  it("retries once at low when the model rejects thinkingLevel minimal", async () => {
    const fetchStub = vi
      .fn()
      .mockResolvedValueOnce(errorResponse(400, REJECTION))
      .mockResolvedValueOnce(okText("recovered"));
    vi.stubGlobal("fetch", fetchStub);

    const out = await geminiGenerateText({
      apiKey: "k",
      model: "gemini-3.7-flash",
      systemInstruction: "s",
      userText: "u",
      thinkingLevel: "minimal"
    });
    expect(out).toBe("recovered");
    expect(fetchStub).toHaveBeenCalledTimes(2);
    const first = JSON.parse(String((fetchStub.mock.calls[0] as [string, RequestInit])[1].body));
    const second = JSON.parse(String((fetchStub.mock.calls[1] as [string, RequestInit])[1].body));
    expect(first.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "minimal" });
    expect(second.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "low" });
    expect(first.generationConfig).not.toHaveProperty("temperature");
    expect(second.generationConfig).not.toHaveProperty("temperature");
    expect(first.generationConfig).not.toHaveProperty("topP");
    expect(first.generationConfig.thinkingConfig).not.toHaveProperty("thinkingBudget");
  });

  it("drops thinkingConfig on retry when a non-minimal level is rejected", async () => {
    const fetchStub = vi
      .fn()
      .mockResolvedValueOnce(
        errorResponse(
          400,
          JSON.stringify({ error: { message: "Thinking level LOW is not supported." } })
        )
      )
      .mockResolvedValueOnce(okText("plain"));
    vi.stubGlobal("fetch", fetchStub);

    const out = await geminiGenerateText({
      apiKey: "k",
      model: "gemini-x",
      systemInstruction: "s",
      userText: "u",
      thinkingLevel: "low"
    });
    expect(out).toBe("plain");
    const second = JSON.parse(String((fetchStub.mock.calls[1] as [string, RequestInit])[1].body));
    expect(second.generationConfig).not.toHaveProperty("thinkingConfig");
  });

  it("also matches the 2.5-era field rejection shape (thinking_config)", async () => {
    const fetchStub = vi
      .fn()
      .mockResolvedValueOnce(
        errorResponse(
          400,
          JSON.stringify({
            error: {
              message:
                'Invalid JSON payload received. Unknown name "thinking_config" at generation_config.'
            }
          })
        )
      )
      .mockResolvedValueOnce(okText("ok"));
    vi.stubGlobal("fetch", fetchStub);

    const out = await geminiGenerateText({
      apiKey: "k",
      model: "gemini-2.5-flash",
      systemInstruction: "s",
      userText: "u",
      thinkingLevel: "low"
    });
    expect(out).toBe("ok");
    expect(fetchStub).toHaveBeenCalledTimes(2);
  });

  it("does not retry a 400 unrelated to thinking config", async () => {
    const fetchStub = vi
      .fn()
      .mockResolvedValueOnce(
        errorResponse(400, JSON.stringify({ error: { message: "API key not valid" } }))
      );
    vi.stubGlobal("fetch", fetchStub);

    await expect(
      geminiGenerateText({
        apiKey: "k",
        model: "gemini-3.7-flash",
        systemInstruction: "s",
        userText: "u",
        thinkingLevel: "minimal"
      })
    ).rejects.toThrow(/^gemini_http_400:.*API key not valid/);
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("retries a 500 as a transient overload, not as a thinking-level fallback", async () => {
    vi.useFakeTimers();
    const fetchStub = vi.fn(async () => errorResponse(500, REJECTION));
    vi.stubGlobal("fetch", fetchStub);

    const pending = geminiGenerateText({
      apiKey: "k",
      model: "gemini-3.7-flash",
      systemInstruction: "s",
      userText: "u",
      thinkingLevel: "minimal"
    });
    const assertion = expect(pending).rejects.toThrow(/^gemini_http_500:/);
    await vi.runAllTimersAsync();
    await assertion;
    expect(fetchStub).toHaveBeenCalledTimes(3);
    const body = JSON.parse(
      String((fetchStub.mock.calls[2] as unknown as [string, RequestInit])[1].body)
    );
    expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "minimal" });
    vi.useRealTimers();
  });

  it("surfaces the fallback attempt's own failure after its transient retries, without a second thinking fallback", async () => {
    vi.useFakeTimers();
    const fetchStub = vi
      .fn()
      .mockResolvedValueOnce(errorResponse(400, REJECTION))
      .mockImplementation(async () => errorResponse(503, "overloaded"));
    vi.stubGlobal("fetch", fetchStub);

    const pending = geminiGenerateText({
      apiKey: "k",
      model: "gemini-3.7-flash",
      systemInstruction: "s",
      userText: "u",
      thinkingLevel: "minimal"
    });
    const assertion = expect(pending).rejects.toThrow(/^gemini_http_503:overloaded$/);
    await vi.runAllTimersAsync();
    await assertion;
    expect(fetchStub).toHaveBeenCalledTimes(4);
    vi.useRealTimers();
  });

  it("retries a Gemini 503 and returns the text when a later attempt succeeds", async () => {
    vi.useFakeTimers();
    const fetchStub = vi
      .fn()
      .mockResolvedValueOnce(errorResponse(503, "overloaded"))
      .mockResolvedValueOnce(okText("recovered"));
    vi.stubGlobal("fetch", fetchStub);

    const pending = geminiGenerateText({
      apiKey: "k",
      model: "gemini-3.8-flash",
      systemInstruction: "s",
      userText: "u"
    });
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toBe("recovered");
    expect(fetchStub).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it("retries a 429 the same way, then throws gemini_http_429 after three attempts", async () => {
    vi.useFakeTimers();
    const fetchStub = vi.fn(async () => errorResponse(429, "slow down"));
    vi.stubGlobal("fetch", fetchStub);

    const pending = geminiGenerateText({
      apiKey: "k",
      model: "m",
      systemInstruction: "s",
      userText: "u"
    });
    const assertion = expect(pending).rejects.toThrow(/^gemini_http_429:slow down$/);
    await vi.runAllTimersAsync();
    await assertion;
    expect(fetchStub).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });

  it("retries a thrown fetch (network blip) and succeeds on the next attempt", async () => {
    vi.useFakeTimers();
    const fetchStub = vi
      .fn()
      .mockRejectedValueOnce(new Error("socket hang up"))
      .mockResolvedValueOnce(okText("back"));
    vi.stubGlobal("fetch", fetchStub);

    const pending = geminiGenerateText({
      apiKey: "k",
      model: "m",
      systemInstruction: "s",
      userText: "u"
    });
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toBe("back");
    expect(fetchStub).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it("rethrows a fetch error that is still failing on the third attempt", async () => {
    vi.useFakeTimers();
    const fetchStub = vi.fn(async () => {
      throw new Error("socket hang up");
    });
    vi.stubGlobal("fetch", fetchStub);

    const pending = geminiGenerateText({
      apiKey: "k",
      model: "m",
      systemInstruction: "s",
      userText: "u"
    });
    const assertion = expect(pending).rejects.toThrow("socket hang up");
    await vi.runAllTimersAsync();
    await assertion;
    expect(fetchStub).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });

  it("does not retry when the caller already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchStub = vi.fn(async () => {
      throw new DOMException("The operation was aborted.", "AbortError");
    });
    vi.stubGlobal("fetch", fetchStub);
    await expect(
      geminiGenerateText({
        apiKey: "k",
        model: "m",
        systemInstruction: "s",
        userText: "u",
        signal: controller.signal
      })
    ).rejects.toThrow(/aborted/i);
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("does not retry an AbortError while the signal is still open", async () => {
    const controller = new AbortController();
    const fetchStub = vi.fn(async () => {
      throw new DOMException("The operation was aborted.", "AbortError");
    });
    vi.stubGlobal("fetch", fetchStub);
    await expect(
      geminiGenerateText({
        apiKey: "k",
        model: "m",
        systemInstruction: "s",
        userText: "u",
        signal: controller.signal
      })
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("finishes the backoff and retries when the caller signal stays open", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const fetchStub = vi
        .fn()
        .mockResolvedValueOnce(errorResponse(503, "overloaded"))
        .mockResolvedValueOnce(okText("recovered"));
      vi.stubGlobal("fetch", fetchStub);
      const pending = geminiGenerateText({
        apiKey: "k",
        model: "m",
        systemInstruction: "s",
        userText: "u",
        signal: controller.signal
      });
      await vi.runAllTimersAsync();
      await expect(pending).resolves.toBe("recovered");
      expect(fetchStub).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops the backoff sleep when the caller aborts", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const fetchStub = vi.fn(async () => errorResponse(503, "overloaded"));
      vi.stubGlobal("fetch", fetchStub);
      const pending = geminiGenerateText({
        apiKey: "k",
        model: "m",
        systemInstruction: "s",
        userText: "u",
        signal: controller.signal
      });
      await vi.advanceTimersByTimeAsync(0);
      controller.abort(new Error("deadline"));
      await expect(pending).rejects.toThrow("deadline");
      expect(fetchStub).toHaveBeenCalledTimes(1);

      const nameless = new AbortController();
      vi.stubGlobal("fetch", vi.fn(async () => errorResponse(503, "overloaded")));
      const pendingNameless = geminiGenerateText({
        apiKey: "k",
        model: "m",
        systemInstruction: "s",
        userText: "u",
        signal: nameless.signal
      });
      await vi.advanceTimersByTimeAsync(0);
      nameless.abort();
      await expect(pendingNameless).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not start a backoff when the signal aborted during the failed attempt", async () => {
    const controller = new AbortController();
    const fetchStub = vi.fn(async () => {
      controller.abort(new Error("deadline"));
      return errorResponse(503, "overloaded");
    });
    vi.stubGlobal("fetch", fetchStub);
    await expect(
      geminiGenerateText({
        apiKey: "k",
        model: "m",
        systemInstruction: "s",
        userText: "u",
        signal: controller.signal
      })
    ).rejects.toThrow("deadline");
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("uses AbortError when the signal aborts without an Error reason", async () => {
    const controller = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        controller.abort("stopped");
        return errorResponse(503, "overloaded");
      })
    );
    await expect(
      geminiGenerateText({
        apiKey: "k",
        model: "m",
        systemInstruction: "s",
        userText: "u",
        signal: controller.signal
      })
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("does not retry a permanent 4xx", async () => {
    const fetchStub = vi.fn().mockResolvedValue(errorResponse(400, "bad request"));
    vi.stubGlobal("fetch", fetchStub);

    await expect(
      geminiGenerateText({
        apiKey: "k",
        model: "m",
        systemInstruction: "s",
        userText: "u"
      })
    ).rejects.toThrow(/^gemini_http_400:bad request$/);
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("uses an empty suffix when the retry response body is unreadable", async () => {
    vi.useFakeTimers();
    const brokenRetry: Partial<Response> = {
      ok: false,
      status: 502,
      text: () => Promise.reject(new Error("broken stream"))
    };
    const fetchStub = vi
      .fn()
      .mockResolvedValueOnce(errorResponse(400, REJECTION))
      .mockResolvedValue(brokenRetry as Response);
    vi.stubGlobal("fetch", fetchStub);

    const pending = geminiGenerateText({
      apiKey: "k",
      model: "gemini-3.7-flash",
      systemInstruction: "s",
      userText: "u",
      thinkingLevel: "minimal"
    });
    const assertion = expect(pending).rejects.toThrow(/^gemini_http_502:$/);
    await vi.runAllTimersAsync();
    await assertion;
    vi.useRealTimers();
  });
});
