process.env.KNOWLEDGE_CONTRADICTION_HOLDOFF_ENABLED = "true"; // pragma: allowlist secret
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  runWebchatGeminiTurn,
  splitWebchatJobInput,
  webchatEngineModel,
  WEBCHAT_ENGINE_DEFAULT_MODEL,
  WEBCHAT_ENGINE_MAX_TOOL_ROUNDS,
  WEBCHAT_ENGINE_TURN_TIMEOUT_MS,
  type WebchatGeminiTurnDeps,
  type WebchatJobInputMessage
} from "@/lib/webchat/gemini-engine";
import { LOCAL_HANDOFF_LINE } from "@/lib/dashboard-chat/local-gate";
import { buildAgentInstructions } from "@/lib/vps/sync-vault";
import { customerLanguageLine } from "@/lib/i18n/customer-language";
import {
  AVAILABILITY_CONFIRMATION_PROMPT_LINE,
  NO_EM_DASH_PROMPT_LINE,
  US_SPELLING_PROMPT_LINE
} from "../supabase/functions/_shared/sms_prompt_lines";
import { WEBCHAT_TOOL_DECLARATIONS } from "@/lib/webchat/engine-tools";
import type { GeminiChatStepResult } from "@/lib/gemini-chat";
import type { ConfigRow } from "@/lib/db/configs";
import type { ChatSpendSnapshot } from "@/lib/db/chat-usage";
import type { KnowledgeConflictRow } from "@/lib/knowledge-contradictions/store";

const BIZ = "11111111-1111-4111-8111-111111111111";

const CONFIG: ConfigRow = {
  business_id: BIZ,
  soul_md: "# soul\nBe warm.",
  identity_md: "# identity\nNew Coworker.",
  memory_md: "# memory\nStandard is $99/mo on 24-month.",
  website_md: "# website\nAI coworker platform.",
  profile_md: "# profile\nOpen 9-5.",
  updated_at: "2026-07-14T00:00:00Z"
};

const SNAPSHOT_UNDER: ChatSpendSnapshot = {
  periodStart: "2026-07-01T00:00:00.000Z",
  spendMicros: 1_000,
  baseCapMicros: 10_000_000,
  creditMicros: 50_000_000,
  effectiveCapMicros: 60_000_000
};

const INPUT: WebchatJobInputMessage[] = [
  { role: "system", content: "WEBSITE CHAT MODE, READ FIRST ..." },
  { role: "system", content: "Current date/time: Tuesday, July 14, 2026" },
  { role: "user", content: "[Webchat] How much is the Standard plan?" }
];

// Same shape as the vault's hold-off fixture: the price is disputed
// between $100/week (identity) and $200/week (a flow).
const CONFLICT_ROW: KnowledgeConflictRow = {
  id: "conflict-1",
  business_id: BIZ,
  fact_key: "price",
  fact_label: "price",
  kind: "price" as const,
  values: [
    {
      displayValue: "$100/week",
      displayValues: ["$100/week"],
      normalized: (100 * 52) / 12,
      locations: [{ source: "identity", location: "identity.md", excerpt: "$100/week", ref: { kind: "identity" } }]
    },
    {
      displayValue: "$200/week",
      displayValues: ["$200/week"],
      normalized: (200 * 52) / 12,
      locations: [
        {
          source: "flow",
          location: "flow KYP Leads",
          excerpt: "$200/week",
          ref: { kind: "flow", flowId: "flow-1", flowName: "KYP Leads", stepId: "s1", field: "body" }
        }
      ]
    }
  ],
  status: "open" as const,
  detected_at: "2026-11-20T15:00:00Z",
  resolved_at: null,
  resolved_by: null,
  resolution: null,
  alerted_at: null,
  created_at: "2026-11-20T15:00:00Z",
  updated_at: "2026-11-20T15:00:00Z"
};

function textStep(text: string, usage = { promptTokens: 100, outputTokens: 20 }): GeminiChatStepResult {
  return { text, functionCalls: [], modelContent: { role: "model", parts: [{ text }] }, usage };
}

function toolStep(name: string, args: Record<string, unknown>): GeminiChatStepResult {
  return {
    text: null,
    functionCalls: [{ name, args }],
    modelContent: { role: "model", parts: [{ functionCall: { name, args } }] },
    usage: { promptTokens: 50, outputTokens: 10 }
  };
}

function makeDeps(overrides: Partial<WebchatGeminiTurnDeps> = {}): Required<
  Pick<
    WebchatGeminiTurnDeps,
    | "fetchConfig"
    | "fetchDocuments"
    | "fetchConflicts"
    | "getSpendSnapshot"
    | "chatStep"
    | "executeTool"
    | "meter"
    | "env"
    | "now"
    | "getCustomerLanguages"
    | "getOverCapBehavior"
    | "fireCapAlert"
    | "hasSentLocalHandoff"
  >
> {
  return {
    fetchConfig: vi.fn(async () => CONFIG),
    fetchDocuments: vi.fn(async () => []),
    fetchConflicts: vi.fn(async () => []),
    getSpendSnapshot: vi.fn(async () => SNAPSHOT_UNDER),
    chatStep: vi.fn(async () => textStep("The Standard plan is $99/mo on a 24-month contract.")),
    executeTool: vi.fn(async () => ({ ok: true, data: { answer: "$99/mo" } })),
    meter: vi.fn(async () => undefined),
    env: { GOOGLE_API_KEY: "k" },
    now: () => new Date("2026-07-14T16:00:00Z"),
    getCustomerLanguages: vi.fn(async () => ({
      defaultLanguage: "en" as const,
      supported: ["en" as const, "es" as const]
    })),
    getOverCapBehavior: vi.fn(async () => "local" as const),
    fireCapAlert: vi.fn(async () => undefined),
    hasSentLocalHandoff: vi.fn(async () => false),
    ...overrides
  };
}

const ARGS = { businessId: BIZ, inputMessages: INPUT, tier: "enterprise" as const };

afterEach(() => {
  vi.useRealTimers();
});

describe("splitWebchatJobInput", () => {
  it("separates system blocks from the user turn, last user wins", () => {
    const { systemBlocks, userTurn } = splitWebchatJobInput([
      { role: "system", content: "A" },
      { role: "system", content: "   " },
      { role: "assistant", content: "ignored" },
      null as unknown as WebchatJobInputMessage,
      { role: "user", content: 42 as unknown as string },
      { role: "user", content: "first" },
      { role: "user", content: "[Webchat] second" }
    ]);
    expect(systemBlocks).toEqual(["A"]);
    expect(userTurn).toBe("[Webchat] second");
  });

  it("returns null userTurn when no user row exists", () => {
    expect(splitWebchatJobInput([{ role: "system", content: "A" }]).userTurn).toBeNull();
  });
});

describe("webchatEngineModel", () => {
  it("defaults to the box path's SMS chat model", () => {
    expect(webchatEngineModel({})).toBe(WEBCHAT_ENGINE_DEFAULT_MODEL);
    expect(webchatEngineModel({ WEBCHAT_GEMINI_ENGINE_MODEL: "   " })).toBe(
      WEBCHAT_ENGINE_DEFAULT_MODEL
    );
  });

  it("honors the env override", () => {
    expect(webchatEngineModel({ WEBCHAT_GEMINI_ENGINE_MODEL: "gemini-3-flash" })).toBe(
      "gemini-3-flash"
    );
  });
});

describe("runWebchatGeminiTurn", () => {
  it("throws webchat_engine_no_key without a Google key (GEMINI_API_KEY accepted)", async () => {
    const deps = makeDeps({ env: {} });
    await expect(runWebchatGeminiTurn(ARGS, deps)).rejects.toThrow("webchat_engine_no_key");

    const alt = makeDeps({ env: { GEMINI_API_KEY: "alt" } });
    const res = await runWebchatGeminiTurn(ARGS, alt);
    expect(res.reply).toContain("$99");
    expect(vi.mocked(alt.chatStep).mock.calls[0][0].apiKey).toBe("alt");
  });

  it("throws webchat_engine_no_input when the job has no (non-blank) user turn", async () => {
    const deps = makeDeps();
    await expect(
      runWebchatGeminiTurn(
        { ...ARGS, inputMessages: [{ role: "system", content: "A" }] },
        deps
      )
    ).rejects.toThrow("webchat_engine_no_input");
    await expect(
      runWebchatGeminiTurn(
        { ...ARGS, inputMessages: [{ role: "user", content: "   " }] },
        deps
      )
    ).rejects.toThrow("webchat_engine_no_input");
    expect(deps.chatStep).not.toHaveBeenCalled();
  });

  it("sends the handoff line on the first over-cap local turn, without calling Google or metering, and fires the cap alert", async () => {
    const deps = makeDeps({
      getSpendSnapshot: vi.fn(async () => ({
        ...SNAPSHOT_UNDER,
        spendMicros: SNAPSHOT_UNDER.effectiveCapMicros
      }))
    });
    const res = await runWebchatGeminiTurn({ ...ARGS, sessionId: "sess-1" }, deps);
    expect(res).toEqual({
      reply: LOCAL_HANDOFF_LINE,
      refusedOverCap: true,
      suppressedOverCap: false,
      toolRounds: 0,
      model: WEBCHAT_ENGINE_DEFAULT_MODEL,
      usage: null,
      costMicros: 0
    });
    expect(deps.chatStep).not.toHaveBeenCalled();
    expect(deps.meter).not.toHaveBeenCalled();
    expect(deps.getSpendSnapshot).toHaveBeenCalledWith(BIZ, "enterprise");
    expect(deps.hasSentLocalHandoff).toHaveBeenCalledWith({
      businessId: BIZ,
      sessionId: "sess-1",
      periodStart: SNAPSHOT_UNDER.periodStart
    });
    expect(deps.fireCapAlert).toHaveBeenCalledWith({
      businessId: BIZ,
      periodStart: SNAPSHOT_UNDER.periodStart,
      overCapBehavior: "local",
      spendMicros: SNAPSHOT_UNDER.effectiveCapMicros
    });
  });

  it("sends the handoff line on an over-cap local turn with no session: fail open, no dedupe possible", async () => {
    const deps = makeDeps({
      getSpendSnapshot: vi.fn(async () => ({
        ...SNAPSHOT_UNDER,
        spendMicros: SNAPSHOT_UNDER.effectiveCapMicros
      }))
    });
    const res = await runWebchatGeminiTurn(ARGS, deps);
    expect(res.reply).toBe(LOCAL_HANDOFF_LINE);
    expect(res.refusedOverCap).toBe(true);
    expect(res.suppressedOverCap).toBe(false);
    expect(deps.hasSentLocalHandoff).toHaveBeenCalledWith({
      businessId: BIZ,
      sessionId: "",
      periodStart: SNAPSHOT_UNDER.periodStart
    });
    expect(deps.fireCapAlert).toHaveBeenCalledWith(
      expect.objectContaining({ overCapBehavior: "local" })
    );
  });

  it("sends nothing on the second over-cap local turn in the same session and period, alert still fires", async () => {
    const deps = makeDeps({
      getSpendSnapshot: vi.fn(async () => ({
        ...SNAPSHOT_UNDER,
        spendMicros: SNAPSHOT_UNDER.effectiveCapMicros
      })),
      hasSentLocalHandoff: vi.fn(async () => true)
    });
    const res = await runWebchatGeminiTurn({ ...ARGS, sessionId: "sess-1" }, deps);
    expect(res).toEqual({
      reply: "",
      refusedOverCap: true,
      suppressedOverCap: true,
      toolRounds: 0,
      model: WEBCHAT_ENGINE_DEFAULT_MODEL,
      usage: null,
      costMicros: 0
    });
    expect(deps.chatStep).not.toHaveBeenCalled();
    expect(deps.meter).not.toHaveBeenCalled();
    expect(deps.fireCapAlert).toHaveBeenCalledWith({
      businessId: BIZ,
      periodStart: SNAPSHOT_UNDER.periodStart,
      overCapBehavior: "local",
      spendMicros: SNAPSHOT_UNDER.effectiveCapMicros
    });
  });

  it("suppresses over-cap turns in pause mode: no reply at all, alert still fires", async () => {
    const deps = makeDeps({
      getSpendSnapshot: vi.fn(async () => ({
        ...SNAPSHOT_UNDER,
        spendMicros: SNAPSHOT_UNDER.effectiveCapMicros
      })),
      getOverCapBehavior: vi.fn(async () => "pause" as const)
    });
    const res = await runWebchatGeminiTurn({ ...ARGS, sessionId: "sess-1" }, deps);
    expect(res).toEqual({
      reply: "",
      refusedOverCap: true,
      suppressedOverCap: true,
      toolRounds: 0,
      model: WEBCHAT_ENGINE_DEFAULT_MODEL,
      usage: null,
      costMicros: 0
    });
    expect(deps.chatStep).not.toHaveBeenCalled();
    expect(deps.meter).not.toHaveBeenCalled();
    expect(deps.hasSentLocalHandoff).not.toHaveBeenCalled();
    expect(deps.fireCapAlert).toHaveBeenCalledWith({
      businessId: BIZ,
      periodStart: SNAPSHOT_UNDER.periodStart,
      overCapBehavior: "pause",
      spendMicros: SNAPSHOT_UNDER.effectiveCapMicros
    });
  });

  it("a failed over-cap behavior read falls back to local, Brian's default", async () => {
    const deps = makeDeps({
      getSpendSnapshot: vi.fn(async () => ({
        ...SNAPSHOT_UNDER,
        spendMicros: SNAPSHOT_UNDER.effectiveCapMicros
      })),
      getOverCapBehavior: vi.fn(async () => {
        throw new Error("db down");
      })
    });
    const res = await runWebchatGeminiTurn({ ...ARGS, sessionId: "sess-1" }, deps);
    expect(res.refusedOverCap).toBe(true);
    expect(res.suppressedOverCap).toBe(false);
    expect(res.reply).toBe(LOCAL_HANDOFF_LINE);
    expect(deps.fireCapAlert).toHaveBeenCalledWith(
      expect.objectContaining({ overCapBehavior: "local" })
    );
  });

  it("grounds the system instruction with the vault instructions then the job's system blocks", async () => {
    const deps = makeDeps();
    const res = await runWebchatGeminiTurn(ARGS, deps);
    expect(res).toEqual({
      reply: "The Standard plan is $99/mo on a 24-month contract.",
      refusedOverCap: false,
      suppressedOverCap: false,
      toolRounds: 0,
      model: WEBCHAT_ENGINE_DEFAULT_MODEL,
      usage: { promptTokens: 100, outputTokens: 20 },
      // Same math the meter records: 100 * $0.1/1M + 20 * $0.4/1M in micros.
      costMicros: 18
    });

    const step = vi.mocked(deps.chatStep).mock.calls[0][0];
    const expectedInstructions = buildAgentInstructions(CONFIG, "");
    expect(step.systemInstruction).toBe(
      [
        expectedInstructions,
        customerLanguageLine({ defaultLang: "en" }),
        INPUT[0].content,
        INPUT[1].content,
        AVAILABILITY_CONFIRMATION_PROMPT_LINE,
        NO_EM_DASH_PROMPT_LINE,
        US_SPELLING_PROMPT_LINE
      ]
        .filter(Boolean)
        .join("\n\n")
    );
    // Vault field order parity with deploy-client.sh: identity → profile →
    // soul → website → memory (documents digest empty here).
    expect(expectedInstructions.indexOf("# identity")).toBeLessThan(
      expectedInstructions.indexOf("# profile")
    );
    expect(expectedInstructions.indexOf("# profile")).toBeLessThan(
      expectedInstructions.indexOf("# soul")
    );
    expect(expectedInstructions.indexOf("# soul")).toBeLessThan(
      expectedInstructions.indexOf("# website")
    );
    expect(expectedInstructions.indexOf("# website")).toBeLessThan(
      expectedInstructions.indexOf("# memory")
    );
    expect(step.contents).toEqual([
      { role: "user", parts: [{ text: "[Webchat] How much is the Standard plan?" }] }
    ]);
    expect(step.tools).toBe(WEBCHAT_TOOL_DECLARATIONS);
    expect(step.model).toBe(WEBCHAT_ENGINE_DEFAULT_MODEL);
    // 2.5-flash-lite: the client turns "minimal" into thinkingBudget 0 and
    // keeps temperature 0.3. A 3.x env override gets thinkingLevel instead.
    expect(step.thinkingLevel).toBe("minimal");
    expect(step.temperature).toBe(0.3);

    // One meter call with the exact billed tokens.
    expect(deps.meter).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deps.meter).mock.calls[0][0]).toMatchObject({
      businessId: BIZ,
      model: WEBCHAT_ENGINE_DEFAULT_MODEL,
      surface: "webchat_gemini_engine",
      usage: { promptTokens: 100, outputTokens: 20 }
    });
  });

  it("falls back to the default-persona instructions when the config row is missing", async () => {
    const deps = makeDeps({ fetchConfig: vi.fn(async () => null) });
    await runWebchatGeminiTurn(ARGS, deps);
    const step = vi.mocked(deps.chatStep).mock.calls[0][0];
    expect(step.systemInstruction).toContain("You are a professional AI coworker.");
  });

  it("omits the language line for an English-only tenant", async () => {
    const deps = makeDeps({
      getCustomerLanguages: vi.fn(async () => ({
        defaultLanguage: "en" as const,
        supported: ["en" as const]
      }))
    });
    await runWebchatGeminiTurn(ARGS, deps);
    const step = vi.mocked(deps.chatStep).mock.calls[0][0];
    expect(step.systemInstruction).not.toContain("Language: reply in the same language");
  });

  it("continues without the documents digest when the list read fails", async () => {
    const deps = makeDeps({ fetchDocuments: vi.fn(async () => Promise.reject(new Error("db down"))) });
    const res = await runWebchatGeminiTurn(ARGS, deps);
    expect(res.reply).toContain("$99");

    // Non-Error rejection shapes (libraries throwing strings) log safely too.
    const stringy = makeDeps({ fetchDocuments: vi.fn(async () => Promise.reject("plain refusal")) });
    const res2 = await runWebchatGeminiTurn(ARGS, stringy);
    expect(res2.reply).toContain("$99");
  });

  it("passes open conflicts into the instructions: hold-off note plus redaction", async () => {
    // lupe (round 34, c7A_Efz): buildAgentInstructions' open-conflicts
    // argument defaulted to [], so webchat got no hold-off and no
    // [unconfirmed] redaction while a conflict was open. The turn now
    // reads the open conflicts and passes them through.
    const deps = makeDeps({
      fetchConfig: vi.fn(async () => ({ ...CONFIG, identity_md: "# identity\nOur rate is $100/week." })),
      fetchConflicts: vi.fn(async () => [CONFLICT_ROW])
    });
    await runWebchatGeminiTurn(ARGS, deps);
    expect(deps.fetchConflicts).toHaveBeenCalledWith(BIZ);
    const step = vi.mocked(deps.chatStep).mock.calls[0][0];
    expect(step.systemInstruction).toContain("Do not quote the business's price");
    expect(step.systemInstruction).toContain("The values are unconfirmed, do not repeat them");
    expect(step.systemInstruction).toContain("Our rate is [unconfirmed]");
    expect(step.systemInstruction).not.toContain("$100/week");
    expect(step.systemInstruction).not.toContain("$200/week");
  });

  it("continues without the hold-off note when the conflicts read fails", async () => {
    const deps = makeDeps({ fetchConflicts: vi.fn(async () => Promise.reject(new Error("db down"))) });
    const res = await runWebchatGeminiTurn(ARGS, deps);
    expect(res.reply).toContain("$99");
    const step = vi.mocked(deps.chatStep).mock.calls[0][0];
    expect(step.systemInstruction).not.toContain("UNCONFIRMED FACTS");

    // Non-Error rejection shapes (libraries throwing strings) log safely too.
    const stringy = makeDeps({ fetchConflicts: vi.fn(async () => Promise.reject("plain refusal")) });
    const res2 = await runWebchatGeminiTurn(ARGS, stringy);
    expect(res2.reply).toContain("$99");
    const step2 = vi.mocked(stringy.chatStep).mock.calls[0][0];
    expect(step2.systemInstruction).not.toContain("UNCONFIRMED FACTS");
  });

  it("runs a tool round: executes the call, feeds the result back, aggregates usage", async () => {
    const deps = makeDeps({
      chatStep: vi
        .fn()
        .mockResolvedValueOnce(toolStep("webchat_business_knowledge_lookup", { question: "price?" }))
        .mockResolvedValueOnce(textStep("It is $99/mo.", { promptTokens: 200, outputTokens: 30 }))
    });
    const res = await runWebchatGeminiTurn(ARGS, deps);
    expect(res).toEqual({
      reply: "It is $99/mo.",
      refusedOverCap: false,
      suppressedOverCap: false,
      toolRounds: 1,
      model: WEBCHAT_ENGINE_DEFAULT_MODEL,
      usage: { promptTokens: 250, outputTokens: 40 },
      // 250 * $0.1/1M + 40 * $0.4/1M in micros.
      costMicros: 41
    });

    expect(deps.executeTool).toHaveBeenCalledWith(BIZ, "webchat_business_knowledge_lookup", {
      question: "price?"
    });
    // Second step carries: user turn, model functionCall echo, functionResponse.
    const second = vi.mocked(deps.chatStep).mock.calls[1][0];
    expect(second.contents).toHaveLength(3);
    expect(second.contents[1].role).toBe("model");
    expect(second.contents[2]).toEqual({
      role: "user",
      parts: [
        {
          functionResponse: {
            name: "webchat_business_knowledge_lookup",
            response: { result: { ok: true, data: { answer: "$99/mo" } } }
          }
        }
      ]
    });
    // 50+200 prompt, 10+30 output.
    expect(vi.mocked(deps.meter).mock.calls[0][0].usage).toEqual({
      promptTokens: 250,
      outputTokens: 40
    });
  });

  it("feeds a structured failure to the model when a tool handler throws", async () => {
    const deps = makeDeps({
      chatStep: vi
        .fn()
        .mockResolvedValueOnce(toolStep("webchat_capture_lead", { name: "Ann" }))
        .mockResolvedValueOnce(textStep("Saved your details.")),
      executeTool: vi.fn(async () => {
        throw new Error("core exploded");
      })
    });
    const res = await runWebchatGeminiTurn(ARGS, deps);
    expect(res.reply).toBe("Saved your details.");
    const second = vi.mocked(deps.chatStep).mock.calls[1][0];
    expect(second.contents[2].parts[0]).toEqual({
      functionResponse: {
        name: "webchat_capture_lead",
        response: { result: { ok: false, detail: "internal_error" } }
      }
    });

    // Non-Error throw shapes log safely and degrade the same way.
    const stringy = makeDeps({
      chatStep: vi
        .fn()
        .mockResolvedValueOnce(toolStep("webchat_capture_lead", { name: "Ann" }))
        .mockResolvedValueOnce(textStep("Noted.")),
      executeTool: vi.fn(async () => {
        throw "plain string failure";
      })
    });
    expect((await runWebchatGeminiTurn(ARGS, stringy)).reply).toBe("Noted.");
  });

  it("withholds tools on the final round so the model must answer in text", async () => {
    const always = toolStep("webchat_business_knowledge_lookup", { question: "q" });
    const deps = makeDeps({
      chatStep: vi.fn(async (params) =>
        params.tools.length === 0 ? textStep("Final answer.") : always
      )
    });
    const res = await runWebchatGeminiTurn(ARGS, deps);
    expect(res.reply).toBe("Final answer.");
    expect(res.toolRounds).toBe(WEBCHAT_ENGINE_MAX_TOOL_ROUNDS);
    expect(deps.chatStep).toHaveBeenCalledTimes(WEBCHAT_ENGINE_MAX_TOOL_ROUNDS + 1);
    const finalCall = vi.mocked(deps.chatStep).mock.calls[WEBCHAT_ENGINE_MAX_TOOL_ROUNDS][0];
    expect(finalCall.tools).toEqual([]);
  });

  it("throws webchat_engine_no_reply when the final round still produces no text, after metering", async () => {
    const always = toolStep("webchat_business_knowledge_lookup", { question: "q" });
    const deps = makeDeps({ chatStep: vi.fn(async () => always) });
    await expect(runWebchatGeminiTurn(ARGS, deps)).rejects.toThrow("webchat_engine_no_reply");
    // 5 steps billed 50/10 each, metering still ran in the failure path.
    expect(vi.mocked(deps.meter).mock.calls[0][0].usage).toEqual({
      promptTokens: 250,
      outputTokens: 50
    });
  });

  it("throws webchat_engine_no_reply on an empty step (no text, no calls)", async () => {
    const deps = makeDeps({
      chatStep: vi.fn(async () => ({
        text: null,
        functionCalls: [],
        modelContent: null,
        usage: { promptTokens: 5, outputTokens: 0 }
      }))
    });
    await expect(runWebchatGeminiTurn(ARGS, deps)).rejects.toThrow("webchat_engine_no_reply");
    expect(deps.meter).toHaveBeenCalledTimes(1);
  });

  it("skips a functionCalls step whose modelContent is missing (cannot echo history)", async () => {
    const deps = makeDeps({
      chatStep: vi.fn(async () => ({
        text: null,
        functionCalls: [{ name: "webchat_capture_lead", args: {} }],
        modelContent: null,
        usage: null
      }))
    });
    await expect(runWebchatGeminiTurn(ARGS, deps)).rejects.toThrow("webchat_engine_no_reply");
    expect(deps.executeTool).not.toHaveBeenCalled();
  });

  it("meters with the chars estimate when no step reported usage", async () => {
    const deps = makeDeps({
      chatStep: vi.fn(async () => ({
        text: "Answer.",
        functionCalls: [],
        modelContent: { role: "model" as const, parts: [{ text: "Answer." }] },
        usage: null
      }))
    });
    const res = await runWebchatGeminiTurn(ARGS, deps);
    const call = vi.mocked(deps.meter).mock.calls[0][0];
    expect(call.usage).toBeNull();
    expect(call.outputChars).toBe("Answer.".length);
    expect(call.inputChars).toBeGreaterThan(0);
    // The returned stats mirror the estimate path too: no usage, but a
    // positive chars-derived cost for the per-conversation ledger.
    expect(res.usage).toBeNull();
    expect(res.costMicros).toBeGreaterThan(0);
  });

  it("meters on a tool-round-only failure even with zero output chars", async () => {
    const deps = makeDeps({
      chatStep: vi
        .fn()
        .mockResolvedValueOnce({
          ...toolStep("webchat_capture_lead", {}),
          usage: null
        })
        .mockResolvedValueOnce({ text: null, functionCalls: [], modelContent: null, usage: null })
    });
    await expect(runWebchatGeminiTurn(ARGS, deps)).rejects.toThrow("webchat_engine_no_reply");
    expect(deps.meter).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deps.meter).mock.calls[0][0].usage).toBeNull();
  });

  it("does not meter when nothing was plausibly billed", async () => {
    const deps = makeDeps({
      chatStep: vi.fn(async () => ({
        text: null,
        functionCalls: [],
        modelContent: null,
        usage: null
      }))
    });
    await expect(runWebchatGeminiTurn(ARGS, deps)).rejects.toThrow("webchat_engine_no_reply");
    expect(deps.meter).not.toHaveBeenCalled();
  });

  it("does not meter zero-token usage reports", async () => {
    const deps = makeDeps({
      chatStep: vi.fn(async () =>
        textStep("Free answer?", { promptTokens: 0, outputTokens: 0 })
      )
    });
    const res = await runWebchatGeminiTurn(ARGS, deps);
    expect(res.reply).toBe("Free answer?");
    expect(deps.meter).not.toHaveBeenCalled();
  });

  it("aborts a hung step at the turn deadline", async () => {
    vi.useFakeTimers();
    const deps = makeDeps({
      chatStep: vi.fn(
        ({ signal }) =>
          new Promise<GeminiChatStepResult>((_, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("gemini_aborted")));
          })
      )
    });
    const pending = runWebchatGeminiTurn(ARGS, deps);
    const assertion = expect(pending).rejects.toThrow("gemini_aborted");
    await vi.advanceTimersByTimeAsync(WEBCHAT_ENGINE_TURN_TIMEOUT_MS + 1);
    await assertion;
    expect(deps.meter).not.toHaveBeenCalled();
  });

  it("keeps offered slots on the session and sends that log with the booking", async () => {
    const prior = [
      {
        kind: "offer" as const,
        order: 1,
        at: "2026-07-14T15:00:00.000Z",
        slots: [
          {
            id: "s9",
            startIso: "2026-07-15T17:00:00.000Z",
            endIso: "2026-07-15T17:30:00.000Z"
          }
        ]
      }
    ];
    const saved: unknown[] = [];
    const deps = makeDeps({
      loadSlotEvents: vi.fn(async () => prior),
      saveSlotEvents: vi.fn(async (_businessId, _sessionId, events) => {
        saved.push(events);
        return true;
      }),
      chatStep: vi
        .fn()
        .mockResolvedValueOnce(toolStep("webchat_calendar_find_slots", {}))
        .mockResolvedValueOnce(
          toolStep("webchat_calendar_book_appointment", {
            startIso: "2026-07-15T18:00:00.000Z"
          })
        )
        .mockResolvedValueOnce(textStep("You are booked."))
        ,
      executeTool: vi.fn(async (_businessId, name: string) =>
        name.endsWith("calendar_find_slots")
          ? {
              ok: true,
              data: {
                slots: [
                  { startIso: "2026-07-15T18:00:00.000Z", endIso: "2026-07-15T18:30:00.000Z" }
                ]
              }
            }
          : { ok: true, data: { eventId: "e" } }
      )
    });
    const res = await runWebchatGeminiTurn({ ...ARGS, sessionId: "sess-1" }, deps);
    expect(res.reply).toBe("You are booked.");
    const book = vi.mocked(deps.executeTool).mock.calls.find((call) =>
      String(call[1]).endsWith("calendar_book_appointment")
    );
    const guard = book?.[3] as { slotGuard: { events: Array<{ kind: string; text?: string; slots?: Array<{ id: string }> }> } };
    expect(guard.slotGuard.events.some((event) => event.kind === "caller")).toBe(true);
    expect(guard.slotGuard.events.some((event) => event.kind === "offer" && event.slots?.[0]?.id === "s10")).toBe(true);
    const last = saved[saved.length - 1] as Array<{ kind: string; text?: string }>;
    expect(last.some((event) => event.kind === "assistant" && event.text === "You are booked.")).toBe(true);

    const flaky = makeDeps({
      loadSlotEvents: vi.fn(async () => { throw "missing"; }),
      saveSlotEvents: vi.fn(async () => { throw new Error("full"); }),
      chatStep: vi.fn(async () => textStep("Still here."))
    });
    const res2 = await runWebchatGeminiTurn({ ...ARGS, sessionId: "sess-1" }, flaky);
    expect(res2.reply).toBe("Still here.");
    const other = makeDeps({
      loadSlotEvents: vi.fn(async () => { throw new Error("missing"); }),
      saveSlotEvents: vi.fn(async () => { throw "full"; }),
      chatStep: vi.fn(async () => textStep("Still here."))
    });
    expect((await runWebchatGeminiTurn({ ...ARGS, sessionId: "sess-2" }, other)).reply).toBe("Still here.");
  });
});
