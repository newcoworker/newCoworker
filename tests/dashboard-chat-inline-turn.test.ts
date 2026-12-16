/**
 * Inline dashboard-chat turn engine
 * (src/lib/dashboard-chat/inline-turn.ts): attachment rendering, the model
 * ↔ tool loop (create_aiflow / create_agent drafts / business_knowledge_lookup),
 * the 404 model fallback, metering, and every failure classification.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/billing/ai-spend-meter", () => ({ meterGeminiSpendForBusiness: vi.fn() }));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));
// The turn classifies the owner's ask before its first model step, and the
// classifier's default generator is a real Gemini call. These tests fake a
// GOOGLE_API_KEY, so without this the suite would attempt a live request per
// turn. Rejecting exercises the classifier's fail-open path, which resolves
// to UNKNOWN_ASK and therefore to the engine's pre-classifier behavior: what
// every assertion in this file was written against. The escalated path has
// its own coverage in dashboard-chat-ask-classifier.test.ts and
// dashboard-chat-investigating-turn.test.ts.
vi.mock("@/lib/gemini-generate-content", () => ({
  geminiGenerateTextDetailed: vi.fn(async () => {
    throw new Error("no network in unit tests");
  })
}));
vi.mock("@/lib/db/system-logs", () => ({
  recordSystemLog: vi.fn(async () => undefined)
}));
vi.mock("@/lib/dashboard-chat/known-claim-phones", () => ({
  resolveKnownClaimPhones: vi.fn(async () => [])
}));
vi.mock("@/lib/owner-approvals/apply-reply", () => ({
  answerOwnerApprovalReply: vi.fn(async () => "Approved: email to Eli")
}));

import { meterGeminiSpendForBusiness } from "@/lib/billing/ai-spend-meter";
import { logger } from "@/lib/logger";
import { recordSystemLog } from "@/lib/db/system-logs";
import { resolveKnownClaimPhones } from "@/lib/dashboard-chat/known-claim-phones";
import type { GeminiChatStepParams, GeminiChatStepResult } from "@/lib/gemini-chat";
import {
  CHAT_ATTACHMENT_MAX_TEXT_CHARS,
  buildAttachmentParts,
  runInlineChatTurn,
  type InlineTurnAttachment
} from "@/lib/dashboard-chat/inline-turn";
import { ownerMessageAsksToBookOrConfirmSlot } from "@/lib/dashboard-chat/booking-ask";
import { describeAiFlowDraft } from "@/lib/dashboard-chat/draft-summary";
import type { AiFlowDefinition } from "@/lib/ai-flows/schema";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import { DASHBOARD_CHAT_TURN_BUDGET_MS } from "@/lib/dashboard-chat/inline-background";
import { answerOwnerApprovalReply } from "@/lib/owner-approvals/apply-reply";

const BIZ = "11111111-1111-4111-8111-111111111111";
const meter = vi.mocked(meterGeminiSpendForBusiness);

const VALID_DEFINITION: AiFlowDefinition = parseAiFlowDefinition({
  version: 1,
  trigger: { channel: "manual" },
  steps: [{ id: "s1", type: "notify_owner", message: "hi" }]
});

const ENV_KEYS = ["GOOGLE_API_KEY", "GEMINI_API_KEY", "DASHBOARD_CHAT_MODEL"] as const;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  process.env.GOOGLE_API_KEY = "test-key";
  delete process.env.GEMINI_API_KEY;
  delete process.env.DASHBOARD_CHAT_MODEL;
  meter.mockResolvedValue(undefined);
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

function textStep(text: string): GeminiChatStepResult {
  return {
    text,
    functionCalls: [],
    modelContent: { role: "model", parts: [{ text }] },
    usage: { promptTokens: 100, outputTokens: 20 }
  };
}

function toolStep(name: string, args: Record<string, unknown>): GeminiChatStepResult {
  return {
    text: null,
    functionCalls: [{ name, args }],
    modelContent: { role: "model", parts: [{ functionCall: { name, args } }] },
    usage: { promptTokens: 100, outputTokens: 10 }
  };
}

function baseArgs(overrides: Partial<Parameters<typeof runInlineChatTurn>[0]> = {}) {
  return {
    businessId: BIZ,
    systemInstruction: "OWNER MODE",
    userMessage: "[Dashboard] hello",
    ...overrides
  };
}

describe("owner approval replies", () => {
  it("answers yes before the model, and leaves other messages alone", async () => {
    const chatStep = vi.fn(async () => textStep("model"));
    const answered = await runInlineChatTurn(
      baseArgs({ userMessage: "[Dashboard] yes", answerApprovals: true }), // pragma: allowlist secret
      { chatStep }
    );
    expect(answered).toEqual({ ok: true, content: "Approved: email to Eli", drafts: [] }); // pragma: allowlist secret
    expect(chatStep).not.toHaveBeenCalled();
    expect(answerOwnerApprovalReply).toHaveBeenCalled();

    const injected = vi.fn(async () => null);
    const passed = await runInlineChatTurn(
      baseArgs({ userMessage: "[Dashboard] yes", answerApprovals: true }), // pragma: allowlist secret
      { chatStep, answerOwnerApproval: injected }
    );
    expect(injected).toHaveBeenCalled();
    expect(passed).toMatchObject({ ok: true, content: "model" }); // pragma: allowlist secret

    const held = await runInlineChatTurn(
      baseArgs({ userMessage: "[Dashboard] hello there", answerApprovals: true }), // pragma: allowlist secret
      { chatStep, answerOwnerApproval: vi.fn(async () => "should not run") }
    );
    expect(held).toMatchObject({ ok: true, content: "model" }); // pragma: allowlist secret
  });
});

describe("buildAttachmentParts", () => {
  it("inlines text formats (NUL-stripped, clipped) with the filename", () => {
    const att: InlineTurnAttachment = {
      filename: "notes.txt",
      mimeType: "text/plain",
      data: Buffer.from("\u0000" + "z".repeat(CHAT_ATTACHMENT_MAX_TEXT_CHARS + 100))
    };
    const { textBlock, inlinePart } = buildAttachmentParts(att);
    expect(textBlock).toContain('Attached file "notes.txt"');
    expect(textBlock).not.toContain("\u0000");
    expect(textBlock!.length).toBeLessThan(CHAT_ATTACHMENT_MAX_TEXT_CHARS + 200);
    expect(inlinePart).toBeNull();
  });

  it("converts VTT transcripts to speaker lines inline, NEVER as a PDF part", () => {
    const att: InlineTurnAttachment = {
      filename: "meeting.vtt",
      mimeType: "text/vtt",
      data: Buffer.from(
        "WEBVTT\n\n1\n00:00:01.000 --> 00:00:04.000\nDania: The premium is $1,240 per year."
      )
    };
    const { textBlock, inlinePart } = buildAttachmentParts(att);
    expect(textBlock).toContain("Dania: The premium is $1,240 per year.");
    expect(textBlock).not.toContain("-->");
    expect(inlinePart).toBeNull();
  });

  it("rides PDFs along as inlineData", () => {
    const att: InlineTurnAttachment = {
      filename: "menu.pdf",
      mimeType: "application/pdf",
      data: Buffer.from("%PDF")
    };
    const { textBlock, inlinePart } = buildAttachmentParts(att);
    expect(textBlock).toContain('The file "menu.pdf" is attached.');
    expect(inlinePart).toEqual({
      inlineData: { mimeType: "application/pdf", data: Buffer.from("%PDF").toString("base64") }
    });
  });
});

describe("runInlineChatTurn, plain turns", () => {
  it("corrects an automation write the tool result does not back", async () => {
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) =>
      textStep("I updated the automation wording.")
    );
    const res = await runInlineChatTurn(
      baseArgs({ coworkerDid: "+14805550116" }),
      { chatStep }
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.content).toContain("did not change an automation");
    expect(res.content).toContain("I updated the automation wording.");
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        source: "dashboard_chat",
        level: "info",
        event: "chat_claim_correction",
        payload: { kind: "automation_write", business_id: BIZ }
      })
    );
  });

  it("does not correct a test-number line that names this turn's text recipient", async () => {
    const runActionTool = vi.fn(async () => ({ ok: true, sentBody: "See you then." }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(
        toolStep("send_sms", { toE164: "+19709480263", body: "See you then." })
      )
      .mockResolvedValueOnce(textStep("To test the coworker, call +19709480263."));
    const res = await runInlineChatTurn(
      baseArgs({
        coworkerDid: "+14805550116",
        actionToolGates: {
          send_sms: true,
          send_whatsapp: false,
          schedule_text: false,
          calendar_find_slots: false,
          calendar_search_events: false,
          calendar_book_appointment: false,
          calendar_reschedule_appointment: false,
          calendar_cancel_appointment: false,
          calendar_join_waitlist: false,
          list_aiflows: false,
          run_aiflow: false,
          edit_aiflow: false,
          undo_aiflow_edit: false,
          generate_image: false,
          update_notification_preferences: false,
          flag_contact_spam: false,
          set_contact_reply_mode: false,
          claim_lead: false,
          manage_employee: false,
          custom_table_list: false,
          custom_table_find_rows: false,
          custom_table_history: false,
          custom_table_add_row: false,
          custom_table_update_row: false,
          custom_table_delete_row: false,
          custom_table_undo: false,
          custom_table_create: false,
          custom_table_update_schema: false,
          custom_table_delete: false,
          custom_table_restore: false,
          resolve_knowledge_conflict: false
        }
      }),
      { chatStep, runActionTool }
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.content).not.toContain("Correction:");
    expect(resolveKnownClaimPhones).toHaveBeenCalledWith(BIZ, ["+19709480263"]);
  });

  it("corrects a test call to an unknown number and logs the correction", async () => {
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) =>
      textStep("To test the coworker, call +16125550100.")
    );
    const res = await runInlineChatTurn(baseArgs({ coworkerDid: "+14805550116" }), { chatStep });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.content).toContain("call +14805550116");
    expect(res.content).toContain("Do not use +16125550100");
    expect(resolveKnownClaimPhones).toHaveBeenCalledWith(BIZ, ["+16125550100"]);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "chat_claim_correction",
        payload: { kind: "test_number", business_id: BIZ }
      })
    );
  });

  it("skips the correction when the injected lookup says the number is a contact", async () => {
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) =>
      textStep("To test the coworker, call +16125550100.")
    );
    const resolveKnownPhones = vi.fn(async () => ["+16125550100"]);
    const res = await runInlineChatTurn(baseArgs({ coworkerDid: "+14805550116" }), {
      chatStep,
      resolveKnownPhones
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.content).not.toContain("Correction:");
    expect(resolveKnownPhones).toHaveBeenCalledWith(BIZ, ["+16125550100"]);
    expect(resolveKnownClaimPhones).not.toHaveBeenCalled();
  });

  it("still corrects when the stored-phone lookup fails", async () => {
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) =>
      textStep("To test the coworker, call +16125550100.")
    );
    const res = await runInlineChatTurn(baseArgs({ coworkerDid: "+14805550116" }), {
      chatStep,
      resolveKnownPhones: async () => {
        throw new Error("contacts down");
      }
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.content).toContain("Do not use +16125550100");
    expect(logger.warn).toHaveBeenCalledWith(
      "dashboard-chat known phone lookup failed",
      expect.objectContaining({ businessId: BIZ, error: "contacts down" })
    );
  });

  it("logs a non-Error lookup failure the same way", async () => {
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) =>
      textStep("To test the coworker, call +16125550100.")
    );
    const res = await runInlineChatTurn(baseArgs({ coworkerDid: "+14805550116" }), {
      chatStep,
      resolveKnownPhones: async () => {
        throw "contacts down";
      }
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.content).toContain("Do not use +16125550100");
    expect(logger.warn).toHaveBeenCalledWith(
      "dashboard-chat known phone lookup failed",
      expect.objectContaining({ error: "contacts down" })
    );
  });

  it("returns the model text and meters the step", async () => {
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) => textStep("Hello owner"));
    const res = await runInlineChatTurn(baseArgs(), { chatStep });
    expect(res).toEqual({ ok: true, content: "Hello owner", drafts: [] });
    expect(chatStep).toHaveBeenCalledTimes(1);
    expect(chatStep.mock.calls[0][0].contents[0].parts).toEqual([{ text: "[Dashboard] hello" }]);
    expect(meter).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: BIZ, surface: "dashboard_chat" })
    );
  });

  it("tags spend with the caller's surface and streams final-step text once", async () => {
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) => textStep("Streamed answer"));
    const deltas: string[] = [];
    const res = await runInlineChatTurn(
      { ...baseArgs(), spendSurface: "slack_chat", onTextDelta: (t) => deltas.push(t) },
      { chatStep }
    );
    expect(res).toMatchObject({ ok: true, content: "Streamed answer" });
    expect(deltas).toEqual(["Streamed answer"]);
    expect(meter).toHaveBeenCalledWith(expect.objectContaining({ surface: "slack_chat" }));
  });

  it("never streams interim text that a tool step will supersede", async () => {
    const deltas: string[] = [];
    const chatStep = vi
      .fn(async (_p: GeminiChatStepParams) => textStep("final answer"))
      .mockImplementationOnce(async (_p: GeminiChatStepParams) => ({
        ...textStep("interim narration"),
        functionCalls: [{ name: "business_knowledge_lookup", args: { query: "hours" } }],
        modelContent: { role: "model", parts: [{ text: "interim narration" }] }
      }));
    const res = await runInlineChatTurn(
      { ...baseArgs(), knowledgeToolEnabled: true, onTextDelta: (t) => deltas.push(t) },
      { chatStep, lookupKnowledge: vi.fn(async () => ({ ok: true, answer: "9-5" })) as never }
    );
    expect(res).toMatchObject({ ok: true });
    expect(deltas).toEqual(["final answer"]);
  });

  it("a throwing onTextDelta never takes the turn down", async () => {
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) => textStep("Still fine"));
    const res = await runInlineChatTurn(
      {
        ...baseArgs(),
        onTextDelta: () => {
          throw new Error("stream broke");
        }
      },
      { chatStep }
    );
    expect(res).toMatchObject({ ok: true, content: "Still fine" });
  });

  it("defaults to a model that exists on the Gemini API (gemini-3.8-flash)", async () => {
    // Regression pin: the launch default was gemini-3.1-flash, an id that
    // does not exist on the API, every inline turn 404'd, silently
    // demoting text turns to the worker and hard-failing attachment turns.
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) => textStep("ok"));
    await runInlineChatTurn(baseArgs(), { chatStep });
    expect(chatStep.mock.calls[0][0].model).toBe("gemini-3.8-flash");
    // Gemini 3: thinking constrained to "low" so dynamic reasoning can't
    // eat the 4000-token cap on tool-loop turns.
    expect(chatStep.mock.calls[0][0].thinkingLevel).toBe("low");
  });

  it("still names thinkingLevel for a 2.5 override (the client maps it to a budget)", async () => {
    process.env.DASHBOARD_CHAT_MODEL = "gemini-2.5-flash";
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) => textStep("ok"));
    await runInlineChatTurn(baseArgs(), { chatStep });
    expect(chatStep.mock.calls[0][0].model).toBe("gemini-2.5-flash");
    expect(chatStep.mock.calls[0][0].thinkingLevel).toBe("low");
  });

  it("declares the knowledge tool by default and omits it when the toggle is off", async () => {
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) => textStep("ok"));
    await runInlineChatTurn(baseArgs(), { chatStep });
    const declared = chatStep.mock.calls[0][0].tools.map((t) => t.name);
    expect(declared).toContain("business_knowledge_lookup");

    const chatStep2 = vi.fn(async (_p: GeminiChatStepParams) => textStep("ok"));
    await runInlineChatTurn(baseArgs({ knowledgeToolEnabled: false }), { chatStep: chatStep2 });
    const declared2 = chatStep2.mock.calls[0][0].tools.map((t) => t.name);
    expect(declared2).not.toContain("business_knowledge_lookup");
    expect(declared2).toEqual(["create_aiflow", "create_agent"]);
  });

  it("degrades to the fallback model when the configured model 404s, and stays there", async () => {
    process.env.DASHBOARD_CHAT_MODEL = "gemini-9.9-retired";
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockRejectedValueOnce(new Error("gemini_http_404:not found"))
      .mockResolvedValueOnce(toolStep("create_agent", { name: "A", instructions: "B" }))
      .mockResolvedValueOnce(textStep("Drafted."));
    const res = await runInlineChatTurn(baseArgs(), { chatStep });
    expect(res).toMatchObject({ ok: true, content: "Drafted." });
    expect(chatStep.mock.calls.map((c) => c[0].model)).toEqual([
      "gemini-9.9-retired",
      "gemini-3.5-flash-lite",
      // Later steps of the SAME turn keep the fallback, no re-404 per step.
      "gemini-3.5-flash-lite"
    ]);
    // Metering reflects the model that actually answered.
    expect(meter.mock.calls[0][0]).toMatchObject({ model: "gemini-3.5-flash-lite" });
  });

  it("does NOT retry when the fallback model itself 404s", async () => {
    process.env.DASHBOARD_CHAT_MODEL = "gemini-3.5-flash-lite";
    const chatStep = vi.fn(async () => {
      throw new Error("gemini_http_404:gone");
    });
    const res = await runInlineChatTurn(baseArgs(), { chatStep });
    expect(res).toEqual({ ok: false, error: "model_failed", detail: "gemini_http_404:gone" });
    expect(chatStep).toHaveBeenCalledTimes(1);
  });

  it("attaches text and PDF parts to the user turn", async () => {
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) => textStep("Read it"));
    await runInlineChatTurn(
      baseArgs({
        attachment: { filename: "a.csv", mimeType: "text/csv", data: Buffer.from("a,b") }
      }),
      { chatStep }
    );
    const parts = chatStep.mock.calls[0][0].contents[0].parts;
    expect(parts).toHaveLength(2);
    expect(parts[1].text).toContain("a,b");

    const chatStep2 = vi.fn(async (_p: GeminiChatStepParams) => textStep("Read it"));
    await runInlineChatTurn(
      baseArgs({
        attachment: { filename: "a.pdf", mimeType: "application/pdf", data: Buffer.from("%PDF") }
      }),
      { chatStep: chatStep2 }
    );
    expect(chatStep2.mock.calls[0][0].contents[0].parts).toHaveLength(3);
  });

  it("fails without an API key", async () => {
    delete process.env.GOOGLE_API_KEY;
    const res = await runInlineChatTurn(baseArgs(), { chatStep: vi.fn() });
    expect(res).toEqual({ ok: false, error: "model_failed", detail: "not_configured" });
  });

  it("accepts GEMINI_API_KEY and a configured model", async () => {
    delete process.env.GOOGLE_API_KEY;
    process.env.GEMINI_API_KEY = "alt";
    process.env.DASHBOARD_CHAT_MODEL = "gemini-custom";
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) => textStep("ok"));
    const res = await runInlineChatTurn(baseArgs(), { chatStep });
    expect(res.ok).toBe(true);
    expect(chatStep.mock.calls[0][0]).toMatchObject({ apiKey: "alt", model: "gemini-custom" });
  });

  it("classifies a thrown model step as model_failed", async () => {
    const chatStep = vi.fn(async () => {
      throw new Error("gemini_http_500:boom");
    });
    const res = await runInlineChatTurn(baseArgs(), { chatStep });
    expect(res).toEqual({ ok: false, error: "model_failed", detail: "gemini_http_500:boom" });
    expect(meter).not.toHaveBeenCalled();
  });

  it("tolerates a non-Error throw", async () => {
    const chatStep = vi.fn(async () => {
      throw "string failure";
    });
    const res = await runInlineChatTurn(baseArgs(), { chatStep });
    expect(res).toEqual({ ok: false, error: "model_failed", detail: "string failure" });
  });

  it("classifies an empty candidate (no text, no calls) as empty", async () => {
    const chatStep = vi.fn(
      async (): Promise<GeminiChatStepResult> => ({
        text: null,
        functionCalls: [],
        modelContent: null,
        usage: null
      })
    );
    const res = await runInlineChatTurn(baseArgs(), { chatStep });
    expect(res).toEqual({ ok: false, error: "empty" });
  });
});

describe("runInlineChatTurn, creation tools", () => {
  it("create_aiflow: compiles, collects the draft, and hands the wrap-up text back", async () => {
    const compileFlow = vi.fn(async () => ({
      ok: true as const,
      definition: VALID_DEFINITION,
      warnings: ["check step 2"]
    }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("create_aiflow", { description: "text every new lead" }))
      .mockResolvedValueOnce(textStep("Drafted! Open it in the builder."));
    const res = await runInlineChatTurn(baseArgs(), { chatStep, compileFlow });
    expect(res).toEqual({
      ok: true,
      content:
        "Drafted! Open it in the builder.\n\nTrigger: Manual only (Run now button).\nSteps:\n1. Notify the owner: \"hi\"",
      drafts: [{ kind: "aiflow", definition: VALID_DEFINITION, warnings: ["check step 2"] }]
    });
    expect(compileFlow).toHaveBeenCalledWith({ businessId: BIZ, description: "text every new lead" });
    // The second model step received the functionResponse turn.
    const secondContents = chatStep.mock.calls[1][0].contents;
    expect(secondContents).toHaveLength(3);
    expect(secondContents[2].parts[0]).toMatchObject({
      functionResponse: { name: "create_aiflow" }
    });
  });

  it("create_aiflow: appends the draft summary once when the model wrap-up is non-empty", async () => {
    const compileFlow = vi.fn(async () => ({
      ok: true as const,
      definition: VALID_DEFINITION,
      warnings: [] as string[]
    }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("create_aiflow", { description: "text every new lead" }))
      .mockResolvedValueOnce(textStep("Drafted! Open it in the builder."));
    const res = await runInlineChatTurn(baseArgs(), { chatStep, compileFlow });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.content).toContain("Drafted! Open it in the builder.");
    expect(res.content).toContain("Trigger: Manual only (Run now button).");
    expect(res.content).toContain('1. Notify the owner: "hi"');
    expect(res.content.match(/Trigger: Manual only/g)).toHaveLength(1);
  });

  it("create_aiflow: does not repeat the summary when the model already stated it", async () => {
    const compileFlow = vi.fn(async () => ({
      ok: true as const,
      definition: VALID_DEFINITION,
      warnings: [] as string[]
    }));
    const summary = describeAiFlowDraft(VALID_DEFINITION);
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("create_aiflow", { description: "text every new lead" }))
      .mockResolvedValueOnce(textStep(`Drafted! Here it is:\n\n${summary}`));
    const res = await runInlineChatTurn(baseArgs(), { chatStep, compileFlow });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.content).toBe(`Drafted! Here it is:\n\n${summary}`);
    expect(res.content.match(/Trigger: Manual only/g)).toHaveLength(1);
  });

  it("create_aiflow: surfaces a compile failure into the tool response", async () => {
    const compileFlow = vi.fn(async () => ({
      ok: false as const,
      error: "invalid" as const,
      message: "needs a tweak",
      issues: ["broken"]
    }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("create_aiflow", { description: "do things" }))
      .mockResolvedValueOnce(textStep("That draft needs a tweak."));
    const res = await runInlineChatTurn(baseArgs(), { chatStep, compileFlow });
    expect(res).toMatchObject({ ok: true, drafts: [] });
    const fr = chatStep.mock.calls[1][0].contents[2].parts[0] as {
      functionResponse: { response: { result: { ok: boolean; message: string } } };
    };
    expect(fr.functionResponse.response.result).toEqual({ ok: false, message: "needs a tweak" });
  });

  it("create_aiflow: survives a NON-Error thrown compile too", async () => {
    const compileFlow = vi.fn(async () => {
      throw "compile blew up";
    });
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("create_aiflow", { description: "spec" }))
      .mockResolvedValueOnce(textStep("Couldn't draft it."));
    const res = await runInlineChatTurn(baseArgs(), { chatStep, compileFlow });
    expect(res).toMatchObject({ ok: true, drafts: [] });
  });

  it("create_agent: rejects non-string name/instructions args", async () => {
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("create_agent", { name: 123, instructions: { x: 1 } }))
      .mockResolvedValueOnce(textStep("Missing fields."));
    const res = await runInlineChatTurn(baseArgs(), { chatStep });
    expect(res).toMatchObject({ ok: true, drafts: [] });
    const fr = chatStep.mock.calls[1][0].contents[2].parts[0] as {
      functionResponse: { response: { result: { ok: boolean } } };
    };
    expect(fr.functionResponse.response.result.ok).toBe(false);
  });

  it("create_aiflow: rejects a missing description and survives a thrown compile", async () => {
    const compileFlow = vi.fn(async () => {
      throw new Error("gemini down");
    });
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce({
        text: null,
        functionCalls: [
          { name: "create_aiflow", args: {} },
          { name: "create_aiflow", args: { description: "spec" } }
        ],
        modelContent: { role: "model", parts: [{ text: "" }] },
        usage: null
      })
      .mockResolvedValueOnce(textStep("Couldn't draft it."));
    const res = await runInlineChatTurn(baseArgs(), { chatStep, compileFlow });
    expect(res).toMatchObject({ ok: true, drafts: [] });
    const responses = chatStep.mock.calls[1][0].contents[2].parts as Array<{
      functionResponse: { response: { result: { ok: boolean } } };
    }>;
    expect(responses[0].functionResponse.response.result.ok).toBe(false);
    expect(responses[1].functionResponse.response.result.ok).toBe(false);
  });

  it("create_agent: collects the draft (clipped, format-defaulted) and rejects missing fields", async () => {
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce({
        text: null,
        functionCalls: [
          {
            name: "create_agent",
            args: { name: "Summarizer", instructions: "Summarize.", output_format: "same_as_input" }
          },
          {
            name: "create_agent",
            args: { name: "Typesetter", instructions: "Make a PDF.", output_format: "pdf" }
          },
          { name: "create_agent", args: { name: "", instructions: "x" } },
          { name: "mystery_tool", args: {} }
        ],
        modelContent: { role: "model", parts: [{ text: "" }] },
        usage: null
      })
      .mockResolvedValueOnce(textStep("Agent drafted."));
    const res = await runInlineChatTurn(baseArgs(), { chatStep });
    expect(res).toMatchObject({
      ok: true,
      content: "Agent drafted.",
      drafts: [
        {
          kind: "agent",
          name: "Summarizer",
          instructions: "Summarize.",
          outputFormat: "same_as_input"
        },
        {
          kind: "agent",
          name: "Typesetter",
          instructions: "Make a PDF.",
          outputFormat: "pdf"
        }
      ]
    });
    const responses = chatStep.mock.calls[1][0].contents[2].parts as Array<{
      functionResponse: { name: string; response: { result: { ok: boolean; message?: string } } };
    }>;
    expect(responses[2].functionResponse.response.result.ok).toBe(false);
    expect(responses[3].functionResponse.response.result).toMatchObject({
      ok: false,
      message: "unknown tool: mystery_tool"
    });
  });

  it("falls back to a stock line when a draft exists but the wrap-up step was silent", async () => {
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(
        toolStep("create_agent", { name: "A", instructions: "B" })
      )
      .mockResolvedValueOnce({
        text: null,
        functionCalls: [],
        modelContent: null,
        usage: null
      });
    const res = await runInlineChatTurn(baseArgs(), { chatStep });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.content).toContain("prepared a draft");
      expect(res.drafts).toHaveLength(1);
    }
  });

  it("keeps accumulated drafts when a LATER model step fails (compile spend is real)", async () => {
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("create_agent", { name: "A", instructions: "B" }))
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const res = await runInlineChatTurn(baseArgs(), { chatStep });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.drafts).toHaveLength(1);
      expect(res.content).toContain("prepared a draft");
    }
  });

  it("bounds the tool loop at MAX_TOOL_STEPS", async () => {
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) =>
      toolStep("create_agent", { name: "A", instructions: "B" })
    );
    const res = await runInlineChatTurn(baseArgs(), { chatStep });
    // Four tool steps, then one text-only summary retry. The retry has no tools.
    expect(chatStep).toHaveBeenCalledTimes(5);
    expect(chatStep.mock.calls[4][0].tools).toEqual([]);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.drafts).toHaveLength(4);
  });
});

describe("runInlineChatTurn, business_knowledge_lookup", () => {
  function knowledgeResponseOf(chatStep: ReturnType<typeof vi.fn>): unknown {
    const fr = chatStep.mock.calls[1][0].contents[2].parts[0] as {
      functionResponse: { name: string; response: { result: unknown } };
    };
    expect(fr.functionResponse.name).toBe("business_knowledge_lookup");
    return fr.functionResponse.response.result;
  }

  it("answers from the knowledge core (staff audience, clipped question)", async () => {
    const lookupKnowledge = vi.fn(async () => ({
      ok: true as const,
      data: { answer: "Renewals: we reach out 60 days before the term ends." }
    }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(
        toolStep("business_knowledge_lookup", { question: "  What is our renewal process?  " })
      )
      .mockResolvedValueOnce(textStep("Per your knowledge base: 60 days before term end."));
    const res = await runInlineChatTurn(baseArgs(), { chatStep, lookupKnowledge });
    expect(res).toMatchObject({
      ok: true,
      content: "Per your knowledge base: 60 days before term end."
    });
    expect(lookupKnowledge).toHaveBeenCalledWith(BIZ, "What is our renewal process?", {
      audience: "staff"
    });
    expect(knowledgeResponseOf(chatStep)).toEqual({
      ok: true,
      answer: "Renewals: we reach out 60 days before the term ends."
    });
  });

  it("returns an honest do-not-invent message when the lookup reports failure", async () => {
    // Both failure shapes: ok:false, and the defensive ok:true-with-no-data.
    for (const result of [
      { ok: false as const, detail: "timeout" },
      { ok: true as const }
    ]) {
      vi.clearAllMocks();
      meter.mockResolvedValue(undefined);
      const lookupKnowledge = vi.fn(async () => result);
      const chatStep = vi
        .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
        .mockResolvedValueOnce(toolStep("business_knowledge_lookup", { question: "hours?" }))
        .mockResolvedValueOnce(textStep("I couldn't check the knowledge base just now."));
      const res = await runInlineChatTurn(baseArgs(), { chatStep, lookupKnowledge });
      expect(res.ok).toBe(true);
      expect(knowledgeResponseOf(chatStep)).toMatchObject({
        ok: false,
        message: expect.stringContaining("do NOT invent")
      });
    }
  });

  it("survives a thrown lookup (Error and non-Error alike)", async () => {
    for (const thrown of [new Error("db down"), "string blast"]) {
      vi.clearAllMocks();
      meter.mockResolvedValue(undefined);
      const lookupKnowledge = vi.fn(async () => {
        throw thrown;
      });
      const chatStep = vi
        .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
        .mockResolvedValueOnce(toolStep("business_knowledge_lookup", { question: "hours?" }))
        .mockResolvedValueOnce(textStep("Couldn't check right now."));
      const res = await runInlineChatTurn(baseArgs(), { chatStep, lookupKnowledge });
      expect(res.ok).toBe(true);
      expect(knowledgeResponseOf(chatStep)).toMatchObject({ ok: false });
    }
  });

  it("rejects a missing/non-string question without calling the core", async () => {
    const lookupKnowledge = vi.fn();
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("business_knowledge_lookup", { question: 42 }))
      .mockResolvedValueOnce(textStep("What would you like to know?"));
    const res = await runInlineChatTurn(baseArgs(), { chatStep, lookupKnowledge });
    expect(res.ok).toBe(true);
    expect(lookupKnowledge).not.toHaveBeenCalled();
    expect(knowledgeResponseOf(chatStep)).toEqual({ ok: false, message: "question is required" });
  });
});

describe("runInlineChatTurn, action tools (send_sms + calendar)", () => {
  const ALL_ON = {
    send_sms: true,
    send_whatsapp: false,
    // Off here on purpose, like the custom-table block below: this suite
    // pins the send_sms + calendar declared order; schedule_text has its own
    // declaration/executor coverage in dashboard-chat-action-tools.test.ts.
    schedule_text: false,
    calendar_find_slots: true,
    calendar_search_events: true,
    calendar_book_appointment: true,
    calendar_reschedule_appointment: true,
    calendar_cancel_appointment: true,
    calendar_join_waitlist: true,
    list_aiflows: true,
    run_aiflow: true,
    edit_aiflow: true,
    undo_aiflow_edit: true,
    generate_image: true,
    update_notification_preferences: true,
    flag_contact_spam: true,
    set_contact_reply_mode: true,
    claim_lead: true,
    manage_employee: true,
    // Off here on purpose: this suite pins the DECLARED tool order for the
    // send_sms + calendar surface, and the custom-table tools have their own
    // coverage. Spelled out rather than spread from the name list so a new
    // tool shows up as a compile error here, not as a silently reordered
    // expectation.
    custom_table_list: false,
    custom_table_find_rows: false,
    custom_table_history: false,
    custom_table_add_row: false,
    custom_table_update_row: false,
    custom_table_delete_row: false,
    custom_table_undo: false,
    custom_table_create: false,
    custom_table_update_schema: false,
    custom_table_delete: false,
    custom_table_restore: false,
    resolve_knowledge_conflict: false
  };

  it("declares gated action tools alongside the creation tools", async () => {
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) => textStep("ok"));
    await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), { chatStep });
    const declared = chatStep.mock.calls[0][0].tools.map((t) => t.name);
    expect(declared).toEqual([
      "create_aiflow",
      "create_agent",
      "business_knowledge_lookup",
      "send_sms",
      "calendar_find_slots",
      "calendar_search_events",
      "calendar_book_appointment",
      "calendar_reschedule_appointment",
      "calendar_cancel_appointment",
      "calendar_join_waitlist",
      "list_aiflows",
      "run_aiflow",
      "edit_aiflow",
      "undo_aiflow_edit",
      "generate_image",
      "update_notification_preferences",
      "flag_contact_spam",
      "set_contact_reply_mode",
      "claim_lead",
      "manage_employee"
    ]);
    const search = chatStep.mock.calls[0][0].tools.find((t) => t.name === "calendar_search_events");
    expect(search?.description).toMatch(/not only the primary calendar/);
    expect(search?.description).toMatch(/phone number/);
  });

  it("tells a customer channel to pass an email and leave other guests off", async () => {
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) => textStep("ok"));
    await runInlineChatTurn(
      baseArgs({ actionToolGates: ALL_ON, calendarSearchAudience: "customer" }),
      { chatStep }
    );
    const search = chatStep.mock.calls[0][0].tools.find((t) => t.name === "calendar_search_events");
    expect(search?.description).toMatch(/Pass their email, phone, or name/);
    expect(search?.description).toMatch(/Other people on the event are left off/);
  });

  it("passes the surface's flow-edit provenance to every action tool call", async () => {
    const runActionTool = vi.fn(
      async (_biz: string, _call: unknown, _deps?: Record<string, unknown>) => ({ ok: true })
    );
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("edit_aiflow", { flow: "f", instructions: "i" }))
      .mockResolvedValueOnce(textStep("done"));
    await runInlineChatTurn(
      baseArgs({
        actionToolGates: ALL_ON,
        flowEditSource: "ai_edit_sms",
        flowEditActor: "+15555550100", // pragma: allowlist secret
        calendarSearchAudience: "customer"
      }),
      { chatStep, runActionTool }
    );
    expect(runActionTool.mock.calls[0][2]).toMatchObject({
      flowEditSource: "ai_edit_sms",
      flowEditActor: "+15555550100", // pragma: allowlist secret
      calendarSearchAudience: "customer"
    });
  });

  it("changes at most ONE automation per turn, and says why it stopped", async () => {
    // A turn can make several tool calls, so one message could otherwise
    // rewrite three automations before anyone read a word of it.
    const runActionTool = vi.fn(
      async (_biz: string, _call: unknown, _deps?: Record<string, unknown>) => ({
        ok: true,
        flowId: "flow-1",
        flowName: "Lead follow-up"
      })
    );
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(
        toolStep("edit_aiflow", { flow: "A", instructions: "i", confirmationToken: "t1" })
      )
      .mockResolvedValueOnce(
        toolStep("edit_aiflow", { flow: "B", instructions: "i", confirmationToken: "t2" })
      )
      .mockResolvedValueOnce(textStep("done"));
    const res = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep,
      runActionTool
    });
    expect(res.ok).toBe(true);
    // The second apply never reached the executor at all.
    expect(runActionTool).toHaveBeenCalledTimes(1);
    // Find the refusal wherever it landed in the replayed contents.
    const serialized = JSON.stringify(chatStep.mock.calls[2][0].contents);
    expect(serialized).toContain("One automation per message");
  });

  it("an undo counts against the same per-turn cap as an edit", async () => {
    const runActionTool = vi.fn(
      async (_biz: string, _call: unknown, _deps?: Record<string, unknown>) => ({
        ok: true,
        flowId: "flow-1",
        flowName: "Lead follow-up"
      })
    );
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(
        toolStep("edit_aiflow", { flow: "A", instructions: "i", confirmationToken: "t1" })
      )
      .mockResolvedValueOnce(toolStep("undo_aiflow_edit", { flow: "B" }))
      .mockResolvedValueOnce(textStep("done"));
    await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), { chatStep, runActionTool });
    expect(runActionTool).toHaveBeenCalledTimes(1);
  });

  it("STAGING is not capped: describing a second change writes nothing", async () => {
    // Only calls that commit count. A staging call has no confirmationToken.
    const runActionTool = vi.fn(
      async (_biz: string, _call: unknown, _deps?: Record<string, unknown>) => ({
        ok: true,
        staged: true,
        confirmationToken: "t",
        flowId: "flow-1"
      })
    );
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("edit_aiflow", { flow: "A", instructions: "i" }))
      .mockResolvedValueOnce(toolStep("edit_aiflow", { flow: "B", instructions: "i" }))
      .mockResolvedValueOnce(textStep("done"));
    await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), { chatStep, runActionTool });
    expect(runActionTool).toHaveBeenCalledTimes(2);
  });

  it("a REFUSED change does not spend the turn's one slot", async () => {
    const runActionTool = vi
      .fn<
        (
          biz: string,
          call: unknown,
          deps?: Record<string, unknown>
        ) => Promise<Record<string, unknown>>
      >()
      .mockResolvedValueOnce({ ok: false, message: "stale" })
      .mockResolvedValueOnce({ ok: true, flowId: "flow-1", flowName: "Lead follow-up" });
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(
        toolStep("edit_aiflow", { flow: "A", instructions: "i", confirmationToken: "t1" })
      )
      .mockResolvedValueOnce(
        toolStep("edit_aiflow", { flow: "A", instructions: "i", confirmationToken: "t2" })
      )
      .mockResolvedValueOnce(textStep("done"));
    await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), { chatStep, runActionTool });
    expect(runActionTool).toHaveBeenCalledTimes(2);
  });

  it("omits Settings-disabled action tools and declares none without gates", async () => {
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) => textStep("ok"));
    await runInlineChatTurn(
      baseArgs({ actionToolGates: { ...ALL_ON, send_sms: false } }),
      { chatStep }
    );
    const declared = chatStep.mock.calls[0][0].tools.map((t) => t.name);
    expect(declared).not.toContain("send_sms");
    expect(declared).toContain("calendar_find_slots");

    const chatStep2 = vi.fn(async (_p: GeminiChatStepParams) => textStep("ok"));
    await runInlineChatTurn(baseArgs(), { chatStep: chatStep2 });
    const declared2 = chatStep2.mock.calls[0][0].tools.map((t) => t.name);
    expect(declared2).toEqual(["create_aiflow", "create_agent", "business_knowledge_lookup"]);
  });

  it("dispatches a declared action tool call to the executor and feeds the result back", async () => {
    const runActionTool = vi.fn(async () => ({
      ok: true,
      messageId: "msg-9",
      sentBody: "This is a test message."
    }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(
        toolStep("send_sms", { toE164: "+15145550118", body: "This is a test message." })
      )
      .mockResolvedValueOnce(textStep("Sent: \"This is a test message.\""));
    const res = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep,
      runActionTool
    });
    expect(res).toMatchObject({ ok: true, content: 'Sent: "This is a test message."' });
    expect(runActionTool).toHaveBeenCalledWith(
      BIZ,
      {
        name: "send_sms",
        args: { toE164: "+15145550118", body: "This is a test message." }
      },
      // Flow-edit provenance rides the deps on EVERY call, so an edit made
      // in a turn is attributable without the model being asked who it is.
      {
        flowEditSource: "ai_edit",
        flowEditActor: null,
        flowEditSurfaceKind: "rich",
        calendarSearchAudience: "owner"
      }
    );
    const fr = chatStep.mock.calls[1][0].contents[2].parts[0] as {
      functionResponse: { name: string; response: { result: { messageId: string } } };
    };
    expect(fr.functionResponse.name).toBe("send_sms");
    expect(fr.functionResponse.response.result.messageId).toBe("msg-9");
  });

  it("never bounces to the worker after a side-effecting tool ran, wrap-up FAILURE degrades to an honest line", async () => {
    // Bugbot High (PR #668): an inline failure after send_sms already ran
    // would re-enqueue the turn on the worker, which re-answers the same
    // owner message and could text/book AGAIN.
    const runActionTool = vi.fn(async () => ({
      ok: true,
      messageId: "msg-1",
      toE164: "+15145550118",
      sentBody: "This is a test message."
    }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("send_sms", { toE164: "+15145550118", body: "hi" }))
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"))
      .mockRejectedValueOnce(new Error("retry died"));
    const res = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep,
      runActionTool
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      // The wrap-up failed, the text-only retry failed, and the reply is
      // built from the tool result. The old hiccup line is gone.
      expect(res.content).not.toContain("hiccup");
      expect(res.content).toContain('Text sent to +15145550118, "This is a test message."');
    }
    const retry = chatStep.mock.calls[2]?.[0];
    expect(retry?.tools).toEqual([]);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "owner_turn_summary_fallback",
        payload: expect.objectContaining({
          step: 1,
          error: expect.stringContaining("wrap-up died"),
          finish_reason: null
        })
      })
    );
  });

  it("never bounces to the worker after a side-effecting tool ran, an EMPTY wrap-up degrades too", async () => {
    const runActionTool = vi.fn(async () => ({ ok: true }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(
        toolStep("calendar_cancel_appointment", { attendeePhone: "+15145550118" })
      )
      .mockResolvedValueOnce({
        text: null,
        functionCalls: [],
        modelContent: null,
        usage: null,
        finishReason: "MAX_TOKENS"
      });
    const res = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep,
      runActionTool
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.content).not.toContain("hiccup");
      expect(res.content).toContain("The appointment was canceled.");
    }
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "owner_turn_summary_fallback",
        payload: expect.objectContaining({ error: "empty", finish_reason: "MAX_TOKENS" })
      })
    );
  });

  it("uses a text-only retry when the wrap-up is empty after a side effect", async () => {
    const runActionTool = vi.fn(async () => ({ ok: true }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("calendar_cancel_appointment", {}))
      .mockResolvedValueOnce({ text: null, functionCalls: [], modelContent: null, usage: null })
      .mockResolvedValueOnce({
        text: "Canceled the appointment.",
        functionCalls: [],
        modelContent: null,
        usage: { promptTokens: 10, outputTokens: 4 },
        finishReason: "STOP"
      });
    const res = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep,
      runActionTool
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.content).toBe("Canceled the appointment.");
    expect(chatStep.mock.calls[2][0].tools).toEqual([]);
    expect(chatStep.mock.calls[2][0].systemInstruction).toContain("never use an em dash");
    expect(meter).toHaveBeenCalled();
  });

  it("keeps a text-only retry that did not report token usage", async () => {
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("calendar_cancel_appointment", {}))
      .mockResolvedValueOnce({ text: null, functionCalls: [], modelContent: null, usage: null })
      .mockResolvedValueOnce({
        text: "Canceled it.",
        functionCalls: [],
        modelContent: null,
        usage: null
      });
    const res = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep,
      runActionTool: async () => ({ ok: true })
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.content).toBe("Canceled it.");
  });

  it("uses a plain assignment line when claim_lead returns no summary text", async () => {
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("claim_lead", { lead: "Prerana" }))
      .mockResolvedValueOnce({ text: null, functionCalls: [], modelContent: null, usage: null });
    const res = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep,
      runActionTool: async () => ({ ok: true, message: "  " })
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.content).toContain("The lead was assigned.");

    const named = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep: vi
        .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
        .mockResolvedValueOnce(toolStep("claim_lead", { lead: "Prerana" }))
        .mockResolvedValueOnce({ text: null, functionCalls: [], modelContent: null, usage: null }),
      runActionTool: async () => ({
        ok: true,
        message: "Prerana Mirchandani is now assigned to Dave Lane.",
        contactName: "Prerana Mirchandani",
        assigneeName: "Dave Lane",
        previousOwnerName: null
      })
    });
    expect(named.ok).toBe(true);
    if (named.ok) {
      expect(named.content).toContain("was unassigned before");
    }
  });

  it("records a non-Error summary retry failure", async () => {
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("send_sms", { toE164: "+15145550118", body: "hi" }))
      .mockResolvedValueOnce({ text: null, functionCalls: [], modelContent: null, usage: null })
      .mockRejectedValueOnce("retry down");
    const res = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep,
      runActionTool: async () => ({ ok: true, toE164: "+15145550118", sentBody: "hi" })
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.content).toContain("Text sent");
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "owner_turn_summary_fallback",
        payload: expect.objectContaining({ error: "retry down" })
      })
    );
  });

  it("builds an assignment sentence when the retry is also empty", async () => {
    const runActionTool = vi.fn(async () => ({
      ok: true,
      data: {
        contact_name: "Prerana Mirchandani",
        changes: [{ field: "owner", from: "unassigned", to: "Dave Lane" }]
      }
    }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(
        toolStep("update_contact", { phone: "+14805550100", name: "Prerana Mirchandani" })
      )
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const res = await runInlineChatTurn(
      baseArgs({
        actionToolGates: ALL_ON,
        extraTools: {
          declarations: [
            {
              name: "update_contact",
              description: "update",
              parameters: { type: "object", properties: {} }
            }
          ],
          execute: runActionTool,
          sideEffectNames: new Set(["update_contact"]),
          noteFor: () => "owner: unassigned -> Dave Lane."
        }
      }),
      { chatStep }
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.content).toBe(
        "Assigned Prerana Mirchandani to Dave Lane. Prerana Mirchandani was unassigned before."
      );
    }
  });

  it("ignores a retry that still asks for a tool", async () => {
    const runActionTool = vi.fn(async () => ({ ok: true, messageId: "m" }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("send_sms", { toE164: "+15145550118", body: "hi" }))
      .mockResolvedValueOnce({ text: null, functionCalls: [], modelContent: null, usage: null })
      .mockResolvedValueOnce({
        text: "I should text again",
        functionCalls: [{ name: "send_sms", args: {} }],
        modelContent: null,
        usage: null
      });
    const res = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep,
      runActionTool: async () => ({ ok: true, toE164: "+15145550118", sentBody: "hi" })
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.content).toContain("Text sent to");
  });

  it("routes a claim sentence to claim_lead and does not call the model", async () => {
    const claimLead = vi.fn(async () => ({
      ok: true,
      message: "Prerana Mirchandani is now assigned to Dave Lane."
    }));
    const chatStep = vi.fn();
    const res = await runInlineChatTurn(
      baseArgs({
        userMessage: "[SMS from owner] DAVID is claiming Prerana",
        claimCaller: { role: "owner", email: "amy@example.com", phoneE164: "+16025550100", name: "Amy" }
      }),
      {
        chatStep,
        claimLead,
        listClaimRoster: async () => [{ id: "dave", name: "Dave Lane", phone_e164: "+16025550101", active: true }]
      }
    );
    expect(chatStep).not.toHaveBeenCalled();
    expect(claimLead).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        lead: "Prerana",
        teammateName: "DAVID"
      })
    );
    expect(res).toEqual({
      ok: true,
      content: "Prerana Mirchandani is now assigned to Dave Lane.",
      drafts: []
    });
  });

  it("records Amy's Elfy Potter claim and the natural assignment wordings", async () => {
    const claimLead = vi.fn(async () => ({
      ok: true,
      message: "Elfy Potter is now assigned to Jason Lane."
    }));
    const chatStep = vi.fn();
    const roster = async () => [
      { id: "jason", name: "Jason Lane", phone_e164: "+16025550102", active: true }
    ];
    const caller = {
      role: "owner" as const,
      email: "amy@example.com",
      phoneE164: "+16025550100",
      name: "Amy"
    };
    for (const [userMessage, lead, teammateName] of [
      ["[SMS from owner] Jason is claiming the lead Elfy Potter", "Elfy Potter", "Jason"],
      ["assign Elfy to Jason", "Elfy", "Jason"],
      ["Jason is taking Elfy", "Elfy", "Jason"],
      ["Please assign the lead ELFY to Jason.", "ELFY", "Jason"]
    ] as const) {
      claimLead.mockClear();
      const res = await runInlineChatTurn(
        baseArgs({ userMessage, claimCaller: caller }),
        { chatStep, claimLead, listClaimRoster: roster }
      );
      expect(claimLead).toHaveBeenCalledWith(
        expect.objectContaining({ lead, teammateName, businessId: BIZ })
      );
      expect(res.ok).toBe(true);
    }
    expect(chatStep).not.toHaveBeenCalled();
  });

  it("resolves 'Jason's got this one' from the prior text, and asks when that text does not name one lead", async () => {
    const claimLead = vi.fn(async () => ({
      ok: true,
      message: "Elfy Potter is now assigned to Jason Lane."
    }));
    const chatStep = vi.fn();
    const roster = async () => [
      { id: "jason", name: "Jason Lane", phone_e164: "+16025550102", active: true }
    ];
    const caller = {
      role: "owner" as const,
      email: "amy@example.com",
      phoneE164: "+16025550100",
      name: "Amy"
    };
    const resolved = await runInlineChatTurn(
      baseArgs({
        userMessage: "Jason's got this one",
        claimCaller: caller,
        claimPriorTexts: [
          'New text reply from Elfy Potter: "Today if possible"'
        ]
      }),
      { chatStep, claimLead, listClaimRoster: roster }
    );
    expect(chatStep).not.toHaveBeenCalled();
    expect(claimLead).toHaveBeenCalledWith(
      expect.objectContaining({ lead: "Elfy Potter", teammateName: "Jason" })
    );
    expect(resolved.ok).toBe(true);

    claimLead.mockClear();
    const omitted = await runInlineChatTurn(
      baseArgs({ userMessage: "Jason's got this one", claimCaller: caller }),
      { chatStep, claimLead, listClaimRoster: roster }
    );
    expect(omitted.ok).toBe(true);
    if (omitted.ok) expect(omitted.content).toContain("Which lead?");

    for (const claimPriorTexts of [
      [] as string[],
      ["Elfy Potter or Collin W are both waiting"]
    ]) {
      const asked = await runInlineChatTurn(
        baseArgs({
          userMessage: "Jason's got this one",
          claimCaller: caller,
          claimPriorTexts
        }),
        { chatStep, claimLead, listClaimRoster: roster }
      );
      expect(asked.ok).toBe(true);
      if (asked.ok) expect(asked.content).toContain("Which lead?");
    }
    expect(claimLead).not.toHaveBeenCalled();
    expect(chatStep).not.toHaveBeenCalled();
  });

  it("lets the model answer a 'got this one' sentence whose subject is not on the roster", async () => {
    const claimLead = vi.fn();
    const chatStep = vi.fn(async () => textStep("Tell me more about that."));
    const res = await runInlineChatTurn(
      baseArgs({
        userMessage: "Bob's got this one",
        claimCaller: {
          role: "owner",
          email: "amy@example.com",
          phoneE164: "+16025550100",
          name: "Amy"
        }
      }),
      {
        chatStep,
        claimLead,
        listClaimRoster: async () => [
          { id: "jason", name: "Jason Lane", phone_e164: "+16025550102", active: true }
        ]
      }
    );
    expect(claimLead).not.toHaveBeenCalled();
    expect(chatStep).toHaveBeenCalled();
    expect(res.ok).toBe(true);
  });

  it("answers honestly when the claim command throws", async () => {
    const chatStep = vi.fn();
    for (const failure of ["roster down", new Error("roster down")]) {
      const res = await runInlineChatTurn(
        baseArgs({
          userMessage: "I'm claiming Anthony R",
          claimCaller: { role: "staff", email: null, phoneE164: "+16025550100", name: "Dave" }
        }),
        {
          chatStep,
          claimLead: async () => {
            throw failure;
          }
        }
      );
      expect(chatStep).not.toHaveBeenCalled();
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.content).toContain("couldn't assign");
    }
  });

  it("sends seller and insurance sentences, and a second line, to the model", async () => {
    const claimLead = vi.fn();
    const roster = async () => [{ id: "dave", name: "Dave Lane", phone_e164: "+16025550101", active: true }];
    for (const userMessage of [
      "The seller is claiming the roof is new",
      "Insurance is claiming water damage",
      "I'm claiming Prerana\nPlease also text her"
    ]) {
      const chatStep = vi.fn(async () => textStep("Tell me more about that."));
      const res = await runInlineChatTurn(
        baseArgs({
          userMessage,
          claimCaller: { role: "owner", email: "amy@example.com", phoneE164: "+16025550100", name: "Amy" }
        }),
        { chatStep, claimLead, listClaimRoster: roster }
      );
      expect(claimLead).not.toHaveBeenCalled();
      expect(chatStep).toHaveBeenCalled();
      expect(res.ok).toBe(true);
    }
  });

  it("lets the model answer when the roster read fails", async () => {
    const claimLead = vi.fn();
    for (const failure of [new Error("roster down"), "roster down"]) {
      const chatStep = vi.fn(async () => textStep("What do you need?"));
      const res = await runInlineChatTurn(
        baseArgs({
          userMessage: "DAVID is claiming Prerana",
          claimCaller: { role: "owner", email: "amy@example.com", phoneE164: "+16025550100", name: "Amy" }
        }),
        {
          chatStep,
          claimLead,
          listClaimRoster: async () => {
            throw failure;
          }
        }
      );
      expect(claimLead).not.toHaveBeenCalled();
      expect(res.ok).toBe(true);
    }
  });

  it("preserves a Calendly reschedule/booking LINK in the degraded wrap-up", async () => {
    // Bugbot Medium (3rd round): reschedule_link_created succeeded but the
    // wrap-up died, the stored reply must still hand the owner the link.
    for (const [tool, resultData, needle] of [
      [
        "calendar_reschedule_appointment",
        { rescheduleLink: "https://calendly.com/r/abc" },
        "NOT moved until the attendee picks the new time): https://calendly.com/r/abc"
      ],
      [
        "calendar_book_appointment",
        { bookingLink: "https://calendly.com/b/xyz" },
        "NOT booked until the attendee completes it): https://calendly.com/b/xyz"
      ]
    ] as const) {
      const runActionTool = vi.fn(async () => ({ ok: true, data: resultData }));
      const chatStep = vi
        .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
        .mockResolvedValueOnce(
          toolStep(tool, {
            newStartIso: "2026-07-21T15:00:00-04:00",
            newEndIso: "2026-07-21T15:30:00-04:00",
            startIso: "2026-07-21T15:00:00-04:00",
            endIso: "2026-07-21T15:30:00-04:00",
            summary: "Call",
            attendeeName: "Uday"
          })
        )
        .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
      const res = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
        chatStep,
        runActionTool
      });
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.content).toContain(needle);
    }
  });

  it("reports BOTH the draft hand-off and the side-effect notes when the wrap-up dies after both", async () => {
    // Bugbot Medium (4th round): draft-only fallback copy hid that a text
    // had also been sent in the same turn.
    const runActionTool = vi.fn(async () => ({
      ok: true,
      toE164: "+15145550118",
      sentBody: "hi"
    }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce({
        text: null,
        functionCalls: [
          { name: "create_agent", args: { name: "A", instructions: "B" } },
          { name: "send_sms", args: { toE164: "+15145550118", body: "hi" } }
        ],
        modelContent: { role: "model", parts: [{ text: "" }] },
        usage: null
      })
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const res = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep,
      runActionTool
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.drafts).toHaveLength(1);
      expect(res.content).toContain("prepared a draft");
      expect(res.content).toContain('Text sent to +15145550118, "hi"');
    }
  });

  it("reports BOTH the assignment sentence and the other side-effect notes when the wrap-up dies after both", async () => {
    // Bugbot Medium: the assignment sentence replaced every other
    // committed side-effect note, so a text sent alongside the claim
    // vanished from the degraded wrap-up.
    const runActionTool = vi.fn(async (_businessId: string, call: { name: string }) => {
      if (call.name === "claim_lead") {
        return {
          ok: true,
          message: "Prerana Mirchandani is now assigned to Dave Lane.",
          contactName: "Prerana Mirchandani",
          assigneeName: "Dave Lane",
          previousOwnerName: null
        };
      }
      return { ok: true, toE164: "+15145550118", sentBody: "hi" };
    });
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce({
        text: null,
        functionCalls: [
          { name: "claim_lead", args: { lead: "Prerana", teammateName: "Dave Lane" } },
          { name: "send_sms", args: { toE164: "+15145550118", body: "hi" } }
        ],
        modelContent: { role: "model", parts: [{ text: "" }] },
        usage: null
      })
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const res = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep,
      runActionTool
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.content).toContain(
        "Assigned Prerana Mirchandani to Dave Lane. Prerana Mirchandani was unassigned before."
      );
      expect(res.content).toContain('Text sent to +15145550118, "hi"');
      expect(res.content).not.toContain("Prerana Mirchandani is now assigned to Dave Lane.");
    }
  });

  it("drops a blank side-effect note beside an assignment sentence", async () => {
    const runActionTool = vi.fn(async () => ({
      ok: true,
      message: "Prerana Mirchandani is now assigned to Dave Lane.",
      contactName: "Prerana Mirchandani",
      assigneeName: "Dave Lane",
      previousOwnerName: null
    }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce({
        text: null,
        functionCalls: [
          { name: "claim_lead", args: { lead: "Prerana" } },
          { name: "search_contacts", args: { query: "Prerana" } }
        ],
        modelContent: { role: "model", parts: [{ text: "" }] },
        usage: null
      })
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const res = await runInlineChatTurn(
      baseArgs({
        actionToolGates: ALL_ON,
        extraTools: {
          declarations: [
            {
              name: "search_contacts",
              description: "Find a contact.",
              parameters: { type: "object", properties: {} }
            }
          ],
          execute: vi.fn(async () => ({ ok: true })),
          sideEffectNames: new Set(["search_contacts"]),
          noteFor: () => ""
        }
      }),
      { chatStep, runActionTool }
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.content).toBe(
        "Assigned Prerana Mirchandani to Dave Lane. Prerana Mirchandani was unassigned before."
      );
    }
  });

  it("sends a seller sentence to the model even when the roster has a Theo", async () => {
    // Bugbot Medium: "The seller is claiming..." prefix-matched Theo, so
    // the pre-parse skipped the model and tried to assign the sentence.
    const claimLead = vi.fn();
    const chatStep = vi.fn(async () => textStep("Tell me more about that."));
    const res = await runInlineChatTurn(
      baseArgs({
        userMessage: "The seller is claiming the roof is new",
        claimCaller: {
          role: "owner",
          email: "amy@example.com",
          phoneE164: "+16025550100",
          name: "Amy"
        }
      }),
      {
        chatStep,
        claimLead,
        listClaimRoster: async () => [
          { id: "theo", name: "Theo", phone_e164: "+16025550102", active: true }
        ]
      }
    );
    expect(claimLead).not.toHaveBeenCalled();
    expect(chatStep).toHaveBeenCalled();
    expect(res.ok).toBe(true);
  });

  it("uses the linkless note arms when book/reschedule succeed without links, and tolerates a linkless send result", async () => {
    for (const [tool, needle] of [
      ["calendar_book_appointment", "The appointment was booked."],
      ["calendar_reschedule_appointment", "The appointment was rescheduled."],
      ["send_sms", "Text sent to the recipient."],
      ["send_whatsapp", "WhatsApp message sent to the recipient."]
    ] as const) {
      const runActionTool = vi.fn(async () => ({ ok: true }));
      const chatStep = vi
        .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
        .mockResolvedValueOnce(toolStep(tool, {}))
        .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
      const res = await runInlineChatTurn(
        baseArgs({ actionToolGates: { ...ALL_ON, send_whatsapp: true } }),
        {
          chatStep,
          runActionTool
        }
      );
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.content).toContain(needle);
    }
  });

  it("tells the owner what a custom-table write actually did when the wrap-up dies", async () => {
    // Without a note per tool these fell through to the default, which is
    // the calendar-cancel line, so a table write reported "The appointment
    // was canceled." A confident wrong account is worse than silence.
    for (const [tool, result, needle] of [
      [
        "custom_table_add_row",
        { ok: true, table: "Properties", summary: "Address: 12 Maple St" },
        'A row was added in "Properties": Address: 12 Maple St.'
      ],
      [
        "custom_table_update_row",
        { ok: true, table: "Properties", summary: "Address: 9 Oak" },
        "it now reads: Address: 9 Oak"
      ],
      [
        "custom_table_delete_row",
        { ok: true, table: "Properties", deleted: "Address: 12 Maple St" },
        "put back from Recent changes"
      ],
      ["custom_table_undo", { ok: true }, "was put back"],
      ["custom_table_create", { ok: true, table: "Vehicles" }, 'new table "Vehicles" was created'],
      [
        "custom_table_update_schema",
        { ok: true, table: "Properties", note: "Added the Price column." },
        "Added the Price column."
      ],
      [
        "custom_table_delete",
        { ok: true, table: "Properties" },
        'table "Properties" was deleted'
      ],
      [
        "custom_table_restore",
        { ok: true, table: "Properties" },
        'table "Properties" was brought back'
      ]
    ] as const) {
      const runActionTool = vi.fn(async () => result);
      const chatStep = vi
        .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
        .mockResolvedValueOnce(toolStep(tool, {}))
        .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
      const res = await runInlineChatTurn(
        baseArgs({
          actionToolGates: {
            ...ALL_ON,
            custom_table_add_row: true,
            custom_table_update_row: true,
            custom_table_delete_row: true,
            custom_table_undo: true,
            custom_table_create: true,
            custom_table_update_schema: true,
            custom_table_delete: true,
            custom_table_restore: true
          }
        }),
        { chatStep, runActionTool }
      );
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.content).toContain(needle);
    }
  });

  it("falls back gracefully when a table write result carries no detail", async () => {
    for (const [tool, needle] of [
      ["custom_table_add_row", "A row was added."],
      ["custom_table_update_row", "A row was changed."],
      ["custom_table_delete_row", "A row was deleted."],
      ["custom_table_create", "A new table was created"],
      ["custom_table_update_schema", "A column was changed."],
      ["custom_table_delete", "The table was deleted."],
      ["custom_table_restore", "The table was brought back"]
    ] as const) {
      const runActionTool = vi.fn(async () => ({ ok: true }));
      const chatStep = vi
        .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
        .mockResolvedValueOnce(toolStep(tool, {}))
        .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
      const res = await runInlineChatTurn(
        baseArgs({
          actionToolGates: {
            ...ALL_ON,
            custom_table_add_row: true,
            custom_table_update_row: true,
            custom_table_delete_row: true,
            custom_table_create: true,
            custom_table_update_schema: true,
            custom_table_delete: true,
            custom_table_restore: true
          }
        }),
        { chatStep, runActionTool }
      );
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.content).toContain(needle);
    }
  });

  it("carries the WhatsApp side-effect note (recipient + body) through a degraded wrap-up", async () => {
    const runActionTool = vi.fn(async () => ({
      ok: true,
      toE164: "+15145550118",
      sentBody: "hola"
    }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("send_whatsapp", { toE164: "+15145550118", body: "hola" }))
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const res = await runInlineChatTurn(
      baseArgs({ actionToolGates: { ...ALL_ON, send_whatsapp: true } }),
      { chatStep, runActionTool }
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.content).toContain('WhatsApp message sent to +15145550118, "hola"');
    }
  });

  it("pins a conflict confirmation as a side effect, the degraded wrap-up keeps what changed", async () => {
    // A confirmation rewrites knowledge the moment the core returns ok, so
    // a wrap-up failure must not bounce the turn to the worker fallback
    // (which has no twin of this tool) and answer as though nothing
    // happened. The degraded reply repeats the core's message verbatim.
    const runActionTool = vi.fn(async () => ({
      ok: true,
      resolved: true,
      undone: false,
      confirmedValue: "$150/week",
      edits: [],
      message: "Confirmed $150/week. 1 location updated."
    }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(
        toolStep("resolve_knowledge_conflict", {
          conflict_id: "22222222-2222-4222-8222-222222222222",
          confirmed_value: "$150/week"
        })
      )
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const res = await runInlineChatTurn(
      baseArgs({ actionToolGates: { ...ALL_ON, resolve_knowledge_conflict: true } }),
      { chatStep, runActionTool }
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.content).toContain("Confirmed $150/week. 1 location updated.");
    }
  });

  it("falls back to the generic line when a conflict confirmation carries no message", async () => {
    // The core returned ok but no message, so the degraded wrap-up cannot
    // repeat it verbatim and uses the generic side-effect line instead.
    const runActionTool = vi.fn(async () => ({
      ok: true,
      resolved: true,
      undone: false,
      confirmedValue: "$150/week",
      edits: []
    }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(
        toolStep("resolve_knowledge_conflict", {
          conflict_id: "22222222-2222-4222-8222-222222222222",
          confirmed_value: "$150/week"
        })
      )
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const res = await runInlineChatTurn(
      baseArgs({ actionToolGates: { ...ALL_ON, resolve_knowledge_conflict: true } }),
      { chatStep, runActionTool }
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.content).toContain("The conflict was resolved.");
    }
  });

  it("a successful generate_image is side-effect pinned, the degraded wrap-up keeps the markdown", async () => {
    // The image is stored, metered, and burned a per-conversation slot the
    // moment the core returned ok, a worker rerun would bill again, and a
    // wrap-up without the markdown charges the owner for an invisible image.
    const runActionTool = vi.fn(async () => ({
      ok: true,
      data: {
        imageUrl: "/api/dashboard/images/b/i.png",
        markdown: "![Generated image](/api/dashboard/images/b/i.png)"
      }
    }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("generate_image", { prompt: "a heron logo" }))
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const res = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep,
      runActionTool
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.content).toContain("![Generated image](/api/dashboard/images/b/i.png)");
    }

    // Markdown-less result (defensive arm): still an honest line.
    const bare = vi.fn(async () => ({ ok: true }));
    const chatStep2 = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("generate_image", { prompt: "p" }))
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const res2 = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep: chatStep2,
      runActionTool: bare
    });
    expect(res2.ok).toBe(true);
    if (res2.ok) {
      expect(res2.content).toContain("The image was generated, it's saved with this conversation.");
    }
  });

  it("a pure READ tool (calendar_find_slots) does NOT suppress the worker fallback", async () => {
    const runActionTool = vi.fn(async () => ({ ok: true, data: { slots: [] } }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("calendar_find_slots", {}))
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const res = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep,
      runActionTool
    });
    // Nothing irreversible happened, the worker fallback stays available.
    expect(res).toEqual({
      ok: false,
      error: "model_failed",
      detail: "gemini_http_500:wrap-up died"
    });
  });

  it("a successful run_aiflow is side-effect pinned, wrap-up failure keeps ok:true with the flow note", async () => {
    // Bugbot High (PR #687): an enqueued automation run is committed; a
    // fallback rerun would enqueue the same flow twice.
    const runActionTool = vi.fn(async () => ({
      ok: true,
      runId: "run-9",
      flowName: "Proposal send + follow-up"
    }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("run_aiflow", { flow: "Proposal" }))
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const res = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep,
      runActionTool
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.content).toContain('Automation run started ("Proposal send + follow-up")');
    }

    // Nameless result (defensive arm): the note still lands, without quotes.
    const namelessTool = vi.fn(async () => ({ ok: true, runId: "run-10" }));
    const chatStep2 = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("run_aiflow", { flow: "Proposal" }))
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const res2 = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep: chatStep2,
      runActionTool: namelessTool
    });
    expect(res2.ok).toBe(true);
    if (res2.ok) expect(res2.content).toContain("Automation run started, it can be watched");
  });

  it("a successful edit_aiflow is side-effect pinned, wrap-up failure keeps ok:true with the update note", async () => {
    // The update is persisted to the live flow the moment the core returns
    // ok; a worker-fallback rerun would re-apply it.
    const runActionTool = vi.fn(async () => ({
      ok: true,
      applied: true,
      flowId: "flow-1",
      flowName: "Lead follow-up"
    }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(
        toolStep("edit_aiflow", { flow: "Lead follow-up", instructions: "tweak" })
      )
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const res = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep,
      runActionTool
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.content).toContain('Automation "Lead follow-up" was updated as requested');
    }

    // Nameless result (defensive arm): the note still lands, without quotes.
    const namelessTool = vi.fn(async () => ({ ok: true, applied: true, flowId: "flow-1" }));
    const chatStep2 = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(
        toolStep("edit_aiflow", { flow: "Lead follow-up", instructions: "tweak" })
      )
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const res2 = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep: chatStep2,
      runActionTool: namelessTool
    });
    expect(res2.ok).toBe(true);
    if (res2.ok) expect(res2.content).toContain("Automation was updated as requested");
  });

  it("a non-object tool result never pins the turn", async () => {
    // Defensive: an executor that answered with a bare value committed
    // nothing we can vouch for, so the worker fallback must stay available.
    const runActionTool = vi.fn(async () => "unexpected" as unknown);
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("send_sms", { toE164: "+15555550100", body: "hi" }))
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const res = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep,
      runActionTool
    });
    expect(res.ok).toBe(false);
  });

  it("a STAGED edit is never side-effect pinned: it wrote nothing", async () => {
    // edit_aiflow returns ok:true for a staged change too. Pinning on that
    // would let a degraded wrap-up tell the owner their automation was
    // updated when it was only described back to them.
    const runActionTool = vi.fn(async () => ({
      ok: true,
      staged: true,
      confirmationToken: "tok",
      flowId: "flow-1",
      flowName: "Lead follow-up"
    }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("edit_aiflow", { flow: "Lead follow-up", instructions: "t" }))
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const res = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep,
      runActionTool
    });
    if (res.ok) {
      expect(res.content).not.toContain("was updated as requested");
    }
  });

  it("a successful undo_aiflow_edit is side-effect pinned, wrap-up failure keeps ok:true with the restore note", async () => {
    // A restore overwrites the live definition as irreversibly as an edit
    // writes one. Unpinned, a fallback rerun would undo a SECOND time and
    // step back past the change the owner meant to keep.
    const runActionTool = vi.fn(async () => ({
      ok: true,
      flowId: "flow-1",
      flowName: "Lead follow-up"
    }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("undo_aiflow_edit", { flow: "Lead follow-up" }))
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const res = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep,
      runActionTool
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.content).toContain(
        'Automation "Lead follow-up" was put back to the version before the last change'
      );
    }

    // Nameless result (defensive arm): the note still lands, without quotes.
    const namelessTool = vi.fn(async () => ({ ok: true, flowId: "flow-1" }));
    const chatStep2 = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("undo_aiflow_edit", { flow: "Lead follow-up" }))
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const res2 = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep: chatStep2,
      runActionTool: namelessTool
    });
    expect(res2.ok).toBe(true);
    if (res2.ok) {
      expect(res2.content).toContain("Automation was put back to the version before the last change");
    }
  });

  it("a successful update_notification_preferences is side-effect pinned, wrap-up failure keeps ok:true with the changes", async () => {
    // Bugbot Medium (PR #805): the toggle write persists the moment the core
    // returns ok, and the worker fallback deliberately does NOT declare this
    // tool, a post-write bounce would answer "I can't change settings"
    // about a change that already happened.
    const runActionTool = vi.fn(async () => ({
      ok: true,
      updated: { customer_reply_alerts: true, email_digest: false },
      settings: { customer_reply_alerts: true, email_digest: false }
    }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(
        toolStep("update_notification_preferences", {
          customer_reply_alerts: true,
          email_digest: false
        })
      )
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const res = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep,
      runActionTool
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.content).toContain(
        "Notification settings were changed: customer_reply_alerts ON, email_digest OFF"
      );
    }

    // Defensive arm: a result without the updated map still notes the change.
    const namelessTool = vi.fn(async () => ({ ok: true }));
    const chatStep2 = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(
        toolStep("update_notification_preferences", { customer_reply_alerts: true })
      )
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const res2 = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep: chatStep2,
      runActionTool: namelessTool
    });
    expect(res2.ok).toBe(true);
    if (res2.ok) expect(res2.content).toContain("Notification settings were changed.");
  });

  it("a successful flag_contact_spam is side-effect pinned, the degraded wrap-up keeps the outcome", async () => {
    // Bugbot Medium (PR #884): the opt-out write is irreversible the moment
    // the core returns ok, a wrap-up failure must degrade to the honest
    // line, never fall back to Rowboat (which never declares this tool and
    // would deny an action that already happened).
    const runActionTool = vi.fn(async () => ({
      ok: true,
      phoneE164: "+12038097763",
      note: "Tell the owner: this number is now blocked from all texting; 1 pending automation run(s) were stopped; the contact is tagged spam. The block cannot be undone from chat (only the contact texting START lifts it)."
    }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("flag_contact_spam", { phone: "+12038097763" }))
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const res = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep,
      runActionTool
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.content).toContain("Spam flag applied to +12038097763");
      expect(res.content).toContain("this number is now blocked from all texting");
      expect(res.content).not.toContain("Tell the owner");
    }

    // Defensive arm: a result missing phone/note still notes the block.
    const bareTool = vi.fn(async () => ({ ok: true }));
    const chatStep2 = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("flag_contact_spam", { phone: "+12038097763" }))
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const res2 = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep: chatStep2,
      runActionTool: bareTool
    });
    expect(res2.ok).toBe(true);
    if (res2.ok) {
      expect(res2.content).toContain(
        "Spam flag applied to the number: the number is blocked from all texting"
      );
    }
  });

  it("a successful set_contact_reply_mode is side-effect pinned, both mode arms keep the outcome", async () => {
    // Same fallback-denial hazard as the spam flag: the mode write + run
    // cancels persist the moment the core returns ok.
    const suppressTool = vi.fn(async () => ({
      ok: true,
      phoneE164: "+18579289096",
      mode: "suppress"
    }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(
        toolStep("set_contact_reply_mode", { phone: "+18579289096", mode: "suppress" })
      )
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const res = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep,
      runActionTool: suppressTool
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.content).toContain("Texting stopped for +18579289096");
      expect(res.content).toContain("reversible");
    }

    // An UNCONFIRMED run sweep must not read as "automations were stopped"
    // (Bugbot Medium on PR #898).
    const partialTool = vi.fn(async () => ({
      ok: true,
      phoneE164: "+18579289096",
      mode: "suppress",
      runsSweepComplete: false
    }));
    const chatStepPartial = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(
        toolStep("set_contact_reply_mode", { phone: "+18579289096", mode: "suppress" })
      )
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const resPartial = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep: chatStepPartial,
      runActionTool: partialTool
    });
    expect(resPartial.ok).toBe(true);
    if (resPartial.ok) {
      expect(resPartial.content).toContain("could not be confirmed as stopped");
      expect(resPartial.content).not.toContain("automations were stopped (");
    }

    // Auto arm + defensive missing-phone arm.
    const autoTool = vi.fn(async () => ({ ok: true, mode: "auto" }));
    const chatStep2 = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(
        toolStep("set_contact_reply_mode", { phone: "+18579289096", mode: "auto" })
      )
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const res2 = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep: chatStep2,
      runActionTool: autoTool
    });
    expect(res2.ok).toBe(true);
    if (res2.ok) expect(res2.content).toContain("Texting resumed for the contact");
  });

  it("a successful manage_employee is side-effect pinned, one line per action", async () => {
    // The roster row exists the moment the core returns ok, and the worker
    // fallback never declares this tool, so a degraded wrap-up must report
    // the change rather than deny it.
    const employee = {
      id: "m-1",
      name: "Sandy Reyes",
      phoneE164: "+16025550134",
      email: null,
      active: true,
      leadRotation: true,
      namedLeads: true,
      namedGroupOffers: true,
      wholeTeamOffers: true
    };
    const cases = [
      { action: "add", expect: "Sandy Reyes (+16025550134) was added to the employee roster." },
      {
        action: "deactivate",
        expect: "was deactivated: they receive no lead offers until reactivated."
      },
      { action: "reactivate", expect: "was reactivated on the roster." },
      { action: "update", expect: "was updated on the employee roster." }
    ] as const;

    for (const c of cases) {
      const runActionTool = vi.fn(async () => ({
        ok: true,
        action: c.action,
        employee,
        note: "Tell the owner exactly what changed for Sandy Reyes. They no longer receive: leads in rotation."
      }));
      const chatStep = vi
        .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
        .mockResolvedValueOnce(toolStep("manage_employee", { action: c.action }))
        .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
      const res = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
        chatStep,
        runActionTool
      });
      expect(res.ok, c.action).toBe(true);
      if (res.ok) expect(res.content).toContain(c.expect);
    }

    // The update arm relays the core's plain-English availability sentence,
    // minus the instruction addressed to the model.
    const updateTool = vi.fn(async () => ({
      ok: true,
      action: "update",
      employee,
      note: "Tell the owner exactly what changed for Sandy Reyes. They no longer receive: leads in rotation."
    }));
    const chatStepUpdate = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("manage_employee", { action: "update" }))
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const updated = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep: chatStepUpdate,
      runActionTool: updateTool
    });
    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect(updated.content).toContain("They no longer receive: leads in rotation.");
      expect(updated.content).not.toContain("Tell the owner");
    }

    // Defensive arm: a payload missing employee/note still names the change.
    const bareTool = vi.fn(async () => ({ ok: true, action: "update" }));
    const chatStepBare = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("manage_employee", { action: "update" }))
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const bare = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep: chatStepBare,
      runActionTool: bareTool
    });
    expect(bare.ok).toBe(true);
    if (bare.ok) {
      expect(bare.content).toContain("the teammate was updated on the employee roster.");
    }
  });

  // Turn-budget tests run on a mocked clock, never wall clock: the turn
  // measures its budget with Date.now(), so advancing the fake clock is
  // exactly what the production code observes, with no timing flake.
  // The mocked tools spend time by advancing the clock themselves; a real
  // setTimeout would never fire under fake timers.
  describe("turn budget, mocked clock", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    async function spendMs(ms: number): Promise<void> {
      await vi.advanceTimersByTimeAsync(ms);
    }

    it("stops starting new steps once budgetMs is exhausted, fails fast when nothing committed", async () => {
      // Bugbot High (PR #687): a slow turn must not keep committing tools
      // after the SMS worker's own timeout already fell back to Rowboat.
      const runActionTool = vi.fn(async () => ({ ok: true, data: { slots: [] } }));
      const chatStep = vi.fn(async (_p: GeminiChatStepParams) => {
        await spendMs(10);
        return toolStep("calendar_find_slots", {});
      });
      const res = await runInlineChatTurn(
        baseArgs({ actionToolGates: ALL_ON, budgetMs: 5 }),
        { chatStep, runActionTool }
      );
      expect(res).toEqual({ ok: false, error: "model_failed", detail: "budget_exhausted" });
      // Only the first step ran; the second was refused by the budget check.
      // The tool the late step asked for must not start either: the deadline
      // already passed while the model was thinking.
      expect(chatStep).toHaveBeenCalledTimes(1);
      expect(runActionTool).not.toHaveBeenCalled();
    });

    it("fails the next model step when a read tool already spent the budget and nothing was committed", async () => {
      // The tool itself starts with time left, so the per-tool check lets it
      // finish. The following model step is the one that must stop, and with
      // no draft and no committed side effect the turn fails fast.
      const lookupKnowledge = vi.fn(async () => {
        await spendMs(400);
        return { ok: true as const, data: { answer: "We open at 9." } };
      });
      const chatStep = vi.fn(async () =>
        toolStep("business_knowledge_lookup", { question: "hours?" })
      );
      const res = await runInlineChatTurn(baseArgs({ budgetMs: 200 }), {
        chatStep,
        lookupKnowledge
      });
      expect(res).toEqual({ ok: false, error: "model_failed", detail: "budget_exhausted" });
      expect(lookupKnowledge).toHaveBeenCalledTimes(1);
      expect(chatStep).toHaveBeenCalledTimes(1);
    });

    it("budget exhaustion AFTER a committed side effect degrades to the honest ok:true line", async () => {
      const runActionTool = vi.fn(async () => {
        await spendMs(400);
        return { ok: true, messageId: "m1", toE164: "+15145550118" };
      });
      const chatStep = vi.fn(async (_p: GeminiChatStepParams) =>
        toolStep("send_sms", { toE164: "+15145550118", body: "hi" })
      );
      const res = await runInlineChatTurn(
        baseArgs({ actionToolGates: ALL_ON, budgetMs: 200 }),
        { chatStep, runActionTool }
      );
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.content).toContain("Text sent to +15145550118");
      // The budget was gone before a summary retry, so the note is the reply.
      expect(chatStep).toHaveBeenCalledTimes(1);
      expect(runActionTool).toHaveBeenCalledTimes(1);
    });

    it("still retries the summary when the turn has time left", async () => {
      const runActionTool = vi.fn(async () => ({ ok: true, messageId: "m1", toE164: "+15145550118" }));
      const chatStep = vi
        .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
        .mockResolvedValueOnce(toolStep("send_sms", { toE164: "+15145550118", body: "hi" }))
        .mockResolvedValueOnce({ text: null, functionCalls: [], modelContent: null, usage: null })
        .mockResolvedValueOnce({
          text: "I texted them.",
          functionCalls: [],
          modelContent: null,
          usage: null
        });
      const res = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON, budgetMs: 30_000 }), {
        chatStep,
        runActionTool
      });
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.content).toBe("I texted them.");
      expect(chatStep).toHaveBeenCalledTimes(3);
      expect(chatStep.mock.calls[2][0].tools).toEqual([]);
    });

    // The 25ms/40ms pair this replaced flaked under full-suite load, where
    // setup alone could exceed 25ms before the first tool started. On the
    // mocked clock the margins are exact instead of wide: the first tool
    // starts, the budget expires during it, and the second tool never starts.
    it("does not start a later tool once the budget is spent, and keeps a draft already produced", async () => {
      const compileFlow = vi.fn(async () => {
        await spendMs(400);
        return { ok: true as const, definition: VALID_DEFINITION, warnings: ["check step 2"] };
      });
      const chatStep = vi.fn(async (_p: GeminiChatStepParams) => ({
        text: null,
        functionCalls: [
          { name: "create_aiflow", args: { description: "text every new lead" } },
          { name: "create_agent", args: { name: "Helper", instructions: "Help.", output_format: "markdown" } }
        ],
        modelContent: { role: "model" as const, parts: [{ text: "" }] },
        usage: { promptTokens: 10, outputTokens: 10 }
      }));
      const res = await runInlineChatTurn(baseArgs({ budgetMs: 200 }), { chatStep, compileFlow });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.drafts).toEqual([
          { kind: "aiflow", definition: VALID_DEFINITION, warnings: ["check step 2"] }
        ]);
        expect(res.content).toContain("prepared a draft");
      }
      expect(compileFlow).toHaveBeenCalledTimes(1);
      expect(chatStep).toHaveBeenCalledTimes(1);
    });

    it("does not start a later tool after a committed side effect once the budget is spent", async () => {
      const runActionTool = vi.fn(async () => {
        await spendMs(400);
        return { ok: true, messageId: "m1", toE164: "+15145550118" };
      });
      const chatStep = vi.fn(async (_p: GeminiChatStepParams) => ({
        text: null,
        functionCalls: [
          { name: "send_sms", args: { toE164: "+15145550118", body: "one" } },
          { name: "send_sms", args: { toE164: "+15145550118", body: "two" } }
        ],
        modelContent: { role: "model" as const, parts: [{ text: "" }] },
        usage: { promptTokens: 10, outputTokens: 10 }
      }));
      const res = await runInlineChatTurn(
        baseArgs({ actionToolGates: ALL_ON, budgetMs: 200 }),
        { chatStep, runActionTool }
      );
      expect(runActionTool).toHaveBeenCalledTimes(1);
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.content).toContain("Text sent to +15145550118");
      expect(chatStep).toHaveBeenCalledTimes(1);
    });

    it("treats DASHBOARD_CHAT_TURN_BUDGET_MS as the whole-turn deadline", async () => {
      // The chat route passes this constant as budgetMs, so the turn's
      // deadline is exactly 240s from its start. The route-side spy for
      // that pass lives in api-dashboard-chat-post-route.test.ts; this pins
      // the turn side: a tool that spends just under the constant still
      // leaves room for the wrap-up step.
      expect(DASHBOARD_CHAT_TURN_BUDGET_MS).toBe(240_000);
      const lookupKnowledge = vi.fn(async () => {
        await spendMs(DASHBOARD_CHAT_TURN_BUDGET_MS - 1_000);
        return { ok: true as const, data: { answer: "We open at 9." } };
      });
      const chatStep = vi
        .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
        .mockResolvedValueOnce(toolStep("business_knowledge_lookup", { question: "hours?" }))
        .mockResolvedValueOnce(textStep("We open at 9."));
      const res = await runInlineChatTurn(
        baseArgs({ budgetMs: DASHBOARD_CHAT_TURN_BUDGET_MS }),
        { chatStep, lookupKnowledge }
      );
      expect(res).toMatchObject({ ok: true, content: "We open at 9." });
      expect(chatStep).toHaveBeenCalledTimes(2);
      expect(lookupKnowledge).toHaveBeenCalledTimes(1);
    });

    it("refuses the next step once a tool has spent DASHBOARD_CHAT_TURN_BUDGET_MS", async () => {
      const lookupKnowledge = vi.fn(async () => {
        await spendMs(DASHBOARD_CHAT_TURN_BUDGET_MS);
        return { ok: true as const, data: { answer: "We open at 9." } };
      });
      const chatStep = vi.fn(async () =>
        toolStep("business_knowledge_lookup", { question: "hours?" })
      );
      const res = await runInlineChatTurn(
        baseArgs({ budgetMs: DASHBOARD_CHAT_TURN_BUDGET_MS }),
        { chatStep, lookupKnowledge }
      );
      expect(res).toEqual({ ok: false, error: "model_failed", detail: "budget_exhausted" });
      expect(lookupKnowledge).toHaveBeenCalledTimes(1);
      expect(chatStep).toHaveBeenCalledTimes(1);
    });
  });

  it("omits the creation tools when includeCreationTools is false (no builder UI on the surface)", async () => {
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) => textStep("ok"));
    await runInlineChatTurn(
      baseArgs({ actionToolGates: ALL_ON, includeCreationTools: false }),
      { chatStep }
    );
    const declared = chatStep.mock.calls[0][0].tools.map((t) => t.name);
    expect(declared).not.toContain("create_aiflow");
    expect(declared).not.toContain("create_agent");
    expect(declared).toContain("business_knowledge_lookup");
    expect(declared).toContain("send_sms");
  });

  it("a FAILED side-effect tool (ok:false) does NOT suppress the worker fallback either", async () => {
    // Bugbot Medium (2nd round): a cleanly-refused send (opt-out, quota,
    // validation) committed nothing, pinning the turn would suppress a
    // legitimate fallback AND let the degraded copy imply a send happened.
    const runActionTool = vi.fn(async () => ({ ok: false, message: "recipient_opted_out" }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("send_sms", { toE164: "+15145550118", body: "hi" }))
      .mockRejectedValueOnce(new Error("gemini_http_500:wrap-up died"));
    const res = await runInlineChatTurn(baseArgs({ actionToolGates: ALL_ON }), {
      chatStep,
      runActionTool
    });
    expect(res).toEqual({
      ok: false,
      error: "model_failed",
      detail: "gemini_http_500:wrap-up died"
    });
  });

  it("fails CLOSED on an action tool the model calls but that was not declared", async () => {
    const runActionTool = vi.fn();
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("send_sms", { toE164: "+15145550118", body: "hi" }))
      .mockResolvedValueOnce(textStep("I can't send texts right now."));
    // Gates present but send_sms OFF, a hallucinated call must not execute.
    const res = await runInlineChatTurn(
      baseArgs({ actionToolGates: { ...ALL_ON, send_sms: false } }),
      { chatStep, runActionTool }
    );
    expect(res.ok).toBe(true);
    expect(runActionTool).not.toHaveBeenCalled();
    const fr = chatStep.mock.calls[1][0].contents[2].parts[0] as {
      functionResponse: { response: { result: { ok: boolean; message: string } } };
    };
    expect(fr.functionResponse.response.result).toEqual({
      ok: false,
      message: "unknown tool: send_sms"
    });
  });
});

describe("runInlineChatTurn, extra (bridged) tools", () => {
  const EXTRA_DECL = {
    name: "search_contacts",
    description: "Find a contact.",
    parameters: {
      type: "object" as const,
      properties: { query: { type: "string" } },
      required: ["query"]
    }
  };

  function extraTools(overrides: Partial<import("@/lib/dashboard-chat/inline-turn").InlineExtraTools> = {}) {
    return {
      declarations: [EXTRA_DECL],
      execute: vi.fn(async () => ({ ok: true, data: { contacts: [] } })),
      sideEffectNames: new Set<string>(),
      noteFor: () => "Extra effect committed.",
      ...overrides
    };
  }

  it("appends the declarations to the turn's tool list", async () => {
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) => textStep("ok"));
    await runInlineChatTurn(baseArgs({ extraTools: extraTools() }), { chatStep });
    const declared = chatStep.mock.calls[0][0].tools.map((t) => t.name);
    expect(declared).toContain("search_contacts");
    // The built-ins are unchanged alongside.
    expect(declared).toContain("create_aiflow");
  });

  it("dispatches a declared extra call and feeds its result back to the model", async () => {
    const execute = vi.fn(async () => ({ ok: true, data: { contacts: [{ name: "Ally" }] } }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("search_contacts", { query: "ally" }))
      .mockResolvedValueOnce(textStep("Found Ally."));
    const res = await runInlineChatTurn(
      baseArgs({ extraTools: extraTools({ execute }) }),
      { chatStep }
    );
    expect(res).toEqual({ ok: true, content: "Found Ally.", drafts: [] });
    expect(execute).toHaveBeenCalledWith({ name: "search_contacts", args: { query: "ally" } });
    const secondContents = chatStep.mock.calls[1][0].contents;
    expect(JSON.stringify(secondContents)).toContain('"contacts"');
  });

  it("fails closed for an extra name the caller did not declare this turn", async () => {
    const execute = vi.fn(async () => ({ ok: true }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("get_sms_thread", { contact_id: "c1" }))
      .mockResolvedValueOnce(textStep("Understood."));
    await runInlineChatTurn(baseArgs({ extraTools: extraTools({ execute }) }), { chatStep });
    expect(execute).not.toHaveBeenCalled();
    const secondContents = JSON.stringify(chatStep.mock.calls[1][0].contents);
    expect(secondContents).toContain("unknown tool: get_sms_thread");
  });

  it("pins the turn after a committed extra side effect (degrades instead of falling back)", async () => {
    const execute = vi.fn(async () => ({ ok: true, updated: true }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("search_contacts", { query: "x" }))
      .mockRejectedValueOnce(new Error("gemini_http_500: wobble"));
    const res = await runInlineChatTurn(
      baseArgs({
        extraTools: extraTools({
          execute,
          sideEffectNames: new Set(["search_contacts"]),
          noteFor: (name) => `Committed via ${name}.`
        })
      }),
      { chatStep }
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.content).toContain("Committed via search_contacts.");
    }
  });

  it("does NOT pin the turn for a non-side-effect extra tool (fallback stays legitimate)", async () => {
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("search_contacts", { query: "x" }))
      .mockRejectedValueOnce(new Error("gemini_http_500: wobble"));
    const res = await runInlineChatTurn(baseArgs({ extraTools: extraTools() }), { chatStep });
    expect(res).toEqual({
      ok: false,
      error: "model_failed",
      detail: "gemini_http_500: wobble"
    });
  });

  it("degrades an executor crash to an honest tool failure instead of killing the turn", async () => {
    // Both throw shapes: an Error and a bare value (String(err) logging arm).
    for (const boom of [new Error("bridge exploded"), "bare failure" as unknown]) {
      const execute = vi.fn(async () => {
        throw boom;
      });
      const chatStep = vi
        .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
        .mockResolvedValueOnce(toolStep("search_contacts", { query: "x" }))
        .mockResolvedValueOnce(textStep("I hit a hiccup checking contacts."));
      const res = await runInlineChatTurn(
        baseArgs({ extraTools: extraTools({ execute }) }),
        { chatStep }
      );
      expect(res).toEqual({
        ok: true,
        content: "I hit a hiccup checking contacts.",
        drafts: []
      });
      const secondContents = JSON.stringify(chatStep.mock.calls[1][0].contents);
      expect(secondContents).toContain("internal error");
    }
  });

  it("an ok:false extra result is not treated as a committed side effect", async () => {
    const execute = vi.fn(async () => ({ ok: false, message: "no permission" }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("search_contacts", { query: "x" }))
      .mockRejectedValueOnce(new Error("gemini_http_500: wobble"));
    const res = await runInlineChatTurn(
      baseArgs({
        extraTools: extraTools({ execute, sideEffectNames: new Set(["search_contacts"]) })
      }),
      { chatStep }
    );
    expect(res.ok).toBe(false);
  });

  it("a throwing noteFor never kills a turn whose side effect committed", async () => {
    // noteFor is caller code too (Bugbot Medium on PR #1380): the effect
    // already happened, so the turn must stay pinned with a generic fact
    // line rather than crash or fall back to the worker rerun.
    const execute = vi.fn(async () => ({ ok: true, updated: true }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("search_contacts", { query: "x" }))
      .mockRejectedValueOnce(new Error("gemini_http_500: wobble"));
    const res = await runInlineChatTurn(
      baseArgs({
        extraTools: extraTools({
          execute,
          sideEffectNames: new Set(["search_contacts"]),
          noteFor: () => {
            throw new Error("formatter exploded");
          }
        })
      }),
      { chatStep }
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.content).toContain("The search_contacts action went through.");
    }
  });

  it("does NOT pin when committedEffect says a staged edit wrote nothing", async () => {
    const execute = vi.fn(async () => ({
      ok: true,
      data: { updated: false, needs_confirmation: true, removed_lines: ["Old line"] }
    }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("search_contacts", { query: "x" }))
      .mockRejectedValueOnce(new Error("gemini_http_500: wobble"));
    const res = await runInlineChatTurn(
      baseArgs({
        extraTools: extraTools({
          execute,
          sideEffectNames: new Set(["search_contacts"]),
          committedEffect: (_name, result) => {
            const data = (result as { data?: { updated?: boolean } }).data;
            return data?.updated === true;
          }
        })
      }),
      { chatStep }
    );
    expect(res).toEqual({
      ok: false,
      error: "model_failed",
      detail: "gemini_http_500: wobble"
    });
  });

  it("a throwing committedEffect falls back to the ok:true rule instead of killing the turn", async () => {
    const execute = vi.fn(async () => ({ ok: true, updated: true }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("search_contacts", { query: "x" }))
      .mockRejectedValueOnce(new Error("gemini_http_500: wobble"));
    const res = await runInlineChatTurn(
      baseArgs({
        extraTools: extraTools({
          execute,
          sideEffectNames: new Set(["search_contacts"]),
          committedEffect: () => {
            throw new Error("checker exploded");
          }
        })
      }),
      { chatStep }
    );
    expect(res.ok).toBe(true);
  });

  it("a malformed executor result (primitive or null) never pins the turn", async () => {
    // The executor contract returns an object payload; if a bridge bug
    // yields a primitive or null anyway, side-effect pinning must not fire.
    for (const bad of ["done" as unknown, null as unknown]) {
      const execute = vi.fn(async () => bad);
      const chatStep = vi
        .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
        .mockResolvedValueOnce(toolStep("search_contacts", { query: "x" }))
        .mockRejectedValueOnce(new Error("gemini_http_500: wobble"));
      const res = await runInlineChatTurn(
        baseArgs({
          extraTools: extraTools({ execute, sideEffectNames: new Set(["search_contacts"]) })
        }),
        { chatStep }
      );
      expect(res.ok).toBe(false);
    }
  });
});

describe("runInlineChatTurn, maxToolSteps", () => {
  it("honors a raised bound and the default", async () => {
    const looping = () =>
      vi.fn(async (_p: GeminiChatStepParams) => toolStep("business_knowledge_lookup", { question: "q" }));
    const lookupKnowledge = vi.fn(async () => ({ ok: true, answer: "a" })) as never;

    const chatStep6 = looping();
    await runInlineChatTurn(baseArgs({ maxToolSteps: 6 }), { chatStep: chatStep6, lookupKnowledge });
    expect(chatStep6).toHaveBeenCalledTimes(6);

    const chatStepDefault = looping();
    await runInlineChatTurn(baseArgs(), { chatStep: chatStepDefault, lookupKnowledge });
    expect(chatStepDefault).toHaveBeenCalledTimes(4);

    // A nonsensical bound is clamped to at least one step.
    const chatStepClamped = looping();
    await runInlineChatTurn(baseArgs({ maxToolSteps: 0 }), { chatStep: chatStepClamped, lookupKnowledge });
    expect(chatStepClamped).toHaveBeenCalledTimes(1);
  });
});

describe("owner analytics asks skip the customer availability guard (audit stack A)", () => {
  const REPORT =
    "Here is who opened your booking link this past week:\n" +
    "Allie Form opened it on Nov 2 at 3:15 PM, Celia Pug opened it on Nov 4 at 10:02 AM.\n" +
    "Book here: https://calendly.com/brett/intro";

  it("preserves a link-openers report verbatim, with its timestamps and link", async () => {
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) => textStep(REPORT));
    const res = await runInlineChatTurn(
      baseArgs({ userMessage: "[Dashboard] Who has opened my booking link this past week?" }),
      { chatStep }
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.content).toBe(REPORT);
  });

  it("preserves a how-many-clicked report verbatim", async () => {
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) => textStep(REPORT));
    const res = await runInlineChatTurn(
      baseArgs({ userMessage: "[Dashboard] How many people opened it this week?" }),
      { chatStep }
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.content).toBe(REPORT);
  });

  it("preserves a booking-link-clicks report verbatim", async () => {
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) => textStep(REPORT));
    const res = await runInlineChatTurn(
      baseArgs({ userMessage: "[Dashboard] Show me the booking link clicks for this week" }),
      { chatStep }
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.content).toBe(REPORT);
  });

  it("preserves an analytics summary report verbatim", async () => {
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) => textStep(REPORT));
    const res = await runInlineChatTurn(
      baseArgs({ userMessage: "[Dashboard] Show me the analytics summary for my booking link" }),
      { chatStep }
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.content).toBe(REPORT);
  });

  it("preserves a link-openers report verbatim", async () => {
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) => textStep(REPORT));
    const res = await runInlineChatTurn(
      baseArgs({ userMessage: "[Dashboard] Show me the link openers for this week" }),
      { chatStep }
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.content).toBe(REPORT);
  });

  it("still guards a genuine calendar operational reply", async () => {
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) =>
      textStep("That time works for Dave, you are booked for 5pm PST.")
    );
    const res = await runInlineChatTurn(
      baseArgs({ userMessage: "[Dashboard] Tell Dave that 5pm works for him" }),
      { chatStep }
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.content).not.toContain("That time works for Dave");
    expect(res.content).toContain("booking page");
  });
});

describe("owner schedule pastes skip the customer availability guard", () => {
  const REPORT =
    "Here is who is on this week:\n" +
    "Ana is on Mon 9am-5pm and Tue 9am-5pm, Ben is on Mon 10am-6pm.\n" +
    "Book here: https://calendly.com/jbb/intro";

  it("preserves a staff-schedule answer verbatim, with its times and link", async () => {
    // JBB Healthcare, Nov 2026: pasting staff schedules ran the slot
    // check on shift bounds and fired a false lead-accepted alert.
    // A paste is not a lead naming a time.
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) => textStep(REPORT));
    const res = await runInlineChatTurn(
      baseArgs({
        userMessage:
          "[Dashboard] Here are the staff schedules:\nMon: Ana 9am-5pm, Ben 10am-6pm\nTue: Ana 9am-5pm\nCan you confirm the team is covered?"
      }),
      { chatStep }
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.content).toBe(REPORT);
  });
});

describe("owner booking-check gate: only booking asks run the availability guard (BA Fitness, Nov 21)", () => {
  const DRAFT_REPLY =
    "The flow is confirmed: it sends a text to the lead at 9:00 AM and an email at 5:00 PM. " +
    "The trigger is a new lead, then it waits 2 hours.";

  it("Brett's draft-explanation turn passes through unguarded", async () => {
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) => textStep(DRAFT_REPLY));
    const res = await runInlineChatTurn(
      baseArgs({
        userMessage:
          "[Dashboard] I have no idea what the draft says or when it sends, just tell me the flow of it"
      }),
      { chatStep }
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.content).toBe(DRAFT_REPLY);
  });

  it("a real 'book Pat at 3 PM' still runs the guard", async () => {
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) =>
      textStep("Pat is booked for 3pm.")
    );
    const res = await runInlineChatTurn(
      baseArgs({ userMessage: "[Dashboard] book Pat at 3 PM" }),
      { chatStep }
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.content).not.toContain("Pat is booked for 3pm");
    expect(res.content).toContain("booking page");
  });

  it("a draft fallback reply lists the trigger, each step, and the send times", async () => {
    const definition = parseAiFlowDefinition({
      version: 1,
      trigger: {
        channel: "schedule",
        time: "09:00",
        timezone: "America/Phoenix",
        daysOfWeek: [1, 2, 3, 4, 5]
      },
      steps: [
        { id: "s1", type: "send_sms", to: "+14805551234", body: "Hi, this is BA Fitness." },
        { id: "s2", type: "sleep", minutes: 120 },
        {
          id: "s3",
          type: "send_email",
          to: "lead@example.com",
          subject: "Your intro",
          body: "Come in for a tour."
        }
      ]
    });
    const compileFlow = vi.fn(async () => ({
      ok: true as const,
      definition,
      warnings: [] as string[]
    }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("create_aiflow", { description: "text every new lead at 9am" }))
      .mockResolvedValueOnce(textStep(""))
      .mockResolvedValueOnce(textStep(""));
    const res = await runInlineChatTurn(
      baseArgs({
        userMessage: "[Dashboard] Create a flow that texts every new lead at 9am and emails them later"
      }),
      { chatStep, compileFlow }
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.content).toContain("9:00 AM");
    expect(res.content).toContain("America/Phoenix");
    expect(res.content).toContain("Send a text");
    expect(res.content).toContain("Wait 120 minutes");
    expect(res.content).toContain("Send an email");
    expect(res.content).not.toContain(
      "Done, I've prepared a draft for you. Open it from the card below to review and save."
    );
  });
});

describe("ownerMessageAsksToBookOrConfirmSlot", () => {
  it.each([
    ["book Pat at 3 PM", true],
    ["schedule her for tomorrow at 10am", true],
    ["confirm the appointment with the client at noon", true],
    ["is 2pm free for him", true],
    ["that works, book them at 4:30", true],
    ["3pm works for the lead", true],
    ["reschedule Dr. Smith to 11:00", true],
    ["is the customer available at midnight", true],
    ["book at 3 PM", false],
    ["book Pat", false],
    ["what time does the flow send", false],
    ["I have no idea what the draft says or when it sends", false],
    ["book Monday at 3 PM", false],
    ["schedule January at 3 PM", false]
  ])("%s -> %s", (message, expected) => {
    expect(ownerMessageAsksToBookOrConfirmSlot(message)).toBe(expected);
  });
});

describe("runInlineChatTurn, flow draft summaries survive the availability guard (brief 21)", () => {
  // The summary carries a 9:00 AM send time (schedule trigger) and a
  // "booked" goal line, exactly the clocks and wording the guard reads
  // as a slot claim when they sit in the reply it guards.
  const SUMMARY_DEFINITION = parseAiFlowDefinition({
    version: 1,
    trigger: {
      channel: "schedule",
      time: "09:00",
      timezone: "America/Phoenix",
      daysOfWeek: [1, 2, 3, 4, 5]
    },
    steps: [{ id: "s1", type: "goal", label: "Booked", events: [{ kind: "appointment_booked" }] }]
  });

  function draftTurn(wrapUp: string) {
    const compileFlow = vi.fn(async () => ({
      ok: true as const,
      definition: SUMMARY_DEFINITION,
      warnings: [] as string[]
    }));
    const chatStep = vi
      .fn<(p: GeminiChatStepParams) => Promise<GeminiChatStepResult>>()
      .mockResolvedValueOnce(toolStep("create_aiflow", { description: "follow up after booking" }))
      .mockResolvedValueOnce(textStep(wrapUp));
    return runInlineChatTurn(
      baseArgs({ userMessage: "[Dashboard] book Sam at 2pm and set up a follow-up flow" }),
      { chatStep, compileFlow }
    );
  }

  it("keeps the full draft summary when the guard rewrites the model text", async () => {
    const summary = describeAiFlowDraft(SUMMARY_DEFINITION);
    expect(summary).toContain("9:00 AM");
    expect(summary).toContain("booked");
    const res = await draftTurn("Sam is booked for 2pm.");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // The guard rewrote the model text (the slot claim is unverified).
    expect(res.content).not.toContain("Sam is booked for 2pm");
    expect(res.content).toContain("booking page");
    // The deterministic summary survives the rewrite, in full.
    expect(res.content).toContain(summary);
  });

  it("a guard rewrite yields guard text plus the summary, once", async () => {
    const summary = describeAiFlowDraft(SUMMARY_DEFINITION);
    const res = await draftTurn("Sam is booked for 2pm.");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.content).toContain("booking page");
    expect(res.content).toContain(summary);
    expect(res.content.split(summary).length - 1).toBe(1);
  });

  it("no draft: a guard rewrite behaves exactly as before", async () => {
    const chatStep = vi.fn(async (_p: GeminiChatStepParams) => textStep("Sam is booked for 2pm."));
    const res = await runInlineChatTurn(
      baseArgs({ userMessage: "[Dashboard] book Sam at 2pm" }),
      { chatStep }
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.content).not.toContain("Sam is booked for 2pm");
    expect(res.content).toContain("booking page");
  });
});
