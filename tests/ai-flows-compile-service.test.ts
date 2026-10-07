/**
 * Shared AiFlow compile pipeline (src/lib/ai-flows/compile-service.ts):
 * document option loading, metering (including billed-but-empty), schema
 * validation, the one-shot self-repair round, salvage, and every failure
 * classification. Factored from POST /api/aiflows/compile; also drives the
 * dashboard-chat create_aiflow tool.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/billing/ai-spend-meter", () => ({ meterGeminiSpendForBusiness: vi.fn() }));
vi.mock("@/lib/db/system-logs", () => ({ recordSystemLog: vi.fn(async () => undefined) }));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

import type { GeminiGenerateTextParams } from "@/lib/gemini-generate-content";
import { GeminiEmptyError } from "@/lib/gemini-generate-content";
import { meterGeminiSpendForBusiness } from "@/lib/billing/ai-spend-meter";
import { recordSystemLog } from "@/lib/db/system-logs";
import {
  FLOW_COMPILE_THINKING_LEVEL,
  compileAiFlowFromDescription,
  editAiFlowDefinition,
  flowCompileModel,
  invalidDraftMessage,
  invalidEditMessage
} from "@/lib/ai-flows/compile-service";
import type { BusinessDocumentRow } from "@/lib/documents/db";

const BIZ = "11111111-1111-4111-8111-111111111111";
const DOC_ID = "22222222-2222-4222-8222-222222222222";
const meter = vi.mocked(meterGeminiSpendForBusiness);
const systemLog = vi.mocked(recordSystemLog);

const VALID_DEFINITION_JSON = JSON.stringify({
  version: 1,
  trigger: { channel: "manual" },
  steps: [{ id: "s1", type: "notify_owner", message: "hi" }]
});

// Trigger schema failure that the SALVAGE pass can still mend (bad step
// dropped, valid trunk kept).
const INVALID_DEFINITION_JSON = JSON.stringify({
  version: 1,
  trigger: { channel: "manual" },
  steps: [
    { id: "s1", type: "notify_owner", message: "hi" },
    { id: "s2", type: "made_up_step" }
  ]
});

// Unsalvageable: parses as JSON but isn't an object (salvage returns null
// for arrays), while still failing schema validation.
const HOPELESS_JSON = "[1, 2]";

function readyDoc(overrides: Partial<BusinessDocumentRow> = {}): BusinessDocumentRow {
  return {
    id: DOC_ID,
    business_id: BIZ,
    title: "Price sheet",
    category: "general",
    audience: "clients",
    storage_path: `${BIZ}/${DOC_ID}/prices.pdf`,
    mime_type: "application/pdf",
    byte_size: 10,
    content_md: "# Prices",
    summary: "Prices for everything.",
    status: "ready",
    error_detail: null,
    expires_at: null,
    expiring_soon_notified_at: null,
    expired_notified_at: null,
    contact_id: null,
    renewal_date: null,
    assigned_employee_id: null,
    renewal_due_notified_at: null,
    renewal_final_notified_at: null,
    renewal_overdue_notified_at: null,
    renewal_outreach_enqueued_at: null,
    record_fields: null,
    created_at: "2026-07-01T00:00:00Z",
    updated_at: "2026-07-01T00:00:00Z",
    ...overrides
  };
}

const ENV_KEYS = ["GOOGLE_API_KEY", "GEMINI_API_KEY", "AIFLOW_COMPILE_MODEL"] as const;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  process.env.GOOGLE_API_KEY = "test-key";
  delete process.env.GEMINI_API_KEY;
  delete process.env.AIFLOW_COMPILE_MODEL;
  meter.mockResolvedValue(undefined);
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

function generateSeq(...texts: string[]) {
  const fn = vi.fn<(p: GeminiGenerateTextParams) => Promise<{ text: string; usage: { promptTokens: number; outputTokens: number } | null }>>();
  for (const text of texts) {
    fn.mockResolvedValueOnce({ text, usage: { promptTokens: 100, outputTokens: 50 } });
  }
  return fn;
}

const noDocs = vi.fn(async () => [] as BusinessDocumentRow[]);

describe("compileAiFlowFromDescription, configuration & happy path", () => {
  it("reports not_configured without an API key (and accepts GEMINI_API_KEY alone)", async () => {
    delete process.env.GOOGLE_API_KEY;
    const res = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "notify me" },
      { generate: vi.fn(), fetchDocuments: noDocs }
    );
    expect(res).toMatchObject({ ok: false, error: "not_configured" });

    // Key parity with the inline chat surfaces: either env name works.
    process.env.GEMINI_API_KEY = "alt";
    const generate = generateSeq(VALID_DEFINITION_JSON);
    const res2 = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "notify me" },
      { generate, fetchDocuments: noDocs }
    );
    expect(res2.ok).toBe(true);
    expect(generate.mock.calls[0][0].apiKey).toBe("alt");
  });

  it("compiles a valid definition first try and meters the call", async () => {
    const generate = generateSeq(VALID_DEFINITION_JSON);
    const res = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "notify me" },
      { generate, fetchDocuments: noDocs }
    );
    expect(res).toMatchObject({ ok: true, warnings: [] });
    if (res.ok) expect(res.definition.steps).toHaveLength(1);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0][0].userText).toContain("none on file");
    // Pinned model at maximum reasoning: the Flash tier's DEFAULT thinking
    // level is medium, so the call must set it explicitly.
    expect(generate.mock.calls[0][0].model).toBe("gemini-3.8-flash");
    expect(generate.mock.calls[0][0].thinkingLevel).toBe(FLOW_COMPILE_THINKING_LEVEL);
    expect(meter).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: BIZ, surface: "aiflow_compile" })
    );
  });

  it("offers client-eligible ready documents to the model (and honors the env model)", async () => {
    process.env.AIFLOW_COMPILE_MODEL = "gemini-custom";
    const fetchDocuments = vi.fn(async () => [
      readyDoc(),
      readyDoc({ id: "33333333-3333-4333-8333-333333333333", audience: "staff", title: "Internal" })
    ]);
    const generate = generateSeq(VALID_DEFINITION_JSON);
    const res = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "share the price sheet" },
      { generate, fetchDocuments }
    );
    expect(res.ok).toBe(true);
    const call = generate.mock.calls[0][0];
    expect(call.model).toBe("gemini-custom");
    expect(call.userText).toContain(DOC_ID);
    expect(call.userText).not.toContain("Internal");
  });

  it("offers ENABLED agents to the model (disabled filtered, summaries clipped)", async () => {
    const AGENT_ID = "44444444-4444-4444-8444-444444444444";
    const fetchAgents = vi.fn(async () => [
      {
        id: AGENT_ID,
        business_id: BIZ,
        name: "Intake summarizer",
        instructions: `Summarize   the\nintake ${"x".repeat(300)}`,
        output_format: "markdown" as const,
        enabled: true,
        created_at: "now",
        updated_at: "now"
      },
      {
        id: "55555555-5555-4555-8555-555555555555",
        business_id: BIZ,
        name: "Disabled agent",
        instructions: "n/a",
        output_format: "markdown" as const,
        enabled: false,
        created_at: "now",
        updated_at: "now"
      }
    ]);
    const generate = generateSeq(VALID_DEFINITION_JSON);
    const res = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "summarize inbound leads" },
      { generate, fetchDocuments: noDocs, fetchAgents }
    );
    expect(res.ok).toBe(true);
    const userText = generate.mock.calls[0][0].userText;
    expect(userText).toContain(AGENT_ID);
    expect(userText).toContain("Intake summarizer");
    expect(userText).not.toContain("Disabled agent");
    // Whitespace-collapsed and clipped to 160 chars.
    expect(userText).not.toContain("Summarize   the");
  });

  it("compiles without agents when the list read fails (Error and non-Error throws)", async () => {
    const res = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "notify me" },
      {
        generate: generateSeq(VALID_DEFINITION_JSON),
        fetchDocuments: noDocs,
        fetchAgents: vi.fn(async () => {
          throw new Error("agents db down");
        })
      }
    );
    expect(res.ok).toBe(true);

    const generate2 = generateSeq(VALID_DEFINITION_JSON);
    const res2 = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "notify me" },
      {
        generate: generate2,
        fetchDocuments: noDocs,
        fetchAgents: vi.fn(async () => {
          throw "string failure";
        })
      }
    );
    expect(res2.ok).toBe(true);
    expect(generate2.mock.calls[0][0].userText).toContain("none saved");
  });

  it("run_agent bindings are validated against the DB (repair fed the issue)", async () => {
    const AGENT_ID = "44444444-4444-4444-8444-444444444444";
    const withBadAgent = JSON.stringify({
      version: 1,
      trigger: { channel: "manual" },
      steps: [
        {
          id: "s1",
          type: "run_agent",
          agentId: "99999999-9999-4999-8999-999999999999",
          input: "hello",
          saveAs: "out"
        }
      ]
    });
    const fetchAgents = vi.fn(async () => [
      {
        id: AGENT_ID,
        business_id: BIZ,
        name: "Real agent",
        instructions: "Summarize.",
        output_format: "markdown" as const,
        enabled: true,
        created_at: "now",
        updated_at: "now"
      }
    ]);
    const generate = generateSeq(withBadAgent, VALID_DEFINITION_JSON);
    const res = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "run my agent" },
      { generate, fetchDocuments: noDocs, fetchAgents }
    );
    expect(res.ok).toBe(true);
    expect(generate.mock.calls[1][0].userText).toContain("FAILED validation");
    expect(generate.mock.calls[1][0].userText).toContain("doesn't exist");
  });

  it("compiles without documents when the list read fails (Error and non-Error throws)", async () => {
    const fetchDocuments = vi.fn(async () => {
      throw new Error("db down");
    });
    const generate = generateSeq(VALID_DEFINITION_JSON);
    const res = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "notify me" },
      { generate, fetchDocuments }
    );
    expect(res.ok).toBe(true);
    expect(generate.mock.calls[0][0].userText).toContain("none on file");

    const fetchDocuments2 = vi.fn(async () => {
      throw "string failure";
    });
    const res2 = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "notify me" },
      { generate: generateSeq(VALID_DEFINITION_JSON), fetchDocuments: fetchDocuments2 }
    );
    expect(res2.ok).toBe(true);
  });
});

describe("compileAiFlowFromDescription, failure classes", () => {
  it("meters a billed-but-empty first call then rethrows", async () => {
    const generate = vi.fn(async () => {
      throw new GeminiEmptyError({ promptTokens: 500, outputTokens: 100 });
    });
    await expect(
      compileAiFlowFromDescription(
        { businessId: BIZ, description: "notify me" },
        { generate, fetchDocuments: noDocs }
      )
    ).rejects.toThrow("gemini_empty");
    expect(meter).toHaveBeenCalledWith(expect.objectContaining({ outputChars: 0 }));
  });

  it("rethrows transport errors unmetered", async () => {
    const generate = vi.fn(async () => {
      throw new Error("gemini_http_500");
    });
    await expect(
      compileAiFlowFromDescription(
        { businessId: BIZ, description: "notify me" },
        { generate, fetchDocuments: noDocs }
      )
    ).rejects.toThrow("gemini_http_500");
    expect(meter).not.toHaveBeenCalled();
  });

  it("classifies unparseable output and records a system log (usage may be absent)", async () => {
    const generate = vi.fn(async () => ({ text: "total garbage no json", usage: null }));
    const res = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "notify me" },
      { generate, fetchDocuments: noDocs }
    );
    expect(res).toMatchObject({ ok: false, error: "unparseable" });
    expect(systemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "aiflow_compile_failed" })
    );
  });

  it("rethrows a NON-validation error from the DB-backed document check", async () => {
    const withDoc = JSON.stringify({
      version: 1,
      trigger: { channel: "manual" },
      steps: [
        {
          id: "s1",
          type: "share_document",
          documentId: DOC_ID,
          to: "+15551230000",
          via: "sms",
          messageTemplate: "Here: {{share_url}}"
        }
      ]
    });
    const fetchDocuments = vi
      .fn<() => Promise<BusinessDocumentRow[]>>()
      .mockResolvedValueOnce([readyDoc()])
      .mockRejectedValue(new Error("db exploded"));
    const generate = generateSeq(withDoc);
    await expect(
      compileAiFlowFromDescription(
        { businessId: BIZ, description: "share it" },
        { generate, fetchDocuments }
      )
    ).rejects.toThrow("db exploded");
  });
});

describe("compileAiFlowFromDescription, self-repair & salvage", () => {
  it("repairs an invalid first draft on the second model call (usage may be absent)", async () => {
    const generate = vi
      .fn<(p: GeminiGenerateTextParams) => Promise<{ text: string; usage: { promptTokens: number; outputTokens: number } | null }>>()
      .mockResolvedValueOnce({ text: INVALID_DEFINITION_JSON, usage: null })
      .mockResolvedValueOnce({ text: VALID_DEFINITION_JSON, usage: null });
    const res = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "notify me" },
      { generate, fetchDocuments: noDocs }
    );
    expect(res).toMatchObject({ ok: true, warnings: [] });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(generate.mock.calls[1][0].userText).toContain("FAILED validation");
  });

  it("salvages when the repair output is also invalid (warnings surface)", async () => {
    const generate = generateSeq(INVALID_DEFINITION_JSON, INVALID_DEFINITION_JSON);
    const res = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "notify me" },
      { generate, fetchDocuments: noDocs }
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.warnings.length).toBeGreaterThan(0);
      expect(res.definition.steps).toHaveLength(1);
    }
    expect(systemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "aiflow_compile_salvaged" })
    );
  });

  it("salvages when the repair output is unparseable (original candidate salvaged)", async () => {
    const generate = generateSeq(INVALID_DEFINITION_JSON, "garbage");
    const res = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "notify me" },
      { generate, fetchDocuments: noDocs }
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.warnings.length).toBeGreaterThan(0);
  });

  it("meters a billed-but-empty repair call then salvages", async () => {
    const generate = vi
      .fn<(p: GeminiGenerateTextParams) => Promise<{ text: string; usage: { promptTokens: number; outputTokens: number } | null }>>()
      .mockResolvedValueOnce({
        text: INVALID_DEFINITION_JSON,
        usage: { promptTokens: 100, outputTokens: 50 }
      })
      .mockRejectedValueOnce(new GeminiEmptyError({ promptTokens: 200, outputTokens: 30 }));
    const res = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "notify me" },
      { generate, fetchDocuments: noDocs }
    );
    expect(res.ok).toBe(true);
    expect(meter).toHaveBeenCalledWith(
      expect.objectContaining({ usage: { promptTokens: 200, outputTokens: 30 }, outputChars: 0 })
    );
  });

  it("logs a transient repair failure and still salvages (Error and non-Error throws)", async () => {
    const generate = vi
      .fn<(p: GeminiGenerateTextParams) => Promise<{ text: string; usage: { promptTokens: number; outputTokens: number } | null }>>()
      .mockResolvedValueOnce({
        text: INVALID_DEFINITION_JSON,
        usage: { promptTokens: 100, outputTokens: 50 }
      })
      .mockRejectedValueOnce(new Error("gemini_http_503"));
    const res = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "notify me" },
      { generate, fetchDocuments: noDocs }
    );
    expect(res.ok).toBe(true);

    const generate2 = vi
      .fn<(p: GeminiGenerateTextParams) => Promise<{ text: string; usage: { promptTokens: number; outputTokens: number } | null }>>()
      .mockResolvedValueOnce({
        text: INVALID_DEFINITION_JSON,
        usage: { promptTokens: 100, outputTokens: 50 }
      })
      .mockRejectedValueOnce("string failure");
    const res2 = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "notify me" },
      { generate: generate2, fetchDocuments: noDocs }
    );
    expect(res2.ok).toBe(true);
  });

  it("a document-validation failure during salvage degrades to no extra warnings", async () => {
    // Candidate: a schema-invalid extra step forces the salvage path, while
    // the valid share_document step survives it, so the salvage-time
    // document re-check runs, and its thrown read is swallowed.
    const withDocAndJunk = JSON.stringify({
      version: 1,
      trigger: { channel: "manual" },
      steps: [
        {
          id: "s1",
          type: "share_document",
          documentId: DOC_ID,
          to: "+15551230000",
          via: "sms",
          messageTemplate: "Here: {{share_url}}"
        },
        { id: "s2", type: "made_up_step" }
      ]
    });
    const fetchDocuments = vi
      .fn<() => Promise<BusinessDocumentRow[]>>()
      .mockResolvedValueOnce([readyDoc()])
      .mockRejectedValue(new Error("db down mid-salvage"));
    const generate = generateSeq(withDocAndJunk, "garbage");
    const res = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "share the sheet" },
      { generate, fetchDocuments }
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.definition.steps.some((s) => s.type === "share_document")).toBe(true);
      expect(res.warnings.some((w) => w.includes("db down"))).toBe(false);
    }
  });

  it("an agent-validation failure during salvage degrades to no extra warnings", async () => {
    const withAgentAndJunk = JSON.stringify({
      version: 1,
      trigger: { channel: "manual" },
      steps: [
        {
          id: "s1",
          type: "run_agent",
          agentId: "44444444-4444-4444-8444-444444444444",
          input: "hello",
          saveAs: "out"
        },
        { id: "s2", type: "made_up_step" }
      ]
    });
    const fetchAgents = vi
      .fn<() => Promise<never[]>>()
      .mockResolvedValueOnce([])
      .mockRejectedValue(new Error("agents db down mid-salvage"));
    const generate = generateSeq(withAgentAndJunk, "garbage");
    const res = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "run my agent" },
      { generate, fetchDocuments: noDocs, fetchAgents }
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.definition.steps.some((s) => s.type === "run_agent")).toBe(true);
      expect(res.warnings.some((w) => w.includes("db down"))).toBe(false);
    }
  });

  it("returns invalid (humanized) when even salvage can't help", async () => {
    const generate = generateSeq(HOPELESS_JSON, HOPELESS_JSON);
    const res = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "notify me" },
      { generate, fetchDocuments: noDocs }
    );
    expect(res).toMatchObject({ ok: false, error: "invalid" });
    if (!res.ok) {
      expect(res.message).toContain("needs a tweak");
      expect(res.issues.length).toBeGreaterThan(0);
    }
  });

  it("share_document bindings are validated against the DB (repair fed the issue)", async () => {
    // First draft binds a document that does NOT exist → DB-backed issue →
    // repair returns a clean definition.
    const withBadDoc = JSON.stringify({
      version: 1,
      trigger: { channel: "manual" },
      steps: [
        {
          id: "s1",
          type: "share_document",
          documentId: "99999999-9999-4999-8999-999999999999",
          to: "+15551230000",
          via: "sms",
          messageTemplate: "Here: {{share_url}}"
        }
      ]
    });
    const generate = generateSeq(withBadDoc, VALID_DEFINITION_JSON);
    const res = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "share the sheet" },
      { generate, fetchDocuments: vi.fn(async () => [readyDoc()]) }
    );
    expect(res.ok).toBe(true);
    expect(generate.mock.calls[1][0].userText).toContain("FAILED validation");
  });
});

describe("invalidDraftMessage", () => {
  it("prefixes, bullets, and humanizes issues", () => {
    const msg = invalidDraftMessage(["trigger.channel: bad value"]);
    expect(msg).toContain("needs a tweak");
    expect(msg).toContain("• ");
  });
});

describe("invalidEditMessage / flowCompileModel", () => {
  it("says the flow was NOT changed and bullets the issues", () => {
    const msg = invalidEditMessage(["trigger.channel: bad value"]);
    expect(msg).toContain("NOT changed");
    expect(msg).toContain("• ");
  });
  it("flowCompileModel honors the env override and defaults to gemini-3.8-flash", () => {
    process.env.AIFLOW_COMPILE_MODEL = "gemini-custom";
    expect(flowCompileModel()).toBe("gemini-custom");
    delete process.env.AIFLOW_COMPILE_MODEL;
    expect(flowCompileModel()).toBe("gemini-3.8-flash");
  });
});

// The current definition every edit test starts from.
const CURRENT_DEFINITION = {
  version: 1,
  trigger: { channel: "manual" },
  steps: [{ id: "s1", type: "notify_owner", message: "original" }]
};

function editArgs(instructions = "change the message to 'updated'") {
  return {
    businessId: BIZ,
    flowName: "Lead follow-up",
    currentDefinition: CURRENT_DEFINITION,
    instructions
  };
}

describe("editAiFlowDefinition, configuration & happy path", () => {
  it("reports not_configured without an API key", async () => {
    delete process.env.GOOGLE_API_KEY;
    const res = await editAiFlowDefinition(editArgs(), {
      generate: vi.fn(),
      fetchDocuments: noDocs
    });
    expect(res).toMatchObject({ ok: false, error: "not_configured" });
  });

  it("edits a valid definition first try: current JSON + instructions in the prompt, metered, max reasoning", async () => {
    const generate = generateSeq(VALID_DEFINITION_JSON);
    const res = await editAiFlowDefinition(editArgs(), { generate, fetchDocuments: noDocs });
    expect(res).toMatchObject({ ok: true, warnings: [] });
    const call = generate.mock.calls[0][0];
    expect(call.userText).toContain('"Lead follow-up"');
    expect(call.userText).toContain(JSON.stringify(CURRENT_DEFINITION));
    expect(call.userText).toContain("Requested changes:");
    expect(call.userText).toContain("change the message to 'updated'");
    expect(call.model).toBe("gemini-3.8-flash");
    expect(call.thinkingLevel).toBe(FLOW_COMPILE_THINKING_LEVEL);
    expect(meter).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: BIZ, surface: "aiflow_compile" })
    );
  });

  it("offers document/agent bindings to the edit prompt (degrading on read failures)", async () => {
    const generate = generateSeq(VALID_DEFINITION_JSON);
    const res = await editAiFlowDefinition(editArgs(), {
      generate,
      fetchDocuments: vi.fn(async () => [readyDoc()]),
      fetchAgents: vi.fn(async () => {
        throw new Error("agents db down");
      })
    });
    expect(res.ok).toBe(true);
    const userText = generate.mock.calls[0][0].userText;
    expect(userText).toContain(DOC_ID);
    expect(userText).toContain("none saved");
  });
});

describe("editAiFlowDefinition, the questions envelope", () => {
  it("returns the questions the model surfaced alongside the definition", async () => {
    const generate = generateSeq(
      JSON.stringify({
        definition: JSON.parse(VALID_DEFINITION_JSON),
        questions: ["Which teammate should it text?"]
      })
    );
    const res = await editAiFlowDefinition(editArgs(), { generate, fetchDocuments: noDocs });
    expect(res).toMatchObject({ ok: true, questions: ["Which teammate should it text?"] });
  });

  it("a BARE definition still works, with no questions", async () => {
    // The prompt asks for the envelope, but a model that answers with a bare
    // definition must degrade to "nothing to ask", never to a parse failure.
    const generate = generateSeq(VALID_DEFINITION_JSON);
    const res = await editAiFlowDefinition(editArgs(), { generate, fetchDocuments: noDocs });
    expect(res).toMatchObject({ ok: true, questions: [] });
  });

  it("asks the model for the envelope and for the guesses it made", async () => {
    const generate = generateSeq(VALID_DEFINITION_JSON);
    await editAiFlowDefinition(editArgs(), { generate, fetchDocuments: noDocs });
    const { userText } = generate.mock.calls[0][0];
    expect(userText).toContain('"questions"');
    expect(userText).toContain("had to GUESS about");
  });
});

describe("editAiFlowDefinition, failure classes", () => {
  it("meters a billed-but-empty first call then rethrows", async () => {
    const generate = vi.fn(async () => {
      throw new GeminiEmptyError({ promptTokens: 500, outputTokens: 100 });
    });
    await expect(
      editAiFlowDefinition(editArgs(), { generate, fetchDocuments: noDocs })
    ).rejects.toThrow("gemini_empty");
    expect(meter).toHaveBeenCalledWith(expect.objectContaining({ outputChars: 0 }));
  });

  it("rethrows transport errors unmetered", async () => {
    const generate = vi.fn(async () => {
      throw new Error("gemini_http_500");
    });
    await expect(
      editAiFlowDefinition(editArgs(), { generate, fetchDocuments: noDocs })
    ).rejects.toThrow("gemini_http_500");
    expect(meter).not.toHaveBeenCalled();
  });

  it("classifies unparseable output, refused with 'not changed', logged", async () => {
    const generate = vi.fn(async () => ({ text: "total garbage no json", usage: null }));
    const res = await editAiFlowDefinition(editArgs(), { generate, fetchDocuments: noDocs });
    expect(res).toMatchObject({ ok: false, error: "unparseable" });
    if (!res.ok) expect(res.message).toContain("not changed");
    expect(systemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "aiflow_edit_failed" })
    );
  });

  it("rethrows a NON-validation error from the DB-backed document check", async () => {
    const withDoc = JSON.stringify({
      version: 1,
      trigger: { channel: "manual" },
      steps: [
        {
          id: "s1",
          type: "share_document",
          documentId: DOC_ID,
          to: "+15551230000",
          via: "sms",
          messageTemplate: "Here: {{share_url}}"
        }
      ]
    });
    const fetchDocuments = vi
      .fn<() => Promise<BusinessDocumentRow[]>>()
      .mockResolvedValueOnce([readyDoc()])
      .mockRejectedValue(new Error("db exploded"));
    const generate = generateSeq(withDoc);
    await expect(
      editAiFlowDefinition(editArgs(), { generate, fetchDocuments })
    ).rejects.toThrow("db exploded");
  });
});

describe("editAiFlowDefinition, self-repair, NO salvage", () => {
  it("repairs an invalid first edit on the second model call (usage may be absent)", async () => {
    const generate = vi
      .fn<(p: GeminiGenerateTextParams) => Promise<{ text: string; usage: { promptTokens: number; outputTokens: number } | null }>>()
      .mockResolvedValueOnce({ text: INVALID_DEFINITION_JSON, usage: null })
      .mockResolvedValueOnce({ text: VALID_DEFINITION_JSON, usage: null });
    const res = await editAiFlowDefinition(editArgs(), { generate, fetchDocuments: noDocs });
    expect(res).toMatchObject({ ok: true, warnings: [] });
    expect(generate).toHaveBeenCalledTimes(2);
    const repairText = generate.mock.calls[1][0].userText;
    expect(repairText).toContain("FAILED validation");
    expect(repairText).toContain('Edit the existing automation "Lead follow-up"');
    expect(repairText).toContain("Requested changes: change the message to 'updated'");
  });

  it("REFUSES a salvageable-but-invalid edit instead of salvaging (live flow untouched)", async () => {
    // The same double-invalid sequence that compile SALVAGES (bad step
    // dropped, warnings surfaced) must refuse on the edit path, an applied
    // salvage would silently drop live steps with no review.
    const generate = generateSeq(INVALID_DEFINITION_JSON, INVALID_DEFINITION_JSON);
    const res = await editAiFlowDefinition(editArgs(), { generate, fetchDocuments: noDocs });
    expect(res).toMatchObject({ ok: false, error: "invalid" });
    if (!res.ok) {
      expect(res.message).toContain("NOT changed");
      expect(res.issues.length).toBeGreaterThan(0);
    }
    expect(systemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "aiflow_edit_failed",
        message: expect.stringContaining("edit refused")
      })
    );
    expect(systemLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "aiflow_compile_salvaged" })
    );
  });

  it("refuses when the repair output is unparseable (original issues surface)", async () => {
    const generate = generateSeq(INVALID_DEFINITION_JSON, "garbage");
    const res = await editAiFlowDefinition(editArgs(), { generate, fetchDocuments: noDocs });
    expect(res).toMatchObject({ ok: false, error: "invalid" });
  });

  it("meters a billed-but-empty repair call then refuses", async () => {
    const generate = vi
      .fn<(p: GeminiGenerateTextParams) => Promise<{ text: string; usage: { promptTokens: number; outputTokens: number } | null }>>()
      .mockResolvedValueOnce({
        text: INVALID_DEFINITION_JSON,
        usage: { promptTokens: 100, outputTokens: 50 }
      })
      .mockRejectedValueOnce(new GeminiEmptyError({ promptTokens: 200, outputTokens: 30 }));
    const res = await editAiFlowDefinition(editArgs(), { generate, fetchDocuments: noDocs });
    expect(res).toMatchObject({ ok: false, error: "invalid" });
    expect(meter).toHaveBeenCalledWith(
      expect.objectContaining({ usage: { promptTokens: 200, outputTokens: 30 }, outputChars: 0 })
    );
  });

  it("logs a transient repair failure and still refuses (Error and non-Error throws)", async () => {
    const generate = vi
      .fn<(p: GeminiGenerateTextParams) => Promise<{ text: string; usage: { promptTokens: number; outputTokens: number } | null }>>()
      .mockResolvedValueOnce({
        text: INVALID_DEFINITION_JSON,
        usage: { promptTokens: 100, outputTokens: 50 }
      })
      .mockRejectedValueOnce(new Error("gemini_http_503"));
    const res = await editAiFlowDefinition(editArgs(), { generate, fetchDocuments: noDocs });
    expect(res).toMatchObject({ ok: false, error: "invalid" });

    const generate2 = vi
      .fn<(p: GeminiGenerateTextParams) => Promise<{ text: string; usage: { promptTokens: number; outputTokens: number } | null }>>()
      .mockResolvedValueOnce({
        text: INVALID_DEFINITION_JSON,
        usage: { promptTokens: 100, outputTokens: 50 }
      })
      .mockRejectedValueOnce("string failure");
    const res2 = await editAiFlowDefinition(editArgs(), {
      generate: generate2,
      fetchDocuments: noDocs
    });
    expect(res2).toMatchObject({ ok: false, error: "invalid" });
  });

  it("share_document bindings are validated against the DB (repair fed the issue)", async () => {
    const withBadDoc = JSON.stringify({
      version: 1,
      trigger: { channel: "manual" },
      steps: [
        {
          id: "s1",
          type: "share_document",
          documentId: "99999999-9999-4999-8999-999999999999",
          to: "+15551230000",
          via: "sms",
          messageTemplate: "Here: {{share_url}}"
        }
      ]
    });
    const generate = generateSeq(withBadDoc, VALID_DEFINITION_JSON);
    const res = await editAiFlowDefinition(editArgs(), {
      generate,
      fetchDocuments: vi.fn(async () => [readyDoc()])
    });
    expect(res.ok).toBe(true);
    expect(generate.mock.calls[1][0].userText).toContain("FAILED validation");
  });
});

// Mailbox bindings (send_email.fromConnectionId) are validated against the
// business's connected mailboxes, the KYP Jul 22 2026 incident: a flow saved
// with a stale connection id failed at SEND time (connection_not_found) and
// paged the owner; these pin the save/compile-time guard.
describe("mailbox bindings (fromConnectionId)", () => {
  const CONN_ID = "55555555-5555-4555-8555-555555555555";
  const outlookConn = {
    id: CONN_ID,
    business_id: BIZ,
    provider_config_key: "outlook",
    connection_id: "nango-outlook-1",
    metadata: {},
    transport: "direct" as const,
    is_active: true,
    oauth_scope: null,
    needs_reauth: false,
    last_healthy_at: null,
    reauth_email_count: 0,
    reauth_email_last_sent_at: null,
    created_at: "2026-07-01T00:00:00Z",
    updated_at: "2026-07-01T00:00:00Z"
  };
  const withMailbox = (connectionId: string) =>
    JSON.stringify({
      version: 1,
      trigger: { channel: "manual" },
      steps: [
        {
          id: "s1",
          type: "send_email",
          to: "lead@example.com",
          subject: "hello",
          body: "hi",
          fromConnectionId: connectionId
        }
      ]
    });

  it("compiles when the binding resolves to a connected mailbox", async () => {
    const fetchConnections = vi.fn(async () => [outlookConn]);
    const res = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "email new leads from my inbox" },
      { generate: generateSeq(withMailbox(CONN_ID)), fetchDocuments: noDocs, fetchConnections }
    );
    expect(res).toMatchObject({ ok: true, warnings: [] });
    expect(fetchConnections).toHaveBeenCalledWith(BIZ);
  });

  it("feeds a stale mailbox binding into the repair round (compile path)", async () => {
    const generate = generateSeq(
      withMailbox("99999999-9999-4999-8999-999999999999"),
      VALID_DEFINITION_JSON
    );
    const res = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "email new leads from my inbox" },
      { generate, fetchDocuments: noDocs, fetchConnections: vi.fn(async () => [outlookConn]) }
    );
    expect(res.ok).toBe(true);
    expect(generate.mock.calls[1][0].userText).toContain("FAILED validation");
    expect(generate.mock.calls[1][0].userText).toContain("no longer connected");
  });

  it("feeds a stale mailbox binding into the repair round (edit path)", async () => {
    const generate = generateSeq(
      withMailbox("99999999-9999-4999-8999-999999999999"),
      VALID_DEFINITION_JSON
    );
    const res = await editAiFlowDefinition(editArgs(), {
      generate,
      fetchDocuments: noDocs,
      fetchConnections: vi.fn(async () => [outlookConn])
    });
    expect(res.ok).toBe(true);
    expect(generate.mock.calls[1][0].userText).toContain("no longer connected");
  });

  it("salvage surfaces a stale mailbox binding as a warning", async () => {
    // Junk step forces schema failure → repair garbage → salvage keeps the
    // (schema-valid) send_email step; the mailbox check runs on the salvage.
    const withMailboxAndJunk = JSON.stringify({
      version: 1,
      trigger: { channel: "manual" },
      steps: [
        {
          id: "s1",
          type: "send_email",
          to: "lead@example.com",
          subject: "hello",
          body: "hi",
          fromConnectionId: "99999999-9999-4999-8999-999999999999"
        },
        { id: "s2", type: "made_up_step" }
      ]
    });
    const generate = generateSeq(withMailboxAndJunk, "garbage");
    const res = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "email new leads" },
      { generate, fetchDocuments: noDocs, fetchConnections: vi.fn(async () => []) }
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.definition.steps.some((s) => s.type === "send_email")).toBe(true);
      expect(res.warnings.some((w) => w.includes("no longer connected"))).toBe(true);
    }
  });

  it("offers connected mailboxes to the compile prompt (email providers only, labeled)", async () => {
    const fetchConnections = vi.fn(async () => [
      {
        id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        business_id: BIZ,
        provider_config_key: "outlook",
        connection_id: "n1",
        metadata: { provider_account_email: "sam@example.com" },
        transport: "direct" as const,
        is_active: true,
        oauth_scope: null,
        needs_reauth: false,
        last_healthy_at: null,
        reauth_email_count: 0,
        reauth_email_last_sent_at: null,
        created_at: "2026-07-01T00:00:00Z",
        updated_at: "2026-07-01T00:00:00Z"
      },
      {
        id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        business_id: BIZ,
        provider_config_key: "gmail",
        connection_id: "n2",
        metadata: {},
        transport: "direct" as const,
        is_active: true,
        oauth_scope: null,
        needs_reauth: false,
        last_healthy_at: null,
        reauth_email_count: 0,
        reauth_email_last_sent_at: null,
        created_at: "2026-07-02T00:00:00Z",
        updated_at: "2026-07-02T00:00:00Z"
      },
      {
        id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
        business_id: BIZ,
        provider_config_key: "outlook",
        connection_id: "n-off",
        metadata: { provider_account_email: "old@example.com" },
        transport: "direct" as const,
        is_active: false,
        oauth_scope: null,
        needs_reauth: false,
        last_healthy_at: null,
        reauth_email_count: 0,
        reauth_email_last_sent_at: null,
        created_at: "2026-07-04T00:00:00Z",
        updated_at: "2026-07-04T00:00:00Z"
      },
      {
        id: "99999999-9999-4999-8999-999999999999",
        business_id: BIZ,
        provider_config_key: "outlook",
        connection_id: "nango-dead",
        metadata: { provider_account_email: "redacted17@example.com" },
        transport: "nango" as const,
        is_active: true,
        oauth_scope: null,
        needs_reauth: false,
        last_healthy_at: null,
        reauth_email_count: 0,
        reauth_email_last_sent_at: null,
        created_at: "2026-07-05T00:00:00Z",
        updated_at: "2026-07-05T00:00:00Z"
      },
      {
        id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
        business_id: BIZ,
        provider_config_key: "zoom",
        connection_id: "n3",
        metadata: {},
        transport: "direct" as const,
        is_active: true,
        oauth_scope: null,
        needs_reauth: false,
        last_healthy_at: null,
        reauth_email_count: 0,
        reauth_email_last_sent_at: null,
        created_at: "2026-07-03T00:00:00Z",
        updated_at: "2026-07-03T00:00:00Z"
      }
    ]);
    const generate = generateSeq(VALID_DEFINITION_JSON);
    const res = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "email new leads from my inbox" },
      { generate, fetchDocuments: noDocs, fetchConnections }
    );
    expect(res.ok).toBe(true);
    const userText = generate.mock.calls[0][0].userText;
    expect(userText).toContain(
      "- connectionId: cccccccc-cccc-4ccc-8ccc-cccccccccccc, sam@example.com (outlook)"
    );
    // Legacy row without identity metadata falls back to the provider key.
    expect(userText).toContain("- connectionId: dddddddd-dddd-4ddd-8ddd-dddddddddddd, gmail");
    // Non-email connections never reach the mailbox block.
    expect(userText).not.toContain("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee");
    // A deactivated mailbox is not a choice the model may bind.
    expect(userText).not.toContain("ffffffff-ffff-4fff-8fff-ffffffffffff");
    expect(userText).not.toContain("old@example.com");
    // An ACTIVE nango-transport mailbox is dead and is not offered to the model.
    expect(userText).not.toContain("99999999-9999-4999-8999-999999999999");
    expect(userText).not.toContain("redacted17@example.com");
  });

  it("compiles without mailboxes when the connections read fails (edit path shows the sentinel)", async () => {
    const failing = vi.fn(async () => {
      throw new Error("connections db down");
    });
    const generate = generateSeq(VALID_DEFINITION_JSON);
    const res = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "notify me" },
      { generate, fetchDocuments: noDocs, fetchConnections: failing }
    );
    expect(res.ok).toBe(true);
    expect(generate.mock.calls[0][0].userText).toContain("AVAILABLE MAILBOXES: (none connected");

    const generate2 = generateSeq(VALID_DEFINITION_JSON);
    const res2 = await editAiFlowDefinition(editArgs(), {
      generate: generate2,
      fetchDocuments: noDocs,
      fetchConnections: failing
    });
    expect(res2.ok).toBe(true);
    expect(generate2.mock.calls[0][0].userText).toContain("AVAILABLE MAILBOXES: (none connected");

    // Non-Error throws degrade identically.
    const res3 = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "notify me" },
      {
        generate: generateSeq(VALID_DEFINITION_JSON),
        fetchDocuments: noDocs,
        fetchConnections: vi.fn(async () => {
          throw "string failure";
        })
      }
    );
    expect(res3.ok).toBe(true);
  });

  it("a mailbox-validation failure during salvage degrades to no extra warnings", async () => {
    const withMailboxAndJunk = JSON.stringify({
      version: 1,
      trigger: { channel: "manual" },
      steps: [
        {
          id: "s1",
          type: "send_email",
          to: "lead@example.com",
          subject: "hello",
          body: "hi",
          fromConnectionId: CONN_ID
        },
        { id: "s2", type: "made_up_step" }
      ]
    });
    const generate = generateSeq(withMailboxAndJunk, "garbage");
    const res = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "email new leads" },
      {
        generate,
        fetchDocuments: noDocs,
        fetchConnections: vi.fn(async () => {
          throw new Error("connections db down mid-salvage");
        })
      }
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.definition.steps.some((s) => s.type === "send_email")).toBe(true);
      expect(res.warnings.some((w) => w.includes("db down"))).toBe(false);
    }
  });
});
