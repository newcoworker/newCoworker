/**
 * Tests for per-conversation brand separation on the webchat engine
 * (src/lib/webchat/gemini-engine.ts).
 *
 * A tenant with two brands in one brain (HQ + Fillrate) must give each
 * webchat session only its own brand's sections. These tests prove the
 * wiring end to end through runWebchatGeminiTurn: the brand resolves
 * from the session's evidence (the visitor's captured phone, then the
 * brand already stored on the session row), the system instruction
 * carries only that brand's sections, and the resolved brand is
 * persisted on the webchat_sessions row so later turns stay
 * consistent. An HQ session never sees Fillrate text or persona.
 */
import { describe, expect, it, vi } from "vitest";
import {
  runWebchatGeminiTurn,
  type WebchatGeminiTurnDeps,
  type WebchatJobInputMessage
} from "@/lib/webchat/gemini-engine";
import { BRAND_POLICY_GUARD_LINE } from "@/lib/brand-sections";
import { parseBrandConfig } from "@/lib/brand-config";
import type { GeminiChatStepResult } from "@/lib/gemini-chat";
import type { WebchatSessionRow } from "@/lib/webchat/db";
import type { ConfigRow } from "@/lib/db/configs";
import type { ChatSpendSnapshot } from "@/lib/db/chat-usage";

const BIZ = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "33333333-3333-4333-8333-333333333333";
const PHONE = "+16025550199";

const BRAND_CONFIG = parseBrandConfig({
  brands: [
    {
      key: "fillrate",
      displayName: "Fillrate",
      tagMapping: { "fillrate-lead": "fillrate" },
      personaNames: ["Samantha"]
    },
    { key: "hq", displayName: "HQ" }
  ]
})!;

const CONFIG: ConfigRow = {
  business_id: BIZ,
  soul_md: [
    "You are the owner's assistant: warm, concise, helpful.",
    "",
    "<!-- fillrate-brand:soul:start -->",
    "## Second business: Fillrate",
    "",
    "Samantha from Fillrate speaks first on Fillrate calls.",
    "<!-- fillrate-brand:soul:end -->"
  ].join("\n"),
  identity_md: [
    "Business Name: HQ",
    "We help businesses grow.",
    "",
    "<!-- fillrate-brand:identity:start -->",
    "## Second business: Fillrate",
    "",
    "Fillrate books fit calls. Samantha from Fillrate handles them.",
    "<!-- fillrate-brand:identity:end -->"
  ].join("\n"),
  memory_md: "",
  website_md: "",
  profile_md: "",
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
  { role: "user", content: "[Webchat] Tell me about a fit call." }
];

function session(overrides: Partial<WebchatSessionRow> = {}): WebchatSessionRow {
  return {
    id: SESSION_ID,
    business_id: BIZ,
    session_token_sha256: "sha256",
    visitor_name: "Jane Doe",
    visitor_email: null,
    visitor_phone: PHONE,
    rowboat_conversation_id: null,
    rowboat_state: null,
    last_seen_at: "2026-07-14T20:00:00Z",
    created_at: "2026-07-14T19:00:00Z",
    ...overrides
  };
}

function textStep(text: string): GeminiChatStepResult {
  return {
    text,
    functionCalls: [],
    modelContent: { role: "model", parts: [{ text }] },
    usage: { promptTokens: 100, outputTokens: 20 }
  };
}

function makeDeps(overrides: Partial<WebchatGeminiTurnDeps> = {}) {
  return {
    fetchConfig: vi.fn(async () => CONFIG),
    fetchDocuments: vi.fn(async () => []),
    getSpendSnapshot: vi.fn(async () => SNAPSHOT_UNDER),
    chatStep: vi.fn(async () => textStep("Happy to help.")),
    executeTool: vi.fn(async () => ({ ok: true, data: {} })), // pragma: allowlist secret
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
    fetchBrandConfig: vi.fn(async () => BRAND_CONFIG),
    fetchContactBrandSignals: vi.fn(async () => ({ tags: [], leadSource: null })),
    fetchSession: vi.fn(async () => session()),
    persistSessionBrand: vi.fn(async () => undefined),
    ...overrides
  };
}

async function systemInstructionFor(
  overrides: Partial<WebchatGeminiTurnDeps> = {},
  sessionId: string | null | undefined = SESSION_ID
): Promise<string> {
  const deps = makeDeps(overrides);
  await runWebchatGeminiTurn(
    { businessId: BIZ, inputMessages: INPUT, tier: "enterprise", sessionId },
    deps
  );
  const step = vi.mocked(deps.chatStep).mock.calls[0][0];
  return step.systemInstruction as string;
}

describe("Webchat brand attribution", () => {
  it("an HQ session never contains Fillrate fenced text or persona", async () => {
    const instruction = await systemInstructionFor();
    expect(instruction).toContain("Business Name: HQ");
    expect(instruction).not.toContain("Samantha from Fillrate");
    expect(instruction).not.toContain("Fillrate books fit calls");
    expect(instruction).not.toContain("Second business: Fillrate");
    expect(instruction).toContain(BRAND_POLICY_GUARD_LINE);
  });

  it("a display-name heading matches when the resolved key differs from the heading", async () => {
    const vfmConfig = parseBrandConfig({
      brands: [
        { key: "vfm", displayName: "Vantage Flow Media", tagMapping: { "vfm-lead": "vfm" } },
        { key: "kyp", displayName: "KYP Ads" }
      ]
    })!;
    const config: ConfigRow = {
      ...CONFIG,
      soul_md: [
        "Shared soul.",
        "",
        "## Second business: Vantage Flow Media",
        "",
        "Vantage Flow Media is month-to-month.",
        "",
        "## Second business: KYP Ads",
        "",
        "KYP Ads runs the ads."
      ].join("\n"),
      identity_md: "Business Name: HQ"
    };
    const deps = makeDeps({
      fetchConfig: vi.fn(async () => config),
      fetchBrandConfig: vi.fn(async () => vfmConfig),
      fetchContactBrandSignals: vi.fn(async () => ({ tags: ["vfm-lead"], leadSource: null }))
    });
    const instruction = await systemInstructionFor(deps);
    expect(instruction).toContain("Vantage Flow Media is month-to-month.");
    expect(instruction).not.toContain("KYP Ads runs the ads.");
    expect(instruction).not.toContain(BRAND_POLICY_GUARD_LINE);
    expect(deps.persistSessionBrand).toHaveBeenCalledWith(SESSION_ID, "vfm");
  });

  it("coerces a typed visitor phone to E.164 before the contact lookup", async () => {
    const fetchContactBrandSignals = vi.fn(async () => ({
      tags: ["fillrate-lead"],
      leadSource: null
    }));
    const deps = makeDeps({
      fetchContactBrandSignals,
      fetchSession: vi.fn(async () => session({ visitor_phone: "(602) 555-0199" }))
    });
    const instruction = await systemInstructionFor(deps);
    expect(fetchContactBrandSignals).toHaveBeenCalledWith(BIZ, "+16025550199");
    expect(instruction).toContain("Samantha from Fillrate");
    expect(deps.persistSessionBrand).toHaveBeenCalledWith(SESSION_ID, "fillrate");
  });

  it("skips the contact lookup when the visitor phone cannot be coerced", async () => {
    const fetchContactBrandSignals = vi.fn(async () => ({
      tags: ["fillrate-lead"],
      leadSource: null
    }));
    const deps = makeDeps({
      fetchContactBrandSignals,
      fetchSession: vi.fn(async () => session({ visitor_phone: "not a phone, or(id.eq.1)" }))
    });
    const instruction = await systemInstructionFor(deps);
    expect(fetchContactBrandSignals).not.toHaveBeenCalled();
    expect(instruction).not.toContain("Samantha from Fillrate");
    expect(instruction).toContain(BRAND_POLICY_GUARD_LINE);
    expect(deps.persistSessionBrand).not.toHaveBeenCalled();
  });

  it("a Fillrate-tagged contact gets the Fillrate sections", async () => {
    const deps = makeDeps({
      fetchContactBrandSignals: vi.fn(async () => ({ tags: ["fillrate-lead"], leadSource: null }))
    });
    const instruction = await systemInstructionFor(deps);
    expect(instruction).toContain("Samantha from Fillrate");
    expect(instruction).toContain("Fillrate books fit calls");
    expect(instruction).not.toContain(BRAND_POLICY_GUARD_LINE);
    expect(deps.persistSessionBrand).toHaveBeenCalledWith(SESSION_ID, "fillrate");
  });

  it("a stored brand is read back on later turns", async () => {
    const instruction = await systemInstructionFor({
      fetchSession: vi.fn(async () => session({ visitor_phone: null, brand: "fillrate" }))
    });
    expect(instruction).toContain("Samantha from Fillrate");
  });

  it("does not persist when the resolved brand already matches the stored brand", async () => {
    const deps = makeDeps({
      fetchContactBrandSignals: vi.fn(async () => ({ tags: ["fillrate-lead"], leadSource: null })),
      fetchSession: vi.fn(async () => session({ brand: "fillrate" }))
    });
    await systemInstructionFor(deps);
    expect(deps.persistSessionBrand).not.toHaveBeenCalled();
  });

  it("does not persist when no brand resolves", async () => {
    const deps = makeDeps({ fetchBrandConfig: vi.fn(async () => null) });
    const instruction = await systemInstructionFor(deps);
    expect(instruction).not.toContain("Samantha from Fillrate");
    expect(deps.persistSessionBrand).not.toHaveBeenCalled();
  });

  it("a brand-config read failure degrades to the primary brand and the turn still succeeds", async () => {
    const deps = makeDeps({
      fetchBrandConfig: vi.fn(async () => {
        throw new Error("db down");
      })
    });
    const res = await runWebchatGeminiTurn(
      { businessId: BIZ, inputMessages: INPUT, tier: "enterprise", sessionId: SESSION_ID },
      deps
    );
    expect(res.reply).toContain("Happy to help");
    const step = vi.mocked(deps.chatStep).mock.calls[0][0];
    const instruction = step.systemInstruction as string;
    expect(instruction).not.toContain("Samantha from Fillrate");
    expect(instruction).toContain(BRAND_POLICY_GUARD_LINE);
    expect(deps.persistSessionBrand).not.toHaveBeenCalled();
  });

  it("a non-Error brand-config rejection still degrades to the primary brand", async () => {
    const deps = makeDeps({
      fetchBrandConfig: vi.fn(async () => {
        throw "boom";
      })
    });
    const res = await runWebchatGeminiTurn(
      { businessId: BIZ, inputMessages: INPUT, tier: "enterprise", sessionId: SESSION_ID },
      deps
    );
    expect(res.reply).toContain("Happy to help");
    const step = vi.mocked(deps.chatStep).mock.calls[0][0];
    expect((step.systemInstruction as string).includes("Samantha from Fillrate")).toBe(false);
  });

  it("a brand persist failure never fails the turn", async () => {
    const deps = makeDeps({
      fetchContactBrandSignals: vi.fn(async () => ({ tags: ["fillrate-lead"], leadSource: null })),
      persistSessionBrand: vi.fn(async () => {
        throw new Error("db down");
      })
    });
    const res = await runWebchatGeminiTurn(
      { businessId: BIZ, inputMessages: INPUT, tier: "enterprise", sessionId: SESSION_ID },
      deps
    );
    expect(res.reply).toContain("Happy to help");
  });

  it("a non-Error brand persist rejection never fails the turn", async () => {
    const deps = makeDeps({
      fetchContactBrandSignals: vi.fn(async () => ({ tags: ["fillrate-lead"], leadSource: null })),
      persistSessionBrand: vi.fn(async () => {
        throw "boom";
      })
    });
    const res = await runWebchatGeminiTurn(
      { businessId: BIZ, inputMessages: INPUT, tier: "enterprise", sessionId: SESSION_ID },
      deps
    );
    expect(res.reply).toContain("Happy to help");
  });

  it("skips the contact lookup when the session has no phone", async () => {
    const deps = makeDeps({
      fetchSession: vi.fn(async () => session({ visitor_phone: null }))
    });
    const instruction = await systemInstructionFor(deps);
    expect(deps.fetchContactBrandSignals).not.toHaveBeenCalled();
    expect(instruction).not.toContain("Samantha from Fillrate");
  });

  it("skips the session read entirely when there is no session id", async () => {
    const deps = makeDeps();
    const instruction = await systemInstructionFor(deps, null);
    expect(deps.fetchSession).not.toHaveBeenCalled();
    expect(deps.persistSessionBrand).not.toHaveBeenCalled();
    expect(instruction).not.toContain("Samantha from Fillrate");
    expect(instruction).toContain(BRAND_POLICY_GUARD_LINE);
  });

  it("a missing session row degrades to the primary brand", async () => {
    const deps = makeDeps({ fetchSession: vi.fn(async () => null) });
    const instruction = await systemInstructionFor(deps);
    expect(instruction).not.toContain("Samantha from Fillrate");
    expect(deps.persistSessionBrand).not.toHaveBeenCalled();
  });

  it("a session read failure degrades to the primary brand and the turn still succeeds", async () => {
    const deps = makeDeps({
      fetchSession: vi.fn(async () => {
        throw new Error("db down");
      })
    });
    const res = await runWebchatGeminiTurn(
      { businessId: BIZ, inputMessages: INPUT, tier: "enterprise", sessionId: SESSION_ID },
      deps
    );
    expect(res.reply).toContain("Happy to help");
    const step = vi.mocked(deps.chatStep).mock.calls[0][0];
    expect((step.systemInstruction as string).includes("Samantha from Fillrate")).toBe(false);
  });

  it("a non-Error session read rejection still degrades to the primary brand", async () => {
    const deps = makeDeps({
      fetchSession: vi.fn(async () => {
        throw "boom";
      })
    });
    const res = await runWebchatGeminiTurn(
      { businessId: BIZ, inputMessages: INPUT, tier: "enterprise", sessionId: SESSION_ID },
      deps
    );
    expect(res.reply).toContain("Happy to help");
    const step = vi.mocked(deps.chatStep).mock.calls[0][0];
    expect((step.systemInstruction as string).includes("Samantha from Fillrate")).toBe(false);
  });
});
