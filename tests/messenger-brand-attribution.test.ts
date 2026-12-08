/**
 * Tests for per-conversation brand separation on the Messenger engine
 * (src/lib/messenger/engine.ts).
 *
 * A tenant with two brands in one brain (HQ + Fillrate) must give each
 * conversation only its own brand's sections. These tests prove the
 * wiring end to end through runMessengerGeminiTurn: the brand resolves
 * from the conversation's evidence, the system instruction carries only
 * that brand's sections, and the resolved brand is persisted on the
 * conversation row so later turns stay consistent. An HQ conversation
 * never sees Fillrate text or persona.
 */
import { describe, expect, it, vi } from "vitest";
import {
  runMessengerGeminiTurn,
  type MessengerGeminiTurnDeps
} from "@/lib/messenger/engine";
import { BRAND_POLICY_GUARD_LINE } from "@/lib/brand-sections";
import { parseBrandConfig } from "@/lib/brand-config";
import type { GeminiChatStepResult } from "@/lib/gemini-chat";
import type {
  MessengerConversationRow,
  MessengerMessageRow
} from "@/lib/messenger/db";
import type { ConfigRow } from "@/lib/db/configs";
import type { ChatSpendSnapshot } from "@/lib/db/chat-usage";

const BIZ = "11111111-1111-4111-8111-111111111111";
const CONV_ID = "22222222-2222-4222-8222-222222222222";
const PHONE = "+16025550199";

const BRAND_CONFIG = parseBrandConfig({
  brands: [
    {
      key: "fillrate",
      displayName: "Fillrate",
      tagMapping: { "fillrate-lead": "fillrate" },
      pageIds: ["111"],
      personaNames: ["Samantha"]
    },
    { key: "hq", displayName: "HQ", pageIds: ["222"] }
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

function conversation(overrides: Partial<MessengerConversationRow> = {}): MessengerConversationRow {
  return {
    id: CONV_ID,
    business_id: BIZ,
    page_id: "999",
    platform: "messenger",
    psid: "psid-1",
    display_name: "Jane Doe",
    contact_phone: PHONE,
    status: "active",
    last_user_message_at: "2026-07-15T20:00:00Z",
    created_at: "2026-07-15T19:00:00Z",
    updated_at: "2026-07-15T20:00:00Z",
    ...overrides
  };
}

function msg(id: number, role: MessengerMessageRow["role"], content: string): MessengerMessageRow {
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

function textStep(text: string): GeminiChatStepResult {
  return {
    text,
    functionCalls: [],
    modelContent: { role: "model", parts: [{ text }] },
    usage: { promptTokens: 100, outputTokens: 20 }
  };
}

function makeDeps(overrides: Partial<MessengerGeminiTurnDeps> = {}) {
  return {
    fetchConfig: vi.fn(async () => CONFIG),
    fetchDocuments: vi.fn(async () => []),
    getSpendSnapshot: vi.fn(async () => SNAPSHOT_UNDER),
    chatStep: vi.fn(async () => textStep("Happy to help.")),
    executeTool: vi.fn(async () => ({ ok: true, data: {} })),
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
    fetchBrandConfig: vi.fn(async () => BRAND_CONFIG),
    fetchContactBrandSignals: vi.fn(async () => ({ tags: [], leadSource: null })),
    persistConversationBrand: vi.fn(async () => undefined),
    ...overrides
  };
}

const VFM_BRAND_CONFIG = parseBrandConfig({
  brands: [
    { key: "kyp", displayName: "KYP Ads", tagMapping: { "kyp-lead": "kyp" } },
    { key: "vfm", displayName: "Vantage Flow Media", tagMapping: { "vfm-lead": "vfm" } }
  ]
})!;

const VFM_CONFIG: ConfigRow = {
  ...CONFIG,
  identity_md: [
    "Business Name: KYP Ads",
    "We run Meta ads for home service businesses.",
    "",
    "<!-- vfm-brand:identity:start -->",
    "## Second business: Vantage Flow Media",
    "",
    "Vantage Flow Media is month-to-month with no long-term contracts.",
    "<!-- vfm-brand:identity:end -->"
  ].join("\n")
};

async function systemInstructionFor(
  conv: MessengerConversationRow,
  overrides: Partial<MessengerGeminiTurnDeps> = {}
): Promise<string> {
  const deps = makeDeps(overrides);
  await runMessengerGeminiTurn(
    {
      businessId: BIZ,
      conversation: conv,
      history: [msg(1, "user", "Hi! Tell me about a fit call.")],
      tier: "standard"
    },
    deps
  );
  const step = vi.mocked(deps.chatStep).mock.calls[0][0];
  return step.systemInstruction as string;
}

describe("Messenger brand attribution", () => {
  it("an HQ conversation never contains Fillrate fenced text or persona", async () => {
    const instruction = await systemInstructionFor(conversation());
    expect(instruction).toContain("Business Name: HQ");
    expect(instruction).not.toContain("Samantha from Fillrate");
    expect(instruction).not.toContain("Fillrate books fit calls");
    expect(instruction).not.toContain("Second business: Fillrate");
    expect(instruction).toContain(BRAND_POLICY_GUARD_LINE);
  });

  it("a Fillrate-tagged contact gets the Fillrate sections", async () => {
    const deps = makeDeps({
      fetchContactBrandSignals: vi.fn(async () => ({ tags: ["fillrate-lead"], leadSource: null }))
    });
    const instruction = await systemInstructionFor(conversation(), deps);
    expect(instruction).toContain("Samantha from Fillrate");
    expect(instruction).toContain("Fillrate books fit calls");
    expect(instruction).not.toContain(BRAND_POLICY_GUARD_LINE);
    expect(deps.persistConversationBrand).toHaveBeenCalledWith(CONV_ID, "fillrate");
  });

  it("a Fillrate Page resolves the brand without a contact tag", async () => {
    const instruction = await systemInstructionFor(conversation({ page_id: "111" }));
    expect(instruction).toContain("Samantha from Fillrate");
    expect(instruction).not.toContain(BRAND_POLICY_GUARD_LINE);
  });

  it("a stored brand is read back on later turns", async () => {
    const instruction = await systemInstructionFor(
      conversation({ contact_phone: null, brand: "fillrate" })
    );
    expect(instruction).toContain("Samantha from Fillrate");
  });

  it("does not persist when the resolved brand already matches the stored brand", async () => {
    const deps = makeDeps({
      fetchContactBrandSignals: vi.fn(async () => ({ tags: ["fillrate-lead"], leadSource: null }))
    });
    await systemInstructionFor(conversation({ brand: "fillrate" }), deps);
    expect(deps.persistConversationBrand).not.toHaveBeenCalled();
  });

  it("does not persist when no brand resolves", async () => {
    const deps = makeDeps({ fetchBrandConfig: vi.fn(async () => null) });
    const instruction = await systemInstructionFor(conversation(), deps);
    expect(instruction).not.toContain("Samantha from Fillrate");
    expect(deps.persistConversationBrand).not.toHaveBeenCalled();
  });

  it("a brand-config read failure degrades to the primary brand and the turn still succeeds", async () => {
    const deps = makeDeps({
      fetchBrandConfig: vi.fn(async () => {
        throw new Error("db down");
      })
    });
    const res = await runMessengerGeminiTurn(
      {
        businessId: BIZ,
        conversation: conversation(),
        history: [msg(1, "user", "Hi!")],
        tier: "standard"
      },
      deps
    );
    expect(res.reply).toContain("Happy to help");
    const step = vi.mocked(deps.chatStep).mock.calls[0][0];
    const instruction = step.systemInstruction as string;
    expect(instruction).not.toContain("Samantha from Fillrate");
    expect(instruction).toContain(BRAND_POLICY_GUARD_LINE);
    expect(deps.persistConversationBrand).not.toHaveBeenCalled();
  });

  it("a non-Error brand-config rejection still degrades to the primary brand", async () => {
    const deps = makeDeps({
      fetchBrandConfig: vi.fn(async () => {
        throw "boom";
      })
    });
    const res = await runMessengerGeminiTurn(
      {
        businessId: BIZ,
        conversation: conversation(),
        history: [msg(1, "user", "Hi!")],
        tier: "standard"
      },
      deps
    );
    expect(res.reply).toContain("Happy to help");
    const step = vi.mocked(deps.chatStep).mock.calls[0][0];
    expect((step.systemInstruction as string).includes("Samantha from Fillrate")).toBe(false);
  });

  it("a brand persist failure never fails the turn", async () => {
    const deps = makeDeps({
      fetchContactBrandSignals: vi.fn(async () => ({ tags: ["fillrate-lead"], leadSource: null })),
      persistConversationBrand: vi.fn(async () => {
        throw new Error("db down");
      })
    });
    const res = await runMessengerGeminiTurn(
      {
        businessId: BIZ,
        conversation: conversation(),
        history: [msg(1, "user", "Hi!")],
        tier: "standard"
      },
      deps
    );
    expect(res.reply).toContain("Happy to help");
  });

  it("a non-Error brand persist rejection never fails the turn", async () => {
    const deps = makeDeps({
      fetchContactBrandSignals: vi.fn(async () => ({ tags: ["fillrate-lead"], leadSource: null })),
      persistConversationBrand: vi.fn(async () => {
        throw "boom";
      })
    });
    const res = await runMessengerGeminiTurn(
      {
        businessId: BIZ,
        conversation: conversation(),
        history: [msg(1, "user", "Hi!")],
        tier: "standard"
      },
      deps
    );
    expect(res.reply).toContain("Happy to help");
  });

  it("skips the contact lookup when the conversation has no phone", async () => {
    const deps = makeDeps();
    const instruction = await systemInstructionFor(conversation({ contact_phone: null }), deps);
    expect(deps.fetchContactBrandSignals).not.toHaveBeenCalled();
    expect(instruction).not.toContain("Samantha from Fillrate");
  });

  it("a VFM-tagged contact gets the VFM sections even though the key differs from the display name", async () => {
    // Bugbot High on PR #2470: the resolved key "vfm" was compared to
    // the heading "Vantage Flow Media", so the sections were dropped and
    // the guard line skipped. The key must match via the display name.
    const deps = makeDeps({
      fetchConfig: vi.fn(async () => VFM_CONFIG),
      fetchBrandConfig: vi.fn(async () => VFM_BRAND_CONFIG),
      fetchContactBrandSignals: vi.fn(async () => ({ tags: ["vfm-lead"], leadSource: null }))
    });
    const instruction = await systemInstructionFor(conversation(), deps);
    expect(instruction).toContain("no long-term contracts");
    expect(instruction).toContain("Second business: Vantage Flow Media");
    expect(instruction).not.toContain(BRAND_POLICY_GUARD_LINE);
    expect(deps.persistConversationBrand).toHaveBeenCalledWith(CONV_ID, "vfm");
  });

  it("on WhatsApp the sender's psid is the phone when contact_phone is empty", async () => {
    // Bugbot Medium on PR #2470: brand resolution only read
    // contact_phone, so on WhatsApp (psid IS the number) the tag and
    // lead-source signals never loaded.
    const deps = makeDeps({
      fetchContactBrandSignals: vi.fn(async () => ({ tags: ["fillrate-lead"], leadSource: null })),
      checkScheduleTextEnabled: vi.fn(async () => false)
    });
    const instruction = await systemInstructionFor(
      conversation({ platform: "whatsapp", psid: "16025550199", contact_phone: null }),
      deps
    );
    expect(deps.fetchContactBrandSignals).toHaveBeenCalledWith(BIZ, "+16025550199");
    expect(instruction).toContain("Samantha from Fillrate");
    expect(instruction).not.toContain(BRAND_POLICY_GUARD_LINE);
    expect(deps.persistConversationBrand).toHaveBeenCalledWith(CONV_ID, "fillrate");
  });

  it("on WhatsApp a non-numeric psid falls back to the captured contact_phone", async () => {
    const deps = makeDeps({
      fetchContactBrandSignals: vi.fn(async () => ({ tags: ["fillrate-lead"], leadSource: null })),
      checkScheduleTextEnabled: vi.fn(async () => false)
    });
    const instruction = await systemInstructionFor(
      conversation({ platform: "whatsapp", psid: "not-a-wa-id", contact_phone: PHONE }),
      deps
    );
    expect(deps.fetchContactBrandSignals).toHaveBeenCalledWith(BIZ, PHONE);
    expect(instruction).toContain("Samantha from Fillrate");
  });

  it("a typed number like 602-555-0199 is coerced to E.164 before the lookup", async () => {
    // Lupe low (security) on PR #2470: a legitimately typed number never
    // equalled the stored E.164 customer_e164, so tag-based resolution
    // silently missed for those conversations.
    const deps = makeDeps({
      fetchContactBrandSignals: vi.fn(async () => ({ tags: ["fillrate-lead"], leadSource: null }))
    });
    const instruction = await systemInstructionFor(
      conversation({ contact_phone: "602-555-0199" }),
      deps
    );
    expect(deps.fetchContactBrandSignals).toHaveBeenCalledWith(BIZ, "+16025550199");
    expect(instruction).toContain("Samantha from Fillrate");
  });

  it("a filter-injection-shaped phone is never passed to the contact lookup", async () => {
    // Lupe low (security) on PR #2470: a value with commas, parentheses
    // or braces could add PostgREST filter terms; coerce-and-skip means
    // the lookup never runs for it.
    const deps = makeDeps({
      fetchContactBrandSignals: vi.fn(async () => ({ tags: ["fillrate-lead"], leadSource: null }))
    });
    const instruction = await systemInstructionFor(
      conversation({ contact_phone: "+1,tags.cs.{fillrate-lead}" }),
      deps
    );
    expect(deps.fetchContactBrandSignals).not.toHaveBeenCalled();
    expect(instruction).not.toContain("Samantha from Fillrate");
    expect(instruction).toContain(BRAND_POLICY_GUARD_LINE);
  });
});
