/**
 * Tests for the SMS brand injection (per-conversation brand separation,
 * PR 2): the Deno `_shared/sms_brand.ts` helper that builds the brand
 * block the SMS worker appends to the customer preamble, the
 * brand-only slice in `_shared/brand_sections.ts`, and the brand write
 * in `persistSmsRowboatContinuation` (`_shared/sms_rowboat.ts`).
 *
 * An HQ SMS conversation never sees Fillrate text or persona; a
 * Fillrate-tagged contact gets only Fillrate's sections, with the
 * scoping line that tells Rowboat these ARE Fillrate's facts for this
 * conversation (the stored guard line would otherwise tell the model
 * to hand off policy questions). A brand with no sections injects
 * nothing, so the turn degrades to brand-free, never a leak.
 */
import { describe, expect, it } from "vitest";
import {
  brandOnlySections
} from "../supabase/functions/_shared/brand_sections";
import {
  applyLeadFacingSourceNames,
  type PublicLeadSourceOverrides
} from "../supabase/functions/_shared/leads/public_lead_source";
import {
  brandInjectionScopingLine,
  buildSmsBrandInjection
} from "../supabase/functions/_shared/sms_brand";
import {
  persistSmsRowboatContinuation,
  type StatelessFallbackResult
} from "../supabase/functions/_shared/sms_rowboat";
import { parseBrandConfig } from "@/lib/brand-config";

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

const IDENTITY_MD = [
  "Business Name: HQ",
  "We help businesses grow.",
  "",
  "<!-- fillrate-brand:identity:start -->",
  "## Second business: Fillrate",
  "",
  "Fillrate books fit calls. Samantha from Fillrate handles them.",
  "<!-- fillrate-brand:identity:end -->"
].join("\n");

const SOUL_MD = [
  "You are the owner's assistant: warm, concise, helpful.",
  "",
  "<!-- fillrate-brand:soul:start -->",
  "## Second business: Fillrate",
  "",
  "Samantha from Fillrate speaks first on Fillrate calls.",
  "<!-- fillrate-brand:soul:end -->"
].join("\n");

function continuation(over: Partial<StatelessFallbackResult> = {}): StatelessFallbackResult {
  return {
    reply: "hi",
    conversationId: "conv-1",
    state: undefined,
    hasStateKey: false,
    retriedStateless: false,
    ...over
  };
}

function threadFake() {
  const upserts: Array<Record<string, unknown>> = [];
  const supabase = {
    from(table: string) {
      if (table !== "sms_rowboat_threads") throw new Error(table);
      return {
        upsert(row: Record<string, unknown>) {
          upserts.push(row);
          return Promise.resolve({ error: null });
        },
        delete() {
          return {
            eq() {
              return {
                eq(_column: string, _value: string) {
                  return Promise.resolve({ error: null });
                }
              };
            }
          };
        }
      };
    }
  };
  return { supabase, upserts };
}

describe("brandOnlySections", () => {
  it("returns only the brand's section, markers included", () => {
    const slice = brandOnlySections(IDENTITY_MD, "fillrate");
    expect(slice).toContain("Fillrate books fit calls");
    expect(slice).toContain("<!-- fillrate-brand:identity:start -->");
    expect(slice).not.toContain("Business Name: HQ");
    expect(slice).not.toContain("We help businesses grow.");
  });

  it("matches the brand case-insensitively", () => {
    expect(brandOnlySections(IDENTITY_MD, "Fillrate")).toBe(
      brandOnlySections(IDENTITY_MD, "fillrate")
    );
  });

  it("returns an empty string when the document has no section for the brand", () => {
    expect(brandOnlySections(IDENTITY_MD, "hq")).toBe("");
    expect(brandOnlySections(IDENTITY_MD, "ghost")).toBe("");
  });

  it("returns an empty string for a null or empty brand or an empty document", () => {
    expect(brandOnlySections(IDENTITY_MD, null)).toBe("");
    expect(brandOnlySections(IDENTITY_MD, "")).toBe("");
    expect(brandOnlySections("", "fillrate")).toBe("");
    expect(brandOnlySections(IDENTITY_MD, { key: "", displayName: "" })).toBe("");
    expect(brandOnlySections(IDENTITY_MD, { key: "   ", displayName: "   " })).toBe("");
  });

  it("matches a display-name heading when the resolver key differs from the heading", () => {
    const md = [
      "Shared HQ line.",
      "",
      "## Second business: Vantage Flow Media",
      "",
      "Vantage Flow Media is month-to-month.",
      "",
      "## Second business: vfm",
      "",
      "This heading is the key, not the display name."
    ].join("\n");
    const byDisplay = brandOnlySections(md, {
      key: "vfm",
      displayName: "Vantage Flow Media"
    });
    expect(byDisplay).toContain("Vantage Flow Media is month-to-month.");
    expect(byDisplay).toContain("This heading is the key, not the display name.");
    expect(byDisplay).not.toContain("Shared HQ line.");
    // A bare key does not match a heading that uses only the display name.
    expect(brandOnlySections(md, "vfm")).not.toContain("Vantage Flow Media is month-to-month.");
    expect(brandOnlySections(md, "vfm")).toContain("This heading is the key, not the display name.");
    expect(
      brandOnlySections(md, { key: "", displayName: "Vantage Flow Media" })
    ).toContain("Vantage Flow Media is month-to-month.");
    expect(
      brandOnlySections(md, { key: "", displayName: "Vantage Flow Media" })
    ).not.toContain("This heading is the key, not the display name.");
    expect(brandOnlySections(md, { key: "vfm", displayName: "" })).toContain(
      "This heading is the key, not the display name."
    );
    expect(brandOnlySections(md, { key: "ghost", displayName: "Nope" })).toBe("");
  });

  it("returns the brand's slice from both documents joined by the caller", () => {
    const slice = [brandOnlySections(IDENTITY_MD, "fillrate"), brandOnlySections(SOUL_MD, "fillrate")]
      .filter((s) => s.length > 0)
      .join("\n\n");
    expect(slice).toContain("Fillrate books fit calls");
    expect(slice).toContain("Samantha from Fillrate speaks first");
  });
});

describe("brandInjectionScopingLine", () => {
  it("names the brand and states its facts apply to this conversation", () => {
    const line = brandInjectionScopingLine("Fillrate");
    expect(line).toContain("Fillrate");
    expect(line).toContain("contract terms");
    expect(line).toContain("prices");
    expect(line).toContain("trial offers");
  });
});

describe("buildSmsBrandInjection", () => {
  it("injects only the brand's sections plus the scoping line", () => {
    const block = buildSmsBrandInjection({
      config: BRAND_CONFIG,
      identityMd: IDENTITY_MD,
      soulMd: SOUL_MD,
      brand: "fillrate"
    });
    expect(block).not.toBeNull();
    expect(block).toContain(brandInjectionScopingLine("Fillrate"));
    expect(block).toContain("Fillrate books fit calls");
    expect(block).toContain("Samantha from Fillrate speaks first");
    expect(block).not.toContain("Business Name: HQ");
    expect(block).not.toContain("We help businesses grow.");
  });

  it("injects a section whose heading is the display name, not the key", () => {
    const config = parseBrandConfig({
      brands: [{ key: "vfm", displayName: "Vantage Flow Media" }]
    });
    const identityMd = [
      "Shared HQ line.",
      "",
      "## Second business: Vantage Flow Media",
      "",
      "Vantage Flow Media is month-to-month."
    ].join("\n");
    const block = buildSmsBrandInjection({
      config,
      identityMd,
      soulMd: "",
      brand: "vfm"
    });
    expect(block).toContain(brandInjectionScopingLine("Vantage Flow Media"));
    expect(block).toContain("Vantage Flow Media is month-to-month.");
    expect(block).not.toContain("Shared HQ line.");
  });

  it("returns null when there is no brand", () => {
    expect(
      buildSmsBrandInjection({
        config: BRAND_CONFIG,
        identityMd: IDENTITY_MD,
        soulMd: SOUL_MD,
        brand: null
      })
    ).toBeNull();
  });

  it("returns null when there is no config", () => {
    expect(
      buildSmsBrandInjection({
        config: null,
        identityMd: IDENTITY_MD,
        soulMd: SOUL_MD,
        brand: "fillrate"
      })
    ).toBeNull();
  });

  it("returns null when the brand is not in the config", () => {
    expect(
      buildSmsBrandInjection({
        config: BRAND_CONFIG,
        identityMd: IDENTITY_MD,
        soulMd: SOUL_MD,
        brand: "ghost"
      })
    ).toBeNull();
  });

  it("returns null when the brand has no sections in either document", () => {
    expect(
      buildSmsBrandInjection({
        config: BRAND_CONFIG,
        identityMd: IDENTITY_MD,
        soulMd: SOUL_MD,
        brand: "hq"
      })
    ).toBeNull();
    expect(
      buildSmsBrandInjection({
        config: BRAND_CONFIG,
        identityMd: "",
        soulMd: "",
        brand: "fillrate"
      })
    ).toBeNull();
  });

  it("injects the identity-only slice when the soul has no brand section", () => {
    const block = buildSmsBrandInjection({
      config: BRAND_CONFIG,
      identityMd: IDENTITY_MD,
      soulMd: "You are the owner's assistant.",
      brand: "fillrate"
    });
    expect(block).not.toBeNull();
    expect(block).toContain("Fillrate books fit calls");
    expect(block).not.toContain("You are the owner's assistant.");
  });
});

describe("persistSmsRowboatContinuation brand", () => {
  it("writes the resolved brand on the upsert", async () => {
    const db = threadFake();
    await persistSmsRowboatContinuation({
      supabase: db.supabase,
      businessId: "biz-1",
      customerE164: "+16025550199",
      keepExistingThread: false,
      parsed: continuation(),
      existingConversationId: null,
      existingState: null,
      brand: "fillrate"
    });
    expect(db.upserts).toHaveLength(1);
    expect(db.upserts[0].brand).toBe("fillrate");
  });

  it("omits the brand column when the brand is null", async () => {
    const db = threadFake();
    await persistSmsRowboatContinuation({
      supabase: db.supabase,
      businessId: "biz-1",
      customerE164: "+16025550199",
      keepExistingThread: false,
      parsed: continuation(),
      existingConversationId: null,
      existingState: null,
      brand: null
    });
    expect(db.upserts).toHaveLength(1);
    expect("brand" in db.upserts[0]).toBe(false);
  });

  it("omits the brand column when the brand is blank", async () => {
    const db = threadFake();
    await persistSmsRowboatContinuation({
      supabase: db.supabase,
      businessId: "biz-1",
      customerE164: "+16025550199",
      keepExistingThread: false,
      parsed: continuation(),
      existingConversationId: null,
      existingState: null,
      brand: "   "
    });
    expect(db.upserts).toHaveLength(1);
    expect("brand" in db.upserts[0]).toBe(false);
  });

  it("omits the brand column when the brand arg is absent", async () => {
    const db = threadFake();
    await persistSmsRowboatContinuation({
      supabase: db.supabase,
      businessId: "biz-1",
      customerE164: "+16025550199",
      keepExistingThread: false,
      parsed: continuation(),
      existingConversationId: null,
      existingState: null
    });
    expect(db.upserts).toHaveLength(1);
    expect("brand" in db.upserts[0]).toBe(false);
  });
});

describe("brand block survives the lead-facing source-name rewrite", () => {
  // The worker appends the brand block to the customer preamble, then runs
  // the whole preamble through applyLeadFacingSourceNames before the Rowboat
  // call (supabase/functions/sms-inbound-worker/index.ts). The block must
  // reach Rowboat byte-identical: a rewrite that touched it would garble
  // the brand's own facts (its display name, its persona, its prices).
  // The block names only the brand, never a mapped lead source, so the
  // rewrite is a no-op on it; these tests pin that.
  const BASE_PREAMBLE = [
    "Current texter phone: +16025550199.",
    "You are the owner's assistant: warm, concise, helpful."
  ].join("\n\n");

  function preambleWithBrandBlock(): { preamble: string; block: string } {
    const block = buildSmsBrandInjection({
      config: BRAND_CONFIG,
      identityMd: IDENTITY_MD,
      soulMd: SOUL_MD,
      brand: "fillrate"
    });
    expect(block).not.toBeNull();
    return { preamble: [BASE_PREAMBLE, block!].join("\n\n"), block: block! };
  }

  it("is byte-identical through the rewrite with no tenant overrides", () => {
    const { preamble, block } = preambleWithBrandBlock();
    const spoken = applyLeadFacingSourceNames(preamble);
    expect(spoken.text).toBe(preamble);
    expect(spoken.mentions).toEqual([]);
    expect(spoken.text).toContain(block);
  });

  it("is byte-identical through the rewrite with a tenant override renaming the built-in source", () => {
    const { preamble } = preambleWithBrandBlock();
    const overrides: PublicLeadSourceOverrides = { ReferralExchange: "Homes.com" };
    const spoken = applyLeadFacingSourceNames(preamble, overrides);
    expect(spoken.text).toBe(preamble);
    expect(spoken.mentions).toEqual([]);
  });

  it("is byte-identical when the tenant override's public spelling is the brand name", () => {
    const { preamble } = preambleWithBrandBlock();
    const overrides: PublicLeadSourceOverrides = { ReferralExchange: "Fillrate" };
    const spoken = applyLeadFacingSourceNames(preamble, overrides);
    expect(spoken.text).toBe(preamble);
    expect(spoken.mentions).toEqual([]);
  });

  it("rewrites a preamble that names a mapped source, so the tests above have teeth", () => {
    const { block } = preambleWithBrandBlock();
    const preamble = ["The lead inquired through ReferralExchange.", block].join("\n\n");
    const spoken = applyLeadFacingSourceNames(preamble);
    expect(spoken.text).toContain("RealEstateAgents.com");
    expect(spoken.text).not.toContain("ReferralExchange");
    expect(spoken.mentions).toEqual([
      { internalName: "ReferralExchange", publicName: "RealEstateAgents.com" }
    ]);
    // The brand block itself is still intact inside the rewritten preamble.
    expect(spoken.text).toContain(block);
  });
});
