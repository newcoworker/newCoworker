import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyLeadFacingSourceNames,
  applyOwnerFacingSourceNames,
  canonicalizeExtractedSourceField,
  canonicalLeadSourceName,
  canonicalizeLeadSourceMentions,
  leadSourceSpeechInstruction,
  midCallLeadBrief,
  overridesFromVars,
  overrideDisplayName,
  parseLeadSourceDisplayNames,
  publicLeadSourceName,
  readLeadSourceDisplayNames,
  textForLead,
  type PublicLeadSourceOverrides
} from "../supabase/functions/_shared/leads/public_lead_source";

const ROOT = join(__dirname, "..");

describe("publicLeadSourceName", () => {
  it("maps ReferralExchange and its spacing variants, and leaves other sources alone", () => {
    expect(publicLeadSourceName("ReferralExchange")).toBe("RealEstateAgents.com");
    expect(publicLeadSourceName("  referralexchange  ")).toBe("RealEstateAgents.com");
    expect(publicLeadSourceName("Referral Exchange")).toBe("RealEstateAgents.com");
    expect(publicLeadSourceName("referral-exchange")).toBe("RealEstateAgents.com");
    expect(publicLeadSourceName("REFERRAL_EXCHANGE")).toBe("RealEstateAgents.com");
    expect(publicLeadSourceName("Clever")).toBe("Clever");
    expect(publicLeadSourceName("  Clever  ")).toBe("Clever");
    expect(publicLeadSourceName("")).toBe("");
    expect(publicLeadSourceName("   ")).toBe("");
  });

  it("lets a per-business override replace the built-in name or add a new one", () => {
    const overrides: PublicLeadSourceOverrides = {
      "Referral Exchange": "REA.example",
      Zillow: "Zillow.com",
      Clever: "ListWithClever.com"
    };
    expect(publicLeadSourceName("ReferralExchange", overrides)).toBe("REA.example");
    expect(publicLeadSourceName("zillow", overrides)).toBe("Zillow.com");
    expect(publicLeadSourceName("Clever", overrides)).toBe("ListWithClever.com");
    expect(publicLeadSourceName("HomeLight", overrides)).toBe("HomeLight");
  });

  it("ignores a blank override and a non-string value, and keeps the built-in", () => {
    const overrides = {
      "  ": "Ignored",
      ReferralExchange: "   ",
      Zillow: 4
    } as unknown as PublicLeadSourceOverrides;
    expect(publicLeadSourceName("ReferralExchange", overrides)).toBe("RealEstateAgents.com");
    expect(publicLeadSourceName("Zillow", overrides)).toBe("Zillow");
    expect(publicLeadSourceName("ReferralExchange", {})).toBe("RealEstateAgents.com");
    expect(publicLeadSourceName("ReferralExchange", null)).toBe("RealEstateAgents.com");
  });
});

describe("applyLeadFacingSourceNames", () => {
  it("rewrites the vendor name inside a sentence, including spaced and dashed forms", () => {
    const spoken = applyLeadFacingSourceNames(
      "We're following up on your inquiry through ReferralExchange about the house."
    );
    expect(spoken.text).toBe(
      "We're following up on your inquiry through RealEstateAgents.com about the house."
    );
    expect(spoken.mentions).toEqual([
      { internalName: "ReferralExchange", publicName: "RealEstateAgents.com" }
    ]);
    expect(
      applyLeadFacingSourceNames("inquiry through Referral Exchange and referral-exchange").text
    ).toBe("inquiry through RealEstateAgents.com and RealEstateAgents.com");
    expect(applyLeadFacingSourceNames("inquiry through Clever").text).toBe(
      "inquiry through Clever"
    );
    expect(applyLeadFacingSourceNames("").mentions).toEqual([]);
  });

  it("does not match the vendor name glued into a longer word", () => {
    expect(applyLeadFacingSourceNames("NotReferralExchangeExtra").text).toBe(
      "NotReferralExchangeExtra"
    );
  });

  it("applies the longer name before a shorter override can eat it", () => {
    const overrides: PublicLeadSourceOverrides = {
      Referral: "Ref",
      ReferralExchange: "REA.example"
    };
    expect(applyLeadFacingSourceNames("from ReferralExchange today", overrides).text).toBe(
      "from REA.example today"
    );
  });

  it("a second pass changes nothing", () => {
    const once = applyLeadFacingSourceNames("through ReferralExchange");
    expect(applyLeadFacingSourceNames(once.text).text).toBe(once.text);
  });
});

describe("applyOwnerFacingSourceNames", () => {
  const overrides: PublicLeadSourceOverrides = {
    ReferralExchange: "Realestateagents.com"
  };

  it("returns the text unchanged with no override set", () => {
    expect(applyOwnerFacingSourceNames("New lead (source: ReferralExchange).")).toBe(
      "New lead (source: ReferralExchange)."
    );
    expect(applyOwnerFacingSourceNames("New lead (source: ReferralExchange).", null)).toBe(
      "New lead (source: ReferralExchange)."
    );
    expect(applyOwnerFacingSourceNames("New lead (source: ReferralExchange).", {})).toBe(
      "New lead (source: ReferralExchange)."
    );
  });

  it("rewrites the bare vendor name and the built-in spelling to the display name", () => {
    expect(
      applyOwnerFacingSourceNames("New lead (source: ReferralExchange) about selling.", overrides)
    ).toBe("New lead (source: Realestateagents.com) about selling.");
    expect(
      applyOwnerFacingSourceNames("They came from RealEstateAgents.com.", overrides)
    ).toBe("They came from Realestateagents.com.");
  });

  it("does not touch a source the tenant did not override", () => {
    expect(applyOwnerFacingSourceNames("Lead from Clever and ReferralExchange.", overrides)).toBe(
      "Lead from Clever and Realestateagents.com."
    );
  });

  it("does not match the vendor name glued into a longer word", () => {
    expect(applyOwnerFacingSourceNames("NotReferralExchangeExtra", overrides)).toBe(
      "NotReferralExchangeExtra"
    );
  });

  it("a second pass changes nothing", () => {
    const once = applyOwnerFacingSourceNames("New lead (source: ReferralExchange).", overrides);
    expect(applyOwnerFacingSourceNames(once, overrides)).toBe(once);
  });

  it("still rewrites the vendor name when the override equals the built-in spelling", () => {
    expect(
      applyOwnerFacingSourceNames("New lead (source: ReferralExchange).", {
        ReferralExchange: "RealEstateAgents.com"
      })
    ).toBe("New lead (source: RealEstateAgents.com).");
  });
});

describe("textForLead", () => {
  const spoken = "We're following up on your inquiry through ReferralExchange.";

  it("uses the public site name for a lead and keeps the vendor name for a teammate", () => {
    expect(textForLead(spoken, true)).toBe(
      "We're following up on your inquiry through RealEstateAgents.com."
    );
    for (const variant of ["Referral Exchange", "referralexchange", "referral-exchange"]) {
      expect(textForLead(`inquiry through ${variant}`, true)).toBe(
        "inquiry through RealEstateAgents.com"
      );
    }
    expect(textForLead(spoken, false)).toBe(spoken);
    expect(textForLead("Your ReferralExchange inquiry", true)).toBe(
      "Your RealEstateAgents.com inquiry"
    );
    expect(textForLead("Clever lead", true, { Clever: "ListWithClever.com" })).toBe(
      "ListWithClever.com lead"
    );
  });
});

describe("leadSourceSpeechInstruction", () => {
  it("is empty with no mentions, one sentence for one source, and collapses duplicates", () => {
    expect(leadSourceSpeechInstruction([])).toBe("");
    const one = leadSourceSpeechInstruction([
      { internalName: "ReferralExchange", publicName: "RealEstateAgents.com" }
    ]);
    expect(one).toContain('say "RealEstateAgents.com"');
    expect(one).toContain('Never say "ReferralExchange"');
    expect(one).not.toContain("\u2014");
    const twice = leadSourceSpeechInstruction([
      { internalName: "ReferralExchange", publicName: "RealEstateAgents.com" },
      { internalName: "ReferralExchange", publicName: "RealEstateAgents.com" }
    ]);
    expect(twice).toBe(one);
  });

  it("names every mapped source when more than one appears", () => {
    const line = leadSourceSpeechInstruction([
      { internalName: "ReferralExchange", publicName: "RealEstateAgents.com" },
      { internalName: "Zillow", publicName: "Zillow.com" }
    ]);
    expect(line).toContain('"RealEstateAgents.com" and "Zillow.com"');
    expect(line).toContain('Never say "ReferralExchange" or "Zillow"');
  });
});

describe("midCallLeadBrief", () => {
  it("keeps the historical cue when the new facts name no mapped source", () => {
    expect(midCallLeadBrief("Their name: Pat.")).toBe(
      "[Coordinator, do NOT read this aloud] The office just received the client's details: Their name: Pat. " +
        "Use them from now on and never ask for anything they cover. If the customer already gave you one of these, or you had to ask because we did not have them, briefly acknowledge that their information has now come through so they never repeat themselves. Then carry on naturally from wherever the conversation is."
    );
  });

  it("gives the model the public name and forbids the internal vendor name", () => {
    const cue = midCallLeadBrief("Source: Referral Exchange.");
    expect(cue).toContain("Source: RealEstateAgents.com.");
    expect(cue).toContain('Never say "ReferralExchange"');
    expect(cue).not.toContain("Source: Referral Exchange");
  });
});

describe("canonicalLeadSourceName", () => {
  it("repairs the extractor's doubled-name garble and leaves clean names alone", () => {
    // Kyla Bancroft, Rushab Shah, Omar Milflores: the browse extractor read
    // the RealEstateAgents.com logo alt text and filed the source as
    // "RealRealEstateAgents com". The owner summary must show the site.
    expect(canonicalLeadSourceName("RealRealEstateAgents com")).toBe("RealEstateAgents.com");
    expect(canonicalLeadSourceName("RealEstateAgents com")).toBe("RealEstateAgents.com");
    expect(canonicalLeadSourceName("RealEstateAgents.com")).toBe("RealEstateAgents.com");
    expect(canonicalLeadSourceName("realestateagents")).toBe("RealEstateAgents.com");
    expect(canonicalLeadSourceName("  RealRealEstateAgents com  ")).toBe("RealEstateAgents.com");
    // Owner surfaces keep the internal vendor name when it is already clean.
    expect(canonicalLeadSourceName("ReferralExchange")).toBe("ReferralExchange");
    expect(canonicalLeadSourceName("Realtor.com")).toBe("Realtor.com");
    expect(canonicalLeadSourceName("realtor com")).toBe("Realtor.com");
    // A bare "Realtor" is a generic word, not the site: it passes through.
    expect(canonicalLeadSourceName("Realtor")).toBe("Realtor");
    expect(canonicalLeadSourceName("Clever")).toBe("Clever");
    expect(canonicalLeadSourceName("HomeLight")).toBe("HomeLight");
    expect(canonicalLeadSourceName("Zillow")).toBe("Zillow");
    // Unknown sources pass through untouched, never remapped to a guess.
    expect(canonicalLeadSourceName("HomeLight Referral")).toBe("HomeLight Referral");
    expect(canonicalLeadSourceName("Some New Portal")).toBe("Some New Portal");
    expect(canonicalLeadSourceName("")).toBe("");
    expect(canonicalLeadSourceName("   ")).toBe("");
  });
});

describe("canonicalizeLeadSourceMentions", () => {
  it("repairs a garbled source inside a briefing sentence and leaves other prose alone", () => {
    expect(
      canonicalizeLeadSourceMentions(
        "They inquired through RealRealEstateAgents com about selling."
      )
    ).toBe("They inquired through RealEstateAgents.com about selling.");
    expect(
      canonicalizeLeadSourceMentions(
        "They inquired through RealEstateAgents.com about selling."
      )
    ).toBe("They inquired through RealEstateAgents.com about selling.");
    expect(canonicalizeLeadSourceMentions("They inquired through Realtor com about buying.")).toBe(
      "They inquired through Realtor.com about buying."
    );
    // The internal vendor name stays on owner text, and a bare generic
    // phrase is not a source mention: only a ".com" form is rewritten.
    expect(canonicalizeLeadSourceMentions("Source: ReferralExchange.")).toBe(
      "Source: ReferralExchange."
    );
    expect(
      canonicalizeLeadSourceMentions("They inquired through listwithclever.com about selling.")
    ).toBe("They inquired through listwithclever.com about selling.");
    expect(canonicalizeLeadSourceMentions("We are real estate agents in the Phoenix area.")).toBe(
      "We are real estate agents in the Phoenix area."
    );
    expect(canonicalizeLeadSourceMentions("")).toBe("");
  });
});

describe("tenant A per-business display name", () => {
  const TENANT_A: PublicLeadSourceOverrides = { ReferralExchange: "Realestateagents.com" };

  it("shows Realestateagents.com, exact case, for the internal name and its variants", () => {
    expect(publicLeadSourceName("ReferralExchange", TENANT_A)).toBe("Realestateagents.com");
    expect(publicLeadSourceName("Referral Exchange", TENANT_A)).toBe("Realestateagents.com");
    expect(publicLeadSourceName("referralexchange", TENANT_A)).toBe("Realestateagents.com");
    expect(publicLeadSourceName("referral-exchange", TENANT_A)).toBe("Realestateagents.com");
  });

  it("shows Realestateagents.com for the built-in public spelling too", () => {
    expect(publicLeadSourceName("RealEstateAgents.com", TENANT_A)).toBe("Realestateagents.com");
    expect(publicLeadSourceName("realestateagents.com", TENANT_A)).toBe("Realestateagents.com");
  });

  it("rewrites lead-facing prose to the tenant spelling", () => {
    expect(
      applyLeadFacingSourceNames("inquiry through ReferralExchange", TENANT_A).text
    ).toBe("inquiry through Realestateagents.com");
    expect(
      applyLeadFacingSourceNames("inquiry through RealEstateAgents.com", TENANT_A).text
    ).toBe("inquiry through Realestateagents.com");
    expect(textForLead("inquiry through ReferralExchange", true, TENANT_A)).toBe(
      "inquiry through Realestateagents.com"
    );
    expect(textForLead("inquiry through ReferralExchange", false, TENANT_A)).toBe(
      "inquiry through ReferralExchange"
    );
  });

  it("repairs the extractor garble to the tenant spelling on the owner summary name", () => {
    expect(canonicalLeadSourceName("RealRealEstateAgents com", TENANT_A)).toBe(
      "Realestateagents.com"
    );
    expect(canonicalLeadSourceName("RealRealEstateAgents.com", TENANT_A)).toBe(
      "Realestateagents.com"
    );
    expect(canonicalLeadSourceName("RealEstateAgents.com", TENANT_A)).toBe(
      "Realestateagents.com"
    );
    expect(canonicalLeadSourceName("ReferralExchange", TENANT_A)).toBe("Realestateagents.com");
  });

  it("repairs garbled mentions inside a briefing to the tenant spelling", () => {
    expect(
      canonicalizeLeadSourceMentions(
        "They inquired through RealRealEstateAgents com about selling.",
        TENANT_A
      )
    ).toBe("They inquired through Realestateagents.com about selling.");
    expect(
      canonicalizeLeadSourceMentions(
        "They inquired through RealEstateAgents.com about selling.",
        TENANT_A
      )
    ).toBe("They inquired through Realestateagents.com about selling.");
  });

  it("a tenant with no setting is unchanged", () => {
    expect(publicLeadSourceName("ReferralExchange")).toBe("RealEstateAgents.com");
    expect(publicLeadSourceName("ReferralExchange", null)).toBe("RealEstateAgents.com");
    expect(publicLeadSourceName("ReferralExchange", {})).toBe("RealEstateAgents.com");
    expect(canonicalLeadSourceName("RealRealEstateAgents com")).toBe("RealEstateAgents.com");
    expect(canonicalLeadSourceName("ReferralExchange")).toBe("ReferralExchange");
    expect(canonicalizeLeadSourceMentions("They inquired through RealRealEstateAgents com.")).toBe(
      "They inquired through RealEstateAgents.com."
    );
  });

  it("parses the stored business_configs value into an overrides map", () => {
    expect(parseLeadSourceDisplayNames({ ReferralExchange: "Realestateagents.com" })).toEqual({
      ReferralExchange: "Realestateagents.com"
    });
    expect(
      parseLeadSourceDisplayNames({ ReferralExchange: "Realestateagents.com", Zillow: 4 })
    ).toEqual({ ReferralExchange: "Realestateagents.com" });
    expect(parseLeadSourceDisplayNames(null)).toBeNull();
    expect(parseLeadSourceDisplayNames({})).toBeNull();
    expect(parseLeadSourceDisplayNames({ ReferralExchange: "   ", Zillow: 4 })).toBeNull();
    expect(parseLeadSourceDisplayNames("nope")).toBeNull();
    expect(parseLeadSourceDisplayNames([])).toBeNull();
  });

  it("overrideDisplayName returns null for an empty name or a blank value", () => {
    expect(overrideDisplayName("", { ReferralExchange: "Realestateagents.com" })).toBeNull();
    expect(overrideDisplayName("   ", { ReferralExchange: "Realestateagents.com" })).toBeNull();
    expect(overrideDisplayName("ReferralExchange", { ReferralExchange: "" })).toBeNull();
    expect(
      overrideDisplayName(
        "ReferralExchange",
        { ReferralExchange: 4 } as unknown as PublicLeadSourceOverrides
      )
    ).toBeNull();
    expect(
      overrideDisplayName("ReferralExchange", { ReferralExchange: "Realestateagents.com" })
    ).toBe("Realestateagents.com");
  });

  it("overridesFromVars returns null for missing vars", () => {
    expect(overridesFromVars(null)).toBeNull();
    expect(overridesFromVars(undefined)).toBeNull();
  });

  it("reads the per-business display name from business_configs, failing open to null", async () => {
    const client = (row: unknown, error: unknown = null) => ({
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: row, error })
          })
        })
      })
    });
    expect(
      await readLeadSourceDisplayNames(
        client({ lead_source_display_names: { ReferralExchange: "Realestateagents.com" } }),
        "business-id"
      )
    ).toEqual({ ReferralExchange: "Realestateagents.com" });
    expect(await readLeadSourceDisplayNames(client(null), "business-id")).toBeNull();
    expect(
      await readLeadSourceDisplayNames(client(null, { message: "boom" }), "business-id")
    ).toBeNull();
    const throwing = {
      from: () => {
        throw new Error("boom");
      }
    };
    expect(await readLeadSourceDisplayNames(throwing, "business-id")).toBeNull();
  });

  it("reads the override from a seeded run var", () => {
    expect(
      overridesFromVars({
        __lead_source_display_names: JSON.stringify({ ReferralExchange: "Realestateagents.com" })
      })
    ).toEqual({ ReferralExchange: "Realestateagents.com" });
    expect(overridesFromVars({})).toBeNull();
    expect(overridesFromVars({ __lead_source_display_names: "not json" })).toBeNull();
    expect(overridesFromVars({ __lead_source_display_names: "{}" })).toBeNull();
  });

  it("canonicalizes web_source at extract time and leaves other fields alone", () => {
    expect(
      canonicalizeExtractedSourceField("web_source", "RealRealEstateAgents.com", TENANT_A)
    ).toBe("Realestateagents.com");
    expect(canonicalizeExtractedSourceField("web_source", "RealRealEstateAgents.com", TENANT_A)).toBe(
      "Realestateagents.com"
    );
    expect(canonicalizeExtractedSourceField("web_source", "RealRealEstateAgents.com")).toBe(
      "RealEstateAgents.com"
    );
    expect(canonicalizeExtractedSourceField("web_source", "Clever", TENANT_A)).toBe("Clever");
    expect(canonicalizeExtractedSourceField("lead_source", "RealRealEstateAgents.com", TENANT_A)).toBe(
      "RealRealEstateAgents.com"
    );
    expect(canonicalizeExtractedSourceField("lead_phone", "+14805550100", TENANT_A)).toBe(
      "+14805550100"
    );
  });
});

describe("public lead source lockstep", () => {
  it("the voice bridge copy is the same file as the Deno module", () => {
    const deno = readFileSync(
      join(ROOT, "supabase/functions/_shared/leads/public_lead_source.ts"),
      "utf8"
    );
    const bridge = readFileSync(
      join(ROOT, "vps/voice-bridge/src/public-lead-source.ts"),
      "utf8"
    );
    expect(bridge).toBe(deno);
  });

  it("lead-facing producers call the mapping, and the owner SMS composer does not", () => {
    const steps = readFileSync(
      join(ROOT, "supabase/functions/_shared/ai_flows/steps.ts"),
      "utf8"
    );
    const worker = readFileSync(join(ROOT, "supabase/functions/ai-flow-worker/index.ts"), "utf8");
    const sms = readFileSync(
      join(ROOT, "supabase/functions/sms-inbound-worker/index.ts"),
      "utf8"
    );
    const intake = readFileSync(join(ROOT, "vps/voice-bridge/src/intake.ts"), "utf8");
    const system = readFileSync(
      join(ROOT, "vps/voice-bridge/src/system-instruction.ts"),
      "utf8"
    );
    const bridge = readFileSync(
      join(ROOT, "vps/voice-bridge/src/gemini-telnyx-bridge.ts"),
      "utf8"
    );
    expect(steps).toContain("leadFacingCopy");
    expect(steps).toContain("overridesFromVars");
    expect(worker).toContain("textForLead");
    expect(worker).not.toContain("applyLeadFacingSourceNames");
    expect(worker).toContain("canonicalizeExtractedSourceField");
    expect(worker).toContain("readLeadSourceDisplayNames");
    expect(worker).toContain("LEAD_SOURCE_DISPLAY_NAMES_VAR");
    expect(sms).toContain("applyLeadFacingSourceNames");
    expect(sms).toContain("leadSourceSpeechInstruction");
    expect(intake).toContain("applyLeadFacingSourceNames");
    expect(system).toContain("applyLeadFacingSourceNames");
    expect(bridge).toContain("midCallLeadBrief(");
    expect(bridge).toContain("midCallLeadBrief(delta, opts.leadSourceDisplayNames)");
    const ownerSms = readFileSync(join(ROOT, "vps/voice-bridge/src/intake.ts"), "utf8");
    const composer = ownerSms.slice(ownerSms.indexOf("export function composeIntakeLeadSms"));
    expect(composer).not.toContain("applyLeadFacingSourceNames");
    expect(composer).toContain("applyOwnerFacingSourceNames");
  });
});
