process.env.KNOWLEDGE_CONTRADICTION_HOLDOFF_ENABLED = "true"; // pragma: allowlist secret
/**
 * Tests for the Messenger/Instagram DM Gemini engine
 * (src/lib/messenger/engine.ts): history→contents mapping, the channel
 * preamble, budget refusal, grounding, tool rounds, metering, and the
 * turn deadline, structural parity with the webchat engine suite.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildMessengerContents,
  buildMessengerPreamble,
  messengerEngineModel,
  MESSENGER_ENGINE_DEFAULT_MODEL,
  MESSENGER_ENGINE_HISTORY_LIMIT,
  MESSENGER_ENGINE_MAX_TOOL_ROUNDS,
  MESSENGER_ENGINE_TURN_TIMEOUT_MS,
  runMessengerGeminiTurn,
  type MessengerGeminiTurnDeps
} from "@/lib/messenger/engine";
import { buildAgentInstructions } from "@/lib/vps/sync-vault";
import { customerLanguageLine } from "@/lib/i18n/customer-language";
import {
  NO_EM_DASH_PROMPT_LINE,
  US_SPELLING_PROMPT_LINE
} from "../supabase/functions/_shared/sms_prompt_lines";
import { WEBCHAT_TOOL_DECLARATIONS } from "@/lib/webchat/engine-tools";
import type { GeminiChatStepResult } from "@/lib/gemini-chat";
import type {
  MessengerConversationRow,
  MessengerMessageRow
} from "@/lib/messenger/db";
import type { ConfigRow } from "@/lib/db/configs";
import type { ChatSpendSnapshot } from "@/lib/db/chat-usage";
import type { KnowledgeConflictRow } from "@/lib/knowledge-contradictions/store";

const BIZ = "11111111-1111-4111-8111-111111111111";
const CONV_ID = "22222222-2222-4222-8222-222222222222";

const CONFIG: ConfigRow = {
  business_id: BIZ,
  soul_md: "# soul\nBe warm.",
  identity_md: "# identity\nNew Coworker.",
  memory_md: "# memory\nStandard is $99/mo on 24-month.",
  website_md: "# website\nAI coworker platform.",
  profile_md: "# profile\nOpen 9-5.",
  updated_at: "2026-07-14T00:00:00Z"
};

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

const SNAPSHOT_UNDER: ChatSpendSnapshot = {
  periodStart: "2026-07-01T00:00:00.000Z",
  spendMicros: 1_000,
  baseCapMicros: 10_000_000,
  creditMicros: 50_000_000,
  effectiveCapMicros: 60_000_000
};

const CONVERSATION: MessengerConversationRow = {
  id: CONV_ID,
  business_id: BIZ,
  page_id: "p1",
  platform: "messenger",
  psid: "psid-1",
  display_name: "Jane Doe",
  contact_phone: null,
  status: "active",
  last_user_message_at: "2026-07-15T20:00:00Z",
  created_at: "2026-07-15T19:00:00Z",
  updated_at: "2026-07-15T20:00:00Z"
};

function msg(
  id: number,
  role: MessengerMessageRow["role"],
  content: string
): MessengerMessageRow {
  return {
    id,
    conversation_id: CONV_ID,
    business_id: BIZ,
    role,
    content,
    mid: role === "user" ? `m-${id}` : null,
    created_at: "2026-07-15T20:00:00Z"
  };
}

const HISTORY = [msg(1, "user", "Hi! How much is the Standard plan?")];

function textStep(
  text: string,
  usage = { promptTokens: 100, outputTokens: 20 }
): GeminiChatStepResult {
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

function makeDeps(overrides: Partial<MessengerGeminiTurnDeps> = {}): Required<
  Pick<
    MessengerGeminiTurnDeps,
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
    | "persistConversationLanguage"
    | "fetchContactLanguage"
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
    chatStep: vi.fn(async () => textStep("Standard is $99/mo on a 24-month plan.")),
    executeTool: vi.fn(async () => ({ ok: true, data: { answer: "$99/mo" } })),
    meter: vi.fn(async () => undefined),
    env: { GOOGLE_API_KEY: "k" },
    now: () => new Date("2026-07-15T20:05:00Z"),
    getCustomerLanguages: vi.fn(async () => ({
      defaultLanguage: "en" as const,
      supported: ["en" as const, "es" as const]
    })),
    persistConversationLanguage: vi.fn(async () => undefined),
    fetchContactLanguage: vi.fn(async () => ({
      preferred_language: null,
      language_source: null
    })),
    getOverCapBehavior: vi.fn(async () => "local" as const),
    fireCapAlert: vi.fn(async () => undefined),
    hasSentLocalHandoff: vi.fn(async () => false),
    ...overrides
  };
}

const ARGS = {
  businessId: BIZ,
  conversation: CONVERSATION,
  history: HISTORY,
  tier: "standard" as const
};

afterEach(() => {
  vi.useRealTimers();
});

describe("buildMessengerPreamble", () => {
  it("carries platform, name, the conversation ref, and the datetime", () => {
    const preamble = buildMessengerPreamble(CONVERSATION, new Date("2026-07-15T20:05:00Z"));
    expect(preamble).toContain("Facebook Messenger");
    expect(preamble).toContain("Jane Doe");
    expect(preamble).toContain(`sessionRef (pass verbatim to capture_lead): ${CONV_ID}`);
    expect(preamble).toContain("2026-07-15T20:05:00.000Z");
  });

  it("handles unknown names and the instagram platform label", () => {
    const preamble = buildMessengerPreamble(
      { ...CONVERSATION, platform: "instagram", display_name: null },
      new Date()
    );
    expect(preamble).toContain("Instagram Direct Messages");
    expect(preamble).toContain("name is not known yet");
  });
});

describe("buildMessengerPreamble, schedule_text line", () => {
  it("swaps the no-SMS line for the later-text teaching line when the tool is live", () => {
    const off = buildMessengerPreamble(CONVERSATION, new Date("2026-07-15T20:05:00Z"));
    expect(off).toContain("You cannot send SMS or email from this conversation.");
    expect(off).not.toContain("schedule_text");

    const on = buildMessengerPreamble(
      { ...CONVERSATION, platform: "whatsapp" },
      new Date("2026-07-15T20:05:00Z"),
      { canScheduleText: true }
    );
    expect(on).toContain("schedule_text");
    expect(on).toContain("cannot send email or an immediate SMS");
    expect(on).toContain("ONLY if schedule_text returned ok");
    expect(on).not.toContain("You cannot send SMS or email from this conversation.");
  });
});

describe("buildMessengerContents", () => {
  it("maps roles (owner and assistant both read as model) ending on the user turn", () => {
    const contents = buildMessengerContents([
      msg(1, "user", "Hi"),
      msg(2, "assistant", "Hello! How can I help?"),
      msg(3, "owner", "James here, happy to help too."),
      msg(4, "user", "What are your prices?")
    ]);
    expect(contents).toEqual([
      { role: "user", parts: [{ text: "Hi" }] },
      { role: "model", parts: [{ text: "Hello! How can I help?" }] },
      { role: "model", parts: [{ text: "James here, happy to help too." }] },
      { role: "user", parts: [{ text: "What are your prices?" }] }
    ]);
  });

  it("returns null when there is no user turn, no rows, or a trailing model row", () => {
    expect(buildMessengerContents([])).toBeNull();
    expect(buildMessengerContents([msg(1, "assistant", "hello")])).toBeNull();
    expect(buildMessengerContents([msg(1, "user", "   ")])).toBeNull();
    expect(
      buildMessengerContents([msg(1, "user", "Hi"), msg(2, "owner", "Handled it myself")])
    ).toBeNull();
  });

  it("caps the window at the history limit", () => {
    const rows = Array.from({ length: MESSENGER_ENGINE_HISTORY_LIMIT + 10 }, (_, i) =>
      msg(i + 1, "user", `message ${i + 1}`)
    );
    const contents = buildMessengerContents(rows);
    expect(contents).toHaveLength(MESSENGER_ENGINE_HISTORY_LIMIT);
    expect(contents?.[0].parts[0].text).toBe("message 11");
  });
});

describe("messengerEngineModel", () => {
  it("defaults and honors the env override", () => {
    expect(messengerEngineModel({})).toBe(MESSENGER_ENGINE_DEFAULT_MODEL);
    expect(messengerEngineModel({ MESSENGER_GEMINI_ENGINE_MODEL: "  " })).toBe(
      MESSENGER_ENGINE_DEFAULT_MODEL
    );
    expect(messengerEngineModel({ MESSENGER_GEMINI_ENGINE_MODEL: "gemini-3-flash" })).toBe(
      "gemini-3-flash"
    );
  });
});

describe("runMessengerGeminiTurn", () => {
  it("still names thinkingLevel low for a 2.5 override (the client maps it to a budget)", async () => {
    const deps = makeDeps({
      env: { GOOGLE_API_KEY: "k", MESSENGER_GEMINI_ENGINE_MODEL: "gemini-2.5-flash" }
    });
    await runMessengerGeminiTurn(ARGS, deps);
    const step = vi.mocked(deps.chatStep).mock.calls[0][0];
    expect(step.model).toBe("gemini-2.5-flash");
    expect(step.thinkingLevel).toBe("low");
  });

  it("throws messenger_engine_no_key without a Google key (GEMINI_API_KEY accepted)", async () => {
    const deps = makeDeps({ env: {} });
    await expect(runMessengerGeminiTurn(ARGS, deps)).rejects.toThrow(
      "messenger_engine_no_key"
    );

    const alt = makeDeps({ env: { GEMINI_API_KEY: "alt" } });
    const res = await runMessengerGeminiTurn(ARGS, alt);
    expect(res.reply).toContain("$99");
    expect(vi.mocked(alt.chatStep).mock.calls[0][0].apiKey).toBe("alt");
  });

  it("throws messenger_engine_no_input when the window has no unanswered user turn", async () => {
    const deps = makeDeps();
    await expect(
      runMessengerGeminiTurn({ ...ARGS, history: [msg(1, "assistant", "hello")] }, deps)
    ).rejects.toThrow("messenger_engine_no_input");
    expect(deps.chatStep).not.toHaveBeenCalled();
  });

  it("sends the handoff line on the first over-cap local turn, without calling Google or metering, and fires the cap alert", async () => {
    const deps = makeDeps({
      getSpendSnapshot: vi.fn(async () => ({
        ...SNAPSHOT_UNDER,
        spendMicros: SNAPSHOT_UNDER.effectiveCapMicros
      }))
    });
    const res = await runMessengerGeminiTurn(ARGS, deps);
    expect(res).toEqual({
      reply: "Let me have someone get back to you.",
      refusedOverCap: true,
      suppressedOverCap: false,
      toolRounds: 0
    });
    expect(deps.chatStep).not.toHaveBeenCalled();
    expect(deps.meter).not.toHaveBeenCalled();
    expect(deps.getSpendSnapshot).toHaveBeenCalledWith(BIZ, "standard");
    expect(deps.hasSentLocalHandoff).toHaveBeenCalledWith({
      businessId: BIZ,
      conversationId: CONV_ID,
      periodStart: SNAPSHOT_UNDER.periodStart
    });
    expect(deps.fireCapAlert).toHaveBeenCalledWith({
      businessId: BIZ,
      periodStart: SNAPSHOT_UNDER.periodStart,
      overCapBehavior: "local",
      spendMicros: SNAPSHOT_UNDER.effectiveCapMicros
    });
  });

  it("sends nothing on the second over-cap local turn in the same conversation and period, alert still fires", async () => {
    const deps = makeDeps({
      getSpendSnapshot: vi.fn(async () => ({
        ...SNAPSHOT_UNDER,
        spendMicros: SNAPSHOT_UNDER.effectiveCapMicros
      })),
      hasSentLocalHandoff: vi.fn(async () => true)
    });
    const res = await runMessengerGeminiTurn(ARGS, deps);
    expect(res).toEqual({
      reply: "",
      refusedOverCap: true,
      suppressedOverCap: true,
      suppressReason: "local_handoff_sent",
      toolRounds: 0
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
    const res = await runMessengerGeminiTurn(ARGS, deps);
    expect(res).toEqual({
      reply: "",
      refusedOverCap: true,
      suppressedOverCap: true,
      suppressReason: "pause",
      toolRounds: 0
    });
    expect(deps.chatStep).not.toHaveBeenCalled();
    expect(deps.meter).not.toHaveBeenCalled();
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
    const res = await runMessengerGeminiTurn(ARGS, deps);
    expect(res.refusedOverCap).toBe(true);
    expect(res.suppressedOverCap).toBe(false);
    expect(res.reply).toBe("Let me have someone get back to you.");
    expect(deps.fireCapAlert).toHaveBeenCalledWith(
      expect.objectContaining({ overCapBehavior: "local" })
    );
  });

  it("speaks the over-cap handoff line in the thread's stored language", async () => {
    const deps = makeDeps({
      getSpendSnapshot: vi.fn(async () => ({
        ...SNAPSHOT_UNDER,
        spendMicros: SNAPSHOT_UNDER.effectiveCapMicros
      }))
    });
    const res = await runMessengerGeminiTurn(
      { ...ARGS, conversation: { ...CONVERSATION, preferred_language: "es" } },
      deps
    );
    expect(res.refusedOverCap).toBe(true);
    expect(res.reply).toBe("Voy a pedirle a alguien que te responda.");
  });

  it("grounds the system instruction with the vault instructions then the preamble", async () => {
    const deps = makeDeps();
    const res = await runMessengerGeminiTurn(ARGS, deps);
    expect(res).toEqual({
      reply: "Standard is $99/mo on a 24-month plan.",
      refusedOverCap: false,
      suppressedOverCap: false,
      toolRounds: 0
    });

    const step = vi.mocked(deps.chatStep).mock.calls[0][0];
    const expectedInstructions = buildAgentInstructions(CONFIG, "");
    expect(step.systemInstruction).toBe(
      [
        expectedInstructions,
        customerLanguageLine({ defaultLang: "en" }),
        buildMessengerPreamble(CONVERSATION, new Date("2026-07-15T20:05:00Z")),
        NO_EM_DASH_PROMPT_LINE,
        US_SPELLING_PROMPT_LINE
      ]
        .filter(Boolean)
        .join("\n\n")
    );
    expect(step.contents).toEqual([
      { role: "user", parts: [{ text: "Hi! How much is the Standard plan?" }] }
    ]);
    expect(step.tools).toBe(WEBCHAT_TOOL_DECLARATIONS);
    expect(step.model).toBe(MESSENGER_ENGINE_DEFAULT_MODEL);
    // Gemini 3 default: thinking constrained to "low" so dynamic reasoning
    // can't eat the (default 1500) output cap into an empty step.
    expect(step.thinkingLevel).toBe("low");

    expect(deps.meter).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deps.meter).mock.calls[0][0]).toMatchObject({
      businessId: BIZ,
      model: MESSENGER_ENGINE_DEFAULT_MODEL,
      surface: "messenger_gemini_engine",
      usage: { promptTokens: 100, outputTokens: 20 }
    });
  });

  it("persists a confident Spanish detection and injects it as the thread language", async () => {
    const spanishHistory = [
      msg(1, "user", "Hola, quiero hacer una cita para el viernes por favor")
    ];
    const deps = makeDeps();
    await runMessengerGeminiTurn({ ...ARGS, history: spanishHistory }, deps);
    expect(deps.persistConversationLanguage).toHaveBeenCalledWith(CONV_ID, "es");
    const step = vi.mocked(deps.chatStep).mock.calls[0][0];
    expect(step.systemInstruction).toContain("Current conversation language: es.");
  });

  it("does not re-persist when the thread language already matches", async () => {
    const spanishHistory = [msg(1, "user", "Quiero cambiar mi cita para el martes")];
    const deps = makeDeps();
    await runMessengerGeminiTurn(
      {
        ...ARGS,
        conversation: { ...CONVERSATION, preferred_language: "es" },
        history: spanishHistory
      },
      deps
    );
    expect(deps.persistConversationLanguage).not.toHaveBeenCalled();
    const step = vi.mocked(deps.chatStep).mock.calls[0][0];
    expect(step.systemInstruction).toContain("Current conversation language: es.");
  });

  it("owner-set contact language is authoritative once a phone is captured", async () => {
    const deps = makeDeps({
      fetchContactLanguage: vi.fn(async () => ({
        preferred_language: "es" as const,
        language_source: "owner_set" as const
      }))
    });
    await runMessengerGeminiTurn(
      { ...ARGS, conversation: { ...CONVERSATION, contact_phone: "+16025550100" } },
      deps
    );
    expect(deps.fetchContactLanguage).toHaveBeenCalledWith(BIZ, "+16025550100");
    // Detection must not overwrite the override at the conversation level.
    expect(deps.persistConversationLanguage).not.toHaveBeenCalled();
    const step = vi.mocked(deps.chatStep).mock.calls[0][0];
    expect(step.systemInstruction).toContain("Current conversation language: es.");
  });

  it("non-owner-set contact rows do not override, and read failures are best-effort", async () => {
    const deps = makeDeps({
      fetchContactLanguage: vi.fn(async () => ({
        preferred_language: "es" as const,
        language_source: "detected" as const
      }))
    });
    await runMessengerGeminiTurn(
      { ...ARGS, conversation: { ...CONVERSATION, contact_phone: "+16025550100" } },
      deps
    );
    const step = vi.mocked(deps.chatStep).mock.calls[0][0];
    expect(step.systemInstruction).not.toContain("Current conversation language: es.");

    const failing = makeDeps({
      fetchContactLanguage: vi.fn(async () => Promise.reject(new Error("db down")))
    });
    expect(
      (
        await runMessengerGeminiTurn(
          { ...ARGS, conversation: { ...CONVERSATION, contact_phone: "+16025550100" } },
          failing
        )
      ).reply
    ).toContain("$99");
  });

  it("follows a confident mid-thread language switch over the stored thread language", async () => {
    const switchedHistory = [
      msg(1, "user", "Hi, do you have anything available Friday?"),
      msg(2, "assistant", "Yes, we have openings Friday."),
      msg(3, "user", "Perfecto, quiero cambiar mi cita para el viernes por favor")
    ];
    const deps = makeDeps();
    await runMessengerGeminiTurn(
      {
        ...ARGS,
        conversation: { ...CONVERSATION, preferred_language: "en" },
        history: switchedHistory
      },
      deps
    );
    expect(deps.persistConversationLanguage).toHaveBeenCalledWith(CONV_ID, "es");
    const step = vi.mocked(deps.chatStep).mock.calls[0][0];
    expect(step.systemInstruction).toContain("Current conversation language: es.");
  });

  it("continues the reply when language persistence fails (Error and non-Error)", async () => {
    const spanishHistory = [
      msg(1, "user", "Hola, quiero hacer una cita para el viernes por favor")
    ];
    const deps = makeDeps({
      persistConversationLanguage: vi.fn(async () => Promise.reject(new Error("db down")))
    });
    expect(
      (await runMessengerGeminiTurn({ ...ARGS, history: spanishHistory }, deps)).reply
    ).toContain("$99");

    const stringy = makeDeps({
      persistConversationLanguage: vi.fn(async () => Promise.reject("plain refusal"))
    });
    expect(
      (await runMessengerGeminiTurn({ ...ARGS, history: spanishHistory }, stringy)).reply
    ).toContain("$99");
  });

  it("falls back to the default persona when the config row is missing", async () => {
    const deps = makeDeps({ fetchConfig: vi.fn(async () => null) });
    await runMessengerGeminiTurn(ARGS, deps);
    const step = vi.mocked(deps.chatStep).mock.calls[0][0];
    expect(step.systemInstruction).toContain("You are a professional AI coworker.");
  });

  it("continues without the documents digest when the list read fails", async () => {
    const deps = makeDeps({
      fetchDocuments: vi.fn(async () => Promise.reject(new Error("db down")))
    });
    expect((await runMessengerGeminiTurn(ARGS, deps)).reply).toContain("$99");

    const stringy = makeDeps({
      fetchDocuments: vi.fn(async () => Promise.reject("plain refusal"))
    });
    expect((await runMessengerGeminiTurn(ARGS, stringy)).reply).toContain("$99");
  });

  it("passes open conflicts into the instructions: hold-off note plus redaction, brand kept", async () => {
    // lupe (round 34, c7A_Efz): buildAgentInstructions' open-conflicts
    // argument defaulted to [], so Messenger got no hold-off and no
    // [unconfirmed] redaction while a conflict was open. The turn now
    // reads the open conflicts and passes them through alongside the
    // conversation brand (third argument array, fourth argument brand).
    const deps = makeDeps({
      fetchConfig: vi.fn(async () => ({ ...CONFIG, identity_md: "# identity\nOur rate is $100/week." })),
      fetchConflicts: vi.fn(async () => [CONFLICT_ROW])
    });
    await runMessengerGeminiTurn(ARGS, deps);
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
    expect((await runMessengerGeminiTurn(ARGS, deps)).reply).toContain("$99");
    const step = vi.mocked(deps.chatStep).mock.calls[0][0];
    expect(step.systemInstruction).not.toContain("UNCONFIRMED FACTS");

    // Non-Error rejection shapes (libraries throwing strings) log safely too.
    const stringy = makeDeps({ fetchConflicts: vi.fn(async () => Promise.reject("plain refusal")) });
    expect((await runMessengerGeminiTurn(ARGS, stringy)).reply).toContain("$99");
    const step2 = vi.mocked(stringy.chatStep).mock.calls[0][0];
    expect(step2.systemInstruction).not.toContain("UNCONFIRMED FACTS");
  });

  it("runs a tool round: executes the call, feeds the result back, aggregates usage", async () => {
    const deps = makeDeps({
      chatStep: vi
        .fn()
        .mockResolvedValueOnce(
          toolStep("webchat_business_knowledge_lookup", { question: "price?" })
        )
        .mockResolvedValueOnce(
          textStep("It is $99/mo.", { promptTokens: 200, outputTokens: 30 })
        )
    });
    const res = await runMessengerGeminiTurn(ARGS, deps);
    expect(res).toEqual({ reply: "It is $99/mo.", refusedOverCap: false, suppressedOverCap: false, toolRounds: 1 });

    expect(deps.executeTool).toHaveBeenCalledWith(BIZ, "webchat_business_knowledge_lookup", {
      question: "price?"
    });
    const second = vi.mocked(deps.chatStep).mock.calls[1][0];
    expect(second.contents).toHaveLength(3);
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
    const res = await runMessengerGeminiTurn(ARGS, deps);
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
    expect((await runMessengerGeminiTurn(ARGS, stringy)).reply).toBe("Noted.");
  });

  it("withholds tools on the final round so the model must answer in text", async () => {
    const always = toolStep("webchat_business_knowledge_lookup", { question: "q" });
    const deps = makeDeps({
      chatStep: vi.fn(async (params) =>
        params.tools.length === 0 ? textStep("Final answer.") : always
      )
    });
    const res = await runMessengerGeminiTurn(ARGS, deps);
    expect(res.reply).toBe("Final answer.");
    expect(res.toolRounds).toBe(MESSENGER_ENGINE_MAX_TOOL_ROUNDS);
    expect(deps.chatStep).toHaveBeenCalledTimes(MESSENGER_ENGINE_MAX_TOOL_ROUNDS + 1);
  });

  it("throws messenger_engine_no_reply on an empty step, after metering", async () => {
    const deps = makeDeps({
      chatStep: vi.fn(async () => ({
        text: null,
        functionCalls: [],
        modelContent: null,
        usage: { promptTokens: 5, outputTokens: 0 }
      }))
    });
    await expect(runMessengerGeminiTurn(ARGS, deps)).rejects.toThrow(
      "messenger_engine_no_reply"
    );
    expect(deps.meter).toHaveBeenCalledTimes(1);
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
    await runMessengerGeminiTurn(ARGS, deps);
    const call = vi.mocked(deps.meter).mock.calls[0][0];
    expect(call.usage).toBeNull();
    expect(call.outputChars).toBe("Answer.".length);
    expect(call.inputChars).toBeGreaterThan(0);
  });

  it("meters on a tool-round-only failure even with zero output chars", async () => {
    const deps = makeDeps({
      chatStep: vi
        .fn()
        .mockResolvedValueOnce({ ...toolStep("webchat_capture_lead", {}), usage: null })
        .mockResolvedValueOnce({
          text: null,
          functionCalls: [],
          modelContent: null,
          usage: null
        })
    });
    await expect(runMessengerGeminiTurn(ARGS, deps)).rejects.toThrow(
      "messenger_engine_no_reply"
    );
    expect(deps.meter).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deps.meter).mock.calls[0][0].usage).toBeNull();
  });

  it("does not meter when nothing was plausibly billed (incl. zero-token reports)", async () => {
    const deps = makeDeps({
      chatStep: vi.fn(async () => ({
        text: null,
        functionCalls: [],
        modelContent: null,
        usage: null
      }))
    });
    await expect(runMessengerGeminiTurn(ARGS, deps)).rejects.toThrow(
      "messenger_engine_no_reply"
    );
    expect(deps.meter).not.toHaveBeenCalled();

    const zero = makeDeps({
      chatStep: vi.fn(async () => textStep("Free?", { promptTokens: 0, outputTokens: 0 }))
    });
    expect((await runMessengerGeminiTurn(ARGS, zero)).reply).toBe("Free?");
    expect(zero.meter).not.toHaveBeenCalled();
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
    const pending = runMessengerGeminiTurn(ARGS, deps);
    const assertion = expect(pending).rejects.toThrow("gemini_aborted");
    await vi.advanceTimersByTimeAsync(MESSENGER_ENGINE_TURN_TIMEOUT_MS + 1);
    await assertion;
    expect(deps.meter).not.toHaveBeenCalled();
  });
});

describe("runMessengerGeminiTurn, schedule_text (WhatsApp customers only)", () => {
  const WA = { ...CONVERSATION, platform: "whatsapp" as const, psid: "15145550118" };
  const WA_ARGS = { ...ARGS, conversation: WA };

  it("declares the extra tool and teaches it when the wa_id is NANP and the toggle is on", async () => {
    const checkScheduleTextEnabled = vi.fn(async () => true);
    const deps = makeDeps({ checkScheduleTextEnabled });
    await runMessengerGeminiTurn(WA_ARGS, deps);
    expect(checkScheduleTextEnabled).toHaveBeenCalledWith(BIZ);
    const step = vi.mocked(deps.chatStep).mock.calls[0][0];
    expect(step.tools.map((t) => t.name)).toEqual([
      ...WEBCHAT_TOOL_DECLARATIONS.map((t) => t.name),
      "schedule_text"
    ]);
    // No phone parameter ON PURPOSE: the recipient is structurally this
    // conversation's verified wa_id, injected by the executor.
    const decl = step.tools[step.tools.length - 1] as {
      description: string;
      parameters: { properties: Record<string, unknown>; required: string[] };
    };
    expect(decl.parameters.properties).not.toHaveProperty("phone");
    expect(Object.keys(decl.parameters.properties).sort()).toEqual([
      "action",
      "confirmed",
      "sendAtIso",
      "text"
    ]);
    expect(decl.description).toContain("never anyone else");
    expect(step.systemInstruction).toContain("schedule_text");
  });

  it("keeps the shared declaration set untouched when the sms-channel toggle is off", async () => {
    const deps = makeDeps({ checkScheduleTextEnabled: vi.fn(async () => false) });
    await runMessengerGeminiTurn(WA_ARGS, deps);
    const step = vi.mocked(deps.chatStep).mock.calls[0][0];
    expect(step.tools).toBe(WEBCHAT_TOOL_DECLARATIONS);
    expect(step.systemInstruction).toContain("You cannot send SMS or email");
  });

  it("never even reads the toggle for a surface with no verified NANP phone", async () => {
    const checkScheduleTextEnabled = vi.fn(async () => true);
    // Messenger conversation (self-asserted contact_phone only).
    const deps = makeDeps({ checkScheduleTextEnabled });
    await runMessengerGeminiTurn(ARGS, deps);
    expect(checkScheduleTextEnabled).not.toHaveBeenCalled();
    expect(vi.mocked(deps.chatStep).mock.calls[0][0].tools).toBe(WEBCHAT_TOOL_DECLARATIONS);

    // WhatsApp but international wa_id: same, the declaration is withheld
    // (our long codes cannot originate texts to non-NANP numbers).
    const intl = makeDeps({ checkScheduleTextEnabled: vi.fn(async () => true) });
    await runMessengerGeminiTurn(
      { ...ARGS, conversation: { ...WA, psid: "5215512345678" } },
      intl
    );
    expect(vi.mocked(intl.chatStep).mock.calls[0][0].tools).toBe(WEBCHAT_TOOL_DECLARATIONS);

    // WhatsApp with a malformed psid (not a wa_id number shape): withheld.
    const malformed = makeDeps({ checkScheduleTextEnabled: vi.fn(async () => true) });
    await runMessengerGeminiTurn(
      { ...ARGS, conversation: { ...WA, psid: "psid-1" } },
      malformed
    );
    expect(vi.mocked(malformed.chatStep).mock.calls[0][0].tools).toBe(
      WEBCHAT_TOOL_DECLARATIONS
    );

    // Instagram with a CAPTURED contact_phone: still withheld. A number a
    // stranger typed into a lead form is the exact shape the web-chat
    // exclusion is protecting against.
    const capturedGate = vi.fn(async () => true);
    const captured = makeDeps({ checkScheduleTextEnabled: capturedGate });
    await runMessengerGeminiTurn(
      {
        ...ARGS,
        conversation: {
          ...CONVERSATION,
          platform: "instagram" as const,
          contact_phone: "+15145550118"
        }
      },
      captured
    );
    expect(capturedGate).not.toHaveBeenCalled();
    expect(vi.mocked(captured.chatStep).mock.calls[0][0].tools).toBe(
      WEBCHAT_TOOL_DECLARATIONS
    );
  });

  it("executes with the recipient pinned to the wa_id, ignoring any model-sent phone", async () => {
    const scheduleText = vi.fn(async () => ({
      ok: true,
      data: { sendAtLocal: "Aug 31, 6:30 PM EDT" },
      message: "Queued."
    }));
    const deps = makeDeps({
      checkScheduleTextEnabled: vi.fn(async () => true),
      scheduleText: scheduleText as never,
      chatStep: vi
        .fn()
        .mockResolvedValueOnce(
          toolStep("schedule_text", {
            // A hallucinated third-party number MUST have no effect.
            phone: "+15550009999",
            sendAtIso: "2026-08-31T18:30:00-04:00",
            text: "Reminder: call at 6:30"
          })
        )
        .mockResolvedValueOnce(textStep("Your reminder is set for 6:30 PM."))
    });
    const res = await runMessengerGeminiTurn(WA_ARGS, deps);
    expect(res.reply).toBe("Your reminder is set for 6:30 PM.");
    expect(scheduleText).toHaveBeenCalledWith(BIZ, {
      phone: "+15145550118",
      action: "schedule",
      sendAtIso: "2026-08-31T18:30:00-04:00",
      text: "Reminder: call at 6:30",
      confirmed: undefined
    });
    // Never routed through the webchat executor.
    expect(deps.executeTool).not.toHaveBeenCalled();
    const second = vi.mocked(deps.chatStep).mock.calls[1][0];
    expect(second.contents[2]).toEqual({
      role: "user",
      parts: [
        {
          functionResponse: {
            name: "schedule_text",
            response: {
              result: {
                ok: true,
                data: { sendAtLocal: "Aug 31, 6:30 PM EDT" },
                message: "Queued."
              }
            }
          }
        }
      ]
    });
  });

  it("passes an explicit cancel through with the action intact", async () => {
    const scheduleText = vi.fn(async () => ({ ok: true, message: "Canceled." }));
    const deps = makeDeps({
      checkScheduleTextEnabled: vi.fn(async () => true),
      scheduleText: scheduleText as never,
      chatStep: vi
        .fn()
        .mockResolvedValueOnce(toolStep("schedule_text", { action: "cancel" }))
        .mockResolvedValueOnce(textStep("Okay, that reminder is off."))
    });
    await runMessengerGeminiTurn(WA_ARGS, deps);
    expect(scheduleText).toHaveBeenCalledWith(BIZ, {
      phone: "+15145550118",
      action: "cancel",
      sendAtIso: undefined,
      text: undefined,
      confirmed: undefined
    });
  });

  it("rejects invalid args without touching the core", async () => {
    const scheduleText = vi.fn();
    const deps = makeDeps({
      checkScheduleTextEnabled: vi.fn(async () => true),
      scheduleText: scheduleText as never,
      chatStep: vi
        .fn()
        .mockResolvedValueOnce(toolStep("schedule_text", { action: "postpone" }))
        .mockResolvedValueOnce(textStep("Sorry, something went wrong."))
    });
    await runMessengerGeminiTurn(WA_ARGS, deps);
    expect(scheduleText).not.toHaveBeenCalled();
    const second = vi.mocked(deps.chatStep).mock.calls[1][0];
    expect(second.contents[2]).toMatchObject({
      role: "user",
      parts: [
        {
          functionResponse: {
            name: "schedule_text",
            response: {
              result: { ok: false, detail: expect.stringContaining("invalid_args") }
            }
          }
        }
      ]
    });
  });

  it("fails closed on a hallucinated schedule_text call when the tool is not live", async () => {
    const scheduleText = vi.fn();
    const deps = makeDeps({
      checkScheduleTextEnabled: vi.fn(async () => false),
      scheduleText: scheduleText as never,
      chatStep: vi
        .fn()
        .mockResolvedValueOnce(
          toolStep("schedule_text", { sendAtIso: "2026-08-31T18:30:00-04:00", text: "hi" })
        )
        .mockResolvedValueOnce(textStep("I cannot set that up here."))
    });
    await runMessengerGeminiTurn(WA_ARGS, deps);
    expect(scheduleText).not.toHaveBeenCalled();
    expect(deps.executeTool).not.toHaveBeenCalled();
    const second = vi.mocked(deps.chatStep).mock.calls[1][0];
    expect(second.contents[2]).toEqual({
      role: "user",
      parts: [
        {
          functionResponse: {
            name: "schedule_text",
            response: { result: { ok: false, detail: "tool_disabled" } }
          }
        }
      ]
    });
  });

  it("saves a new offer and books with the thread plus that offer", async () => {
    const saved: unknown[] = [];
    const deps = makeDeps({
      loadSlotEvents: vi.fn(async () => []),
      saveSlotEvents: vi.fn(async (_businessId, _conversationId, events) => {
        saved.push(events);
        return true;
      }),
      chatStep: vi
        .fn()
        .mockResolvedValueOnce(toolStep("webchat_calendar_find_slots", {}))
        .mockResolvedValueOnce(toolStep("webchat_calendar_book_appointment", { startIso: "2026-07-16T17:00:00.000Z" }))
        .mockResolvedValueOnce(textStep("Booked.")),
      executeTool: vi.fn(async (_businessId, name: string) =>
        String(name).endsWith("calendar_find_slots")
          ? {
              ok: true,
              data: { slots: [{ startIso: "2026-07-16T17:00:00.000Z", endIso: "2026-07-16T17:30:00.000Z" }] }
            }
          : { ok: true, data: { eventId: "e" } }
      )
    });
    const res = await runMessengerGeminiTurn(ARGS, deps);
    expect(res.reply).toBe("Booked.");
    const book = vi.mocked(deps.executeTool).mock.calls.find((call) =>
      String(call[1]).endsWith("calendar_book_appointment")
    );
    const guard = book?.[3] as { slotGuard: { events: Array<{ kind: string; text?: string }> } };
    expect(guard.slotGuard.events.some((event) => event.kind === "offer")).toBe(true);
    expect(guard.slotGuard.events.some((event) => event.kind === "caller" && event.text?.includes("Standard"))).toBe(true);
    expect(saved.length).toBeGreaterThan(0);

    const flaky = makeDeps({
      loadSlotEvents: vi.fn(async () => { throw "missing"; }),
      saveSlotEvents: vi.fn(async () => { throw new Error("full"); }),
      chatStep: vi
        .fn()
        .mockResolvedValueOnce(
          toolStep("webchat_calendar_find_slots", {})
        )
        .mockResolvedValueOnce(textStep("Still here.")),
      executeTool: vi.fn(async () => ({
        ok: false,
        detail: "slot_unavailable",
        data: { slots: [{ startIso: "2026-07-16T18:00:00.000Z", endIso: "2026-07-16T18:30:00.000Z" }] }
      }))
    });
    const res2 = await runMessengerGeminiTurn(ARGS, flaky);
    expect(res2.reply).toBe("Still here.");
    const other = makeDeps({
      loadSlotEvents: vi.fn(async () => { throw new Error("missing"); }),
      saveSlotEvents: vi.fn(async () => { throw "full"; }),
      chatStep: vi
        .fn()
        .mockResolvedValueOnce(toolStep("webchat_calendar_find_slots", {}))
        .mockResolvedValueOnce(textStep("Still here.")),
      executeTool: vi.fn(async () => ({
        ok: false,
        detail: "slot_unavailable",
        data: { slots: [{ startIso: "2026-07-16T19:00:00.000Z", endIso: "2026-07-16T19:30:00.000Z" }] }
      }))
    });
    expect((await runMessengerGeminiTurn(ARGS, other)).reply).toBe("Still here.");
  });
});
