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
    expect(generate.mock.calls[0][0].userText).toContain("BUSINESS TIMEZONE: (none on file)");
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
    expect(generate.mock.calls[0][0].userText).toContain("BUSINESS TIMEZONE:");
    expect(generate.mock.calls[1][0].userText).toContain("BUSINESS TIMEZONE:");
  });

  it("names America/Toronto on the compile and repair prompts", async () => {
    const fetchTimezone = vi.fn(async () => "America/Toronto");
    const generate = vi
      .fn<(p: GeminiGenerateTextParams) => Promise<{ text: string; usage: null }>>()
      .mockResolvedValueOnce({ text: INVALID_DEFINITION_JSON, usage: null })
      .mockResolvedValueOnce({ text: VALID_DEFINITION_JSON, usage: null });
    const res = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "notify me" },
      { generate, fetchDocuments: noDocs, fetchTimezone }
    );
    expect(res.ok).toBe(true);
    expect(fetchTimezone).toHaveBeenCalledWith(BIZ);
    expect(generate.mock.calls[0][0].userText).toContain("BUSINESS TIMEZONE: America/Toronto");
    expect(generate.mock.calls[1][0].userText).toContain("BUSINESS TIMEZONE: America/Toronto");
    expect(generate.mock.calls[0][0].userText).toContain("Do not copy an example zone");
  });

  it("treats a blank timezone and a non-Error timezone failure as none on file", async () => {
    const blank = generateSeq(VALID_DEFINITION_JSON);
    const blankRes = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "notify me" },
      { generate: blank, fetchDocuments: noDocs, fetchTimezone: async () => "   " }
    );
    expect(blankRes.ok).toBe(true);
    expect(blank.mock.calls[0][0].userText).toContain("BUSINESS TIMEZONE: (none on file)");

    const nullZone = generateSeq(VALID_DEFINITION_JSON);
    const nullRes = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "notify me" },
      { generate: nullZone, fetchDocuments: noDocs, fetchTimezone: async () => null }
    );
    expect(nullRes.ok).toBe(true);
    expect(nullZone.mock.calls[0][0].userText).toContain("BUSINESS TIMEZONE: (none on file)");

    const down = generateSeq(VALID_DEFINITION_JSON);
    const downRes = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "notify me" },
      {
        generate: down,
        fetchDocuments: noDocs,
        fetchTimezone: async () => {
          throw "timezone down";
        }
      }
    );
    expect(downRes.ok).toBe(true);
    expect(down.mock.calls[0][0].userText).toContain("BUSINESS TIMEZONE: (none on file)");

    const errZone = generateSeq(VALID_DEFINITION_JSON);
    const errRes = await compileAiFlowFromDescription(
      { businessId: BIZ, description: "notify me" },
      {
        generate: errZone,
        fetchDocuments: noDocs,
        fetchTimezone: async () => {
          throw new Error("timezone db down");
        }
      }
    );
    expect(errRes.ok).toBe(true);
    expect(errZone.mock.calls[0][0].userText).toContain("BUSINESS TIMEZONE: (none on file)");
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
    expect(call.userText).toContain("BUSINESS TIMEZONE:");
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

const TWO_STEP_DEFINITION = {
  version: 1,
  trigger: { channel: "manual" },
  options: { suppressDefaultReply: true },
  steps: [
    { id: "s1", type: "notify_owner", message: "original" },
    { id: "s2", type: "send_sms", to: "+15551230000", body: "keep me" }
  ]
};

function stepPatchJson(patch: unknown, questions: string[] = []): string {
  return JSON.stringify({ patch, questions });
}

const S1_PATCH_JSON = stepPatchJson({
  replace: { s1: { id: "s1", type: "notify_owner", message: "updated" } }
});

function quietFetchers() {
  return {
    fetchDocuments: noDocs,
    fetchAgents: vi.fn(async () => []),
    fetchConnections: vi.fn(async () => [])
  };
}

function holdWait() {
  const pending: Array<() => void> = [];
  const wait = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        pending.push(resolve);
      })
  );
  return {
    wait,
    get pendingCount() {
      return pending.length;
    },
    releaseNext() {
      const release = pending.shift();
      if (!release) throw new Error("no pending debounce wait");
      release();
    }
  };
}

describe("editAiFlowDefinition step patch (dashboard chat, every business)", () => {
  function patchCall(
    instructions: string,
    flowId: string,
    currentDefinition: unknown = TWO_STEP_DEFINITION
  ) {
    return {
      businessId: BIZ,
      flowName: "Lead follow-up",
      currentDefinition,
      instructions,
      mode: "step_patch" as const,
      flowId
    };
  }

  it("reports not_configured before any debounce, and accepts GEMINI_API_KEY alone", async () => {
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
    const generate = vi.fn();
    const res = await editAiFlowDefinition(patchCall("change it", "flow-key"), {
      generate,
      ...quietFetchers()
    });
    expect(res).toMatchObject({ ok: false, error: "not_configured" });
    expect(generate).not.toHaveBeenCalled();

    process.env.GEMINI_API_KEY = "alt";
    const ok = generateSeq(S1_PATCH_JSON);
    const res2 = await editAiFlowDefinition(patchCall("change it", "flow-gemini"), {
      generate: ok,
      ...quietFetchers(),
      wait: async () => undefined
    });
    expect(res2.ok).toBe(true);
  });

  it("patches only the named step, asks for a patch, and caps the output", async () => {
    const generate = generateSeq(S1_PATCH_JSON);
    const res = await editAiFlowDefinition(patchCall("change the message to 'updated'", "flow-happy"), {
      generate,
      fetchDocuments: vi.fn(async () => [readyDoc()]),
      fetchAgents: vi.fn(async () => []),
      fetchConnections: vi.fn(async () => []),
      wait: async () => undefined
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.definition.steps).toEqual([
      { id: "s1", type: "notify_owner", message: "updated" },
      { id: "s2", type: "send_sms", to: "+15551230000", body: "keep me" }
    ]);
    expect(res.definition.options).toEqual({ suppressDefaultReply: true });
    expect(res.questions).toEqual([]);
    const call = generate.mock.calls[0][0];
    expect(call.maxOutputTokens).toBe(8192);
    expect(call.systemInstruction).toContain("STEP PATCH OUTPUT");
    expect(call.userText).toContain("STEP PATCH");
    expect(call.userText).toContain("BUSINESS TIMEZONE:");
    expect(call.userText).toContain(JSON.stringify(TWO_STEP_DEFINITION));
    expect(call.userText).toContain("change the message to 'updated'");
    expect(call.userText).toContain(DOC_ID);
    expect(call.thinkingLevel).toBe(FLOW_COMPILE_THINKING_LEVEL);
    expect(meter).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: BIZ, surface: "aiflow_compile" })
    );
    expect(systemLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "aiflow_edit_patch_fallback" })
    );
  });

  it("returns the patch's questions without rebuilding", async () => {
    const generate = generateSeq(
      stepPatchJson(
        { replace: { s1: { id: "s1", type: "notify_owner", message: "updated" } } },
        ["Which teammate should it text?"]
      )
    );
    const res = await editAiFlowDefinition(patchCall("text someone", "flow-questions"), {
      generate,
      ...quietFetchers(),
      wait: async () => undefined
    });
    expect(res).toMatchObject({
      ok: true,
      questions: ["Which teammate should it text?"]
    });
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("logs a null flow id when a patch with no flow id falls back", async () => {
    const generate = generateSeq("not json", VALID_DEFINITION_JSON);
    const res = await editAiFlowDefinition(
      { ...editArgs("change the ask"), mode: "step_patch", currentDefinition: TWO_STEP_DEFINITION },
      { generate, ...quietFetchers() }
    );
    expect(res.ok).toBe(true);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(systemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "aiflow_edit_patch_fallback",
        payload: expect.objectContaining({
          flowId: null,
          reason: "unparseable_patch",
          issues: null
        })
      })
    );
  });

  it("skips the debounce when no flow id is present", async () => {
    const generate = generateSeq(S1_PATCH_JSON, S1_PATCH_JSON);
    const wait = vi.fn(async () => undefined);
    const first = await editAiFlowDefinition(
      { ...patchCall("one", ""), flowId: "   " },
      { generate, ...quietFetchers(), wait }
    );
    const second = await editAiFlowDefinition(
      { ...editArgs("two"), mode: "step_patch", currentDefinition: TWO_STEP_DEFINITION },
      { generate, ...quietFetchers(), wait }
    );
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(wait).not.toHaveBeenCalled();
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it("falls back to a full rebuild when the patched definition fails validation", async () => {
    const badPatch = stepPatchJson({
      replace: { s1: { id: "s1", type: "made_up_step" } }
    });
    const generate = generateSeq(badPatch, VALID_DEFINITION_JSON);
    const res = await editAiFlowDefinition(patchCall("change the first step", "flow-fallback"), {
      generate,
      ...quietFetchers(),
      wait: async () => undefined
    });
    expect(res).toMatchObject({ ok: true, warnings: [] });
    if (!res.ok) return;
    expect(res.definition.steps).toEqual([{ id: "s1", type: "notify_owner", message: "hi" }]);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(generate.mock.calls[0][0].maxOutputTokens).toBe(8192);
    expect(generate.mock.calls[0][0].userText).toContain("STEP PATCH");
    expect(generate.mock.calls[1][0].maxOutputTokens).toBe(32000);
    expect(generate.mock.calls[1][0].userText).toContain("FULL updated");
    expect(generate.mock.calls[1][0].userText).toContain("change the first step");
    expect(systemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "aiflow_edit_patch_fallback",
        payload: expect.objectContaining({
          reason: "invalid_definition",
          flowId: "flow-fallback"
        })
      })
    );
    expect(meter).toHaveBeenCalledTimes(2);
  });

  it("falls back when the patch does not parse, does not apply, or is a bare definition", async () => {
    const unparseable = generateSeq("total garbage no json", VALID_DEFINITION_JSON);
    const res = await editAiFlowDefinition(patchCall("reword it", "flow-garbage"), {
      generate: unparseable,
      ...quietFetchers(),
      wait: async () => undefined
    });
    expect(res.ok).toBe(true);
    expect(unparseable.mock.calls[1][0].userText).toContain("FULL updated");
    expect(systemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ reason: "unparseable_patch" })
      })
    );

    const missing = generateSeq(
      stepPatchJson({
        replace: { missing: { id: "missing", type: "notify_owner", message: "x" } }
      }),
      VALID_DEFINITION_JSON
    );
    const res2 = await editAiFlowDefinition(patchCall("reword a step", "flow-missing"), {
      generate: missing,
      ...quietFetchers(),
      wait: async () => undefined
    });
    expect(res2.ok).toBe(true);
    expect(systemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ reason: "replace_id_missing" })
      })
    );

    const bare = generateSeq(VALID_DEFINITION_JSON, VALID_DEFINITION_JSON);
    const res3 = await editAiFlowDefinition(patchCall("reword it again", "flow-bare"), {
      generate: bare,
      ...quietFetchers(),
      wait: async () => undefined
    });
    expect(res3.ok).toBe(true);
    expect(bare).toHaveBeenCalledTimes(2);
  });

  it("returns the full rebuild's refusal when the fallback also fails validation", async () => {
    const generate = generateSeq(
      "not json",
      INVALID_DEFINITION_JSON,
      INVALID_DEFINITION_JSON
    );
    const res = await editAiFlowDefinition(patchCall("break it", "flow-both-fail"), {
      generate,
      ...quietFetchers(),
      wait: async () => undefined
    });
    expect(res).toMatchObject({ ok: false, error: "invalid" });
    if (!res.ok) expect(res.message).toContain("NOT changed");
    expect(generate).toHaveBeenCalledTimes(3);
  });

  it("rethrows a lookup failure while validating the patch, without rebuilding", async () => {
    const withDoc = stepPatchJson({
      replace: {
        s1: {
          id: "s1",
          type: "share_document",
          documentId: DOC_ID,
          to: "+15551230000",
          via: "sms",
          messageTemplate: "Here: {{share_url}}"
        }
      }
    });
    const fetchDocuments = vi.fn(async () => {
      throw new Error("db exploded");
    });
    const generate = generateSeq(withDoc);
    await expect(
      editAiFlowDefinition(patchCall("share the sheet", "flow-db"), {
        generate,
        fetchDocuments,
        fetchAgents: vi.fn(async () => []),
        fetchConnections: vi.fn(async () => []),
        wait: async () => undefined
      })
    ).rejects.toThrow("db exploded");
    expect(generate).toHaveBeenCalledTimes(1);
    expect(systemLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "aiflow_edit_patch_fallback" })
    );
  });

  it("meters a billed-but-empty patch call and rethrows, with no rebuild", async () => {
    const generate = vi.fn(async () => {
      throw new GeminiEmptyError({ promptTokens: 500, outputTokens: 100 });
    });
    await expect(
      editAiFlowDefinition(patchCall("change it", "flow-empty"), {
        generate,
        ...quietFetchers(),
        wait: async () => undefined
      })
    ).rejects.toThrow("gemini_empty");
    expect(meter).toHaveBeenCalledWith(expect.objectContaining({ outputChars: 0 }));
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("rethrows a patch transport error unmetered", async () => {
    const generate = vi.fn(async () => {
      throw new Error("gemini_http_500");
    });
    await expect(
      editAiFlowDefinition(patchCall("change it", "flow-transport"), {
        generate,
        ...quietFetchers(),
        wait: async () => undefined
      })
    ).rejects.toThrow("gemini_http_500");
    expect(meter).not.toHaveBeenCalled();
  });

  it("batches edits of the same flow that arrive within the debounce window", async () => {
    const held = holdWait();
    const generate = generateSeq(S1_PATCH_JSON);
    const deps = { generate, ...quietFetchers(), wait: held.wait };
    const first = editAiFlowDefinition(patchCall("change the greeting", "flow-batch"), deps);
    const second = editAiFlowDefinition(patchCall("also shorten it", "flow-batch"), deps);
    expect(held.pendingCount).toBe(1);
    expect(generate).not.toHaveBeenCalled();
    held.releaseNext();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(b);
    expect(a.ok).toBe(true);
    expect(generate).toHaveBeenCalledTimes(1);
    const userText = generate.mock.calls[0][0].userText as string;
    expect(userText).toContain("1. change the greeting");
    expect(userText).toContain("2. also shorten it");
    expect(held.wait).toHaveBeenCalledWith(3000);
  });

  it("does not batch a later edit, a different flow, a different business, or a changed definition", async () => {
    const held = holdWait();
    const generate = generateSeq(
      S1_PATCH_JSON,
      S1_PATCH_JSON,
      S1_PATCH_JSON,
      S1_PATCH_JSON,
      S1_PATCH_JSON,
      S1_PATCH_JSON
    );
    const deps = { generate, ...quietFetchers(), wait: held.wait };

    const first = editAiFlowDefinition(patchCall("first wording", "flow-window"), deps);
    held.releaseNext();
    await first;

    const later = editAiFlowDefinition(patchCall("second wording", "flow-window"), deps);
    held.releaseNext();
    await later;

    const otherFlow = editAiFlowDefinition(patchCall("other flow", "flow-other"), deps);
    const otherBiz = editAiFlowDefinition(
      { ...patchCall("other business", "flow-other"), businessId: "33333333-3333-4333-8333-333333333333" },
      deps
    );
    expect(held.pendingCount).toBe(2);
    held.releaseNext();
    held.releaseNext();
    await Promise.all([otherFlow, otherBiz]);

    const changed = {
      ...TWO_STEP_DEFINITION,
      steps: [
        { id: "s1", type: "notify_owner", message: "already different" },
        TWO_STEP_DEFINITION.steps[1]
      ]
    };
    const before = editAiFlowDefinition(patchCall("against the old tree", "flow-drift"), deps);
    const after = editAiFlowDefinition(patchCall("against the new tree", "flow-drift", changed), deps);
    expect(held.pendingCount).toBe(2);
    held.releaseNext();
    held.releaseNext();
    await Promise.all([before, after]);

    expect(generate).toHaveBeenCalledTimes(6);
    const texts = generate.mock.calls.map((call) => call[0].userText as string);
    expect(texts[0]).toContain("first wording");
    expect(texts[0]).not.toContain("1. first wording");
    expect(texts[1]).toContain("second wording");
    expect(texts[2]).toContain("other flow");
    expect(texts[3]).toContain("other business");
    expect(texts[4]).toContain("against the old tree");
    expect(texts[4]).not.toContain("against the new tree");
    expect(texts[5]).toContain("against the new tree");
  });

  it("starts a new compile when an edit arrives while the model call is in flight", async () => {
    const held = holdWait();
    let releaseGenerate!: () => void;
    const generateGate = new Promise<void>((resolve) => {
      releaseGenerate = resolve;
    });
    const generate = vi.fn<(p: GeminiGenerateTextParams) => Promise<{ text: string; usage: { promptTokens: number; outputTokens: number } }>>(
      async () => {
        if (generate.mock.calls.length === 1) await generateGate;
        return { text: S1_PATCH_JSON, usage: { promptTokens: 10, outputTokens: 10 } };
      }
    );
    const deps = { generate, ...quietFetchers(), wait: held.wait };
    const first = editAiFlowDefinition(patchCall("one", "flow-inflight"), deps);
    const second = editAiFlowDefinition(patchCall("two", "flow-inflight"), deps);
    held.releaseNext();
    await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
    const third = editAiFlowDefinition(patchCall("three", "flow-inflight"), deps);
    expect(held.pendingCount).toBe(1);
    expect(generate).toHaveBeenCalledTimes(1);
    releaseGenerate();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(b);
    expect(a.ok).toBe(true);
    const firstText = generate.mock.calls[0][0].userText as string;
    expect(firstText).toContain("1. one");
    expect(firstText).toContain("2. two");
    expect(firstText).not.toContain("three");
    held.releaseNext();
    const c = await third;
    expect(c.ok).toBe(true);
    expect(generate).toHaveBeenCalledTimes(2);
    const secondText = generate.mock.calls[1][0].userText as string;
    expect(secondText).toContain("three");
    expect(secondText).not.toContain("1. one");
  });

  it("drops the batch when the debounce wait throws, so the next edit is not stuck", async () => {
    const generate = vi.fn();
    const wait = vi.fn(async () => {
      throw new Error("timer failed");
    });
    await expect(
      editAiFlowDefinition(patchCall("one", "flow-wait-throw"), {
        generate,
        ...quietFetchers(),
        wait
      })
    ).rejects.toThrow("timer failed");
    expect(generate).not.toHaveBeenCalled();

    const generate2 = generateSeq(S1_PATCH_JSON);
    const res = await editAiFlowDefinition(patchCall("two", "flow-wait-throw"), {
      generate: generate2,
      ...quietFetchers(),
      wait: async () => undefined
    });
    expect(res.ok).toBe(true);
    expect(generate2).toHaveBeenCalledTimes(1);
  });

  it("rejects every waiter when the shared compile throws", async () => {
    const held = holdWait();
    const generate = vi.fn<(p: GeminiGenerateTextParams) => Promise<{ text: string; usage: null }>>(async () => {
      throw new Error("gemini_http_503");
    });
    const deps = { generate, ...quietFetchers(), wait: held.wait };
    const first = editAiFlowDefinition(patchCall("one", "flow-throw"), deps);
    const second = editAiFlowDefinition(patchCall("two", "flow-throw"), deps);
    held.releaseNext();
    const settled = await Promise.allSettled([first, second]);
    expect(settled[0].status).toBe("rejected");
    expect(settled[1].status).toBe("rejected");
    if (settled[0].status === "rejected") expect(settled[0].reason).toBeInstanceOf(Error);
    expect(generate).toHaveBeenCalledTimes(1);
    const userText = generate.mock.calls[0][0].userText as string;
    expect(userText).toContain("1. one");
    expect(userText).toContain("2. two");
  });
});
