/**
 * Voice brand resolution precedence plus lockstep for the voice-bridge
 * brand mirrors.
 *
 * The bridge is built standalone, so vps/voice-bridge/src/brand-*.ts
 * mirror src/lib/brand-*.ts (and the Deno edge mirrors). Every fixture
 * here runs through all three implementations and the outputs must be
 * identical. Fixtures are synthetic: brandx / brandy, +1555 numbers.
 */
import { describe, expect, it } from "vitest";
import { brandPersonaNames, parseBrandConfig } from "@/lib/brand-config";
import {
  resolveConversationBrand,
  resolveVoiceCallBrand,
  type VoiceCallBrandInput
} from "@/lib/brand-resolver";
import {
  BRAND_POLICY_GUARD_LINE,
  brandInjectionScopingLine,
  filterBrandSections,
  findUnbrandedPersonaNames
} from "@/lib/brand-sections";
import {
  parseBrandConfig as edgeParseBrandConfig,
  brandPersonaNames as edgeBrandPersonaNames
} from "../supabase/functions/_shared/brand_config";
import {
  resolveConversationBrand as edgeResolveConversationBrand,
  resolveVoiceCallBrand as edgeResolveVoiceCallBrand
} from "../supabase/functions/_shared/brand_resolver";
import {
  BRAND_POLICY_GUARD_LINE as EDGE_GUARD,
  brandInjectionScopingLine as edgeScopingLine,
  filterBrandSections as edgeFilterBrandSections,
  findUnbrandedPersonaNames as edgeFindUnbrandedPersonaNames
} from "../supabase/functions/_shared/brand_sections";
import {
  parseBrandConfig as voiceParseBrandConfig,
  brandPersonaNames as voiceBrandPersonaNames
} from "../vps/voice-bridge/src/brand-config";
import {
  resolveConversationBrand as voiceResolveConversationBrand,
  resolveVoiceCallBrand as voiceResolveVoiceCallBrand
} from "../vps/voice-bridge/src/brand-resolver";
import {
  BRAND_POLICY_GUARD_LINE as VOICE_GUARD,
  brandInjectionScopingLine as voiceScopingLine,
  filterBrandSections as voiceFilterBrandSections,
  findUnbrandedPersonaNames as voiceFindUnbrandedPersonaNames
} from "../vps/voice-bridge/src/brand-sections";

const RAW_CONFIG = {
  brands: [
    {
      key: "brandx",
      displayName: "Brand X",
      tagMapping: { "brandx-lead": "brandx" },
      tagPrefixes: { "brandx-": "brandx" },
      numbers: ["+15550001001"],
      personaNames: ["Xena"]
    },
    {
      key: "brandy",
      displayName: "Brand Y",
      tagMapping: { "brandy-lead": "brandy" },
      tagPrefixes: { "brandy-": "brandy" },
      numbers: ["+15550001002"],
      personaNames: ["Yara"]
    }
  ]
};

const CONFIG = parseBrandConfig(RAW_CONFIG)!;

const IDENTITY_MD = [
  "Business Name: Example Co",
  "Shared facts for every caller.",
  "",
  "<!-- brandx-brand:identity:start -->",
  "## Second business: Brand X",
  "",
  "Brand X is month-to-month.",
  "<!-- brandx-brand:identity:end -->",
  "",
  "<!-- brandy-brand:identity:start -->",
  "## Second business: Brand Y",
  "",
  "Brand Y requires a twelve month term.",
  "<!-- brandy-brand:identity:end -->"
].join("\n");

describe("resolveVoiceCallBrand precedence", () => {
  it("inbound: the called DID wins over contact evidence", () => {
    expect(
      resolveVoiceCallBrand({
        config: CONFIG,
        direction: "inbound",
        businessNumber: "+15550001002",
        contactTags: ["brandx-lead"],
        contactLeadSource: "brandx",
        storedSmsBrand: "brandx",
        priorCallBrand: "brandx"
      })
    ).toBe("brandy");
  });

  it("inbound: DID matching is digit-normalized", () => {
    expect(
      resolveVoiceCallBrand({
        config: CONFIG,
        direction: "inbound",
        businessNumber: "(555) 000-1001"
      })
    ).toBe("brandx");
  });

  it("inbound: an unmatched DID falls through to contact tags, then lead source", () => {
    expect(
      resolveVoiceCallBrand({
        config: CONFIG,
        direction: "inbound",
        businessNumber: "+15550009999",
        contactTags: ["brandy-2026"]
      })
    ).toBe("brandy");
    expect(
      resolveVoiceCallBrand({
        config: CONFIG,
        direction: "inbound",
        businessNumber: "+15550009999",
        contactLeadSource: "Brand Y"
      })
    ).toBe("brandy");
  });

  it("inbound: explicit session brand is ignored, the DID decides", () => {
    expect(
      resolveVoiceCallBrand({
        config: CONFIG,
        direction: "inbound",
        businessNumber: "+15550001001",
        explicitBrand: "brandy"
      })
    ).toBe("brandx");
  });

  it("outbound: explicit session brand wins over contact evidence", () => {
    expect(
      resolveVoiceCallBrand({
        config: CONFIG,
        direction: "outbound",
        explicitBrand: "brandy",
        contactTags: ["brandx-lead"],
        storedSmsBrand: "brandx"
      })
    ).toBe("brandy");
  });

  it("outbound: the from DID never picks a brand", () => {
    expect(
      resolveVoiceCallBrand({
        config: CONFIG,
        direction: "outbound",
        businessNumber: "+15550001002",
        contactTags: ["brandx-lead"]
      })
    ).toBe("brandx");
    expect(
      resolveVoiceCallBrand({
        config: CONFIG,
        direction: "outbound",
        businessNumber: "+15550001002"
      })
    ).toBeNull();
  });

  it("stored SMS brand beats the prior call brand; prior call is the last fallback", () => {
    expect(
      resolveVoiceCallBrand({
        config: CONFIG,
        direction: "inbound",
        storedSmsBrand: "brandx",
        priorCallBrand: "brandy"
      })
    ).toBe("brandx");
    expect(
      resolveVoiceCallBrand({
        config: CONFIG,
        direction: "outbound",
        priorCallBrand: "BRANDY"
      })
    ).toBe("brandy");
  });

  it("unknown values fall through and never resolve to an undefined brand", () => {
    expect(
      resolveVoiceCallBrand({
        config: CONFIG,
        direction: "outbound",
        explicitBrand: "ghost",
        contactTags: ["brandx-lead"]
      })
    ).toBe("brandx");
    expect(
      resolveVoiceCallBrand({
        config: CONFIG,
        direction: "inbound",
        businessNumber: "+15550009999",
        contactTags: ["ghost-lead"],
        contactLeadSource: "ghost",
        storedSmsBrand: "ghost",
        priorCallBrand: "ghost"
      })
    ).toBeNull();
  });

  it("inactive config resolves to null in both directions", () => {
    expect(resolveVoiceCallBrand({ config: null, direction: "inbound" })).toBeNull();
    expect(
      resolveVoiceCallBrand({
        config: { brands: [] },
        direction: "outbound",
        explicitBrand: "brandx"
      })
    ).toBeNull();
  });
});

describe("brand voice lockstep", () => {
  const rawConfigs: unknown[] = [
    null,
    undefined,
    "nope",
    {},
    { brands: [] },
    RAW_CONFIG,
    { brands: [{ key: "BrandX", displayName: " Brand X ", numbers: ["+15550001001", 42] }] },
    { brands: [{ key: "brandx", displayName: "Brand X", tagMapping: { "x-lead": "ghost" } }] }
  ];

  it("parseBrandConfig and brandPersonaNames agree on all three sides", () => {
    for (const raw of rawConfigs) {
      expect(edgeParseBrandConfig(raw)).toEqual(parseBrandConfig(raw));
      expect(voiceParseBrandConfig(raw)).toEqual(parseBrandConfig(raw));
      expect(edgeBrandPersonaNames(edgeParseBrandConfig(raw))).toEqual(
        brandPersonaNames(parseBrandConfig(raw))
      );
      expect(voiceBrandPersonaNames(voiceParseBrandConfig(raw))).toEqual(
        brandPersonaNames(parseBrandConfig(raw))
      );
    }
  });

  it("resolveConversationBrand agrees on all three sides", () => {
    const inputs = [
      {},
      { contactTags: ["brandx-lead"] },
      { contactTags: ["brandy-2026"] },
      { contactLeadSource: "Brand Y" },
      { inboundNumber: "+15550001001" },
      { storedBrand: "brandy" },
      { storedBrand: "ghost" }
    ];
    for (const input of inputs) {
      const args = { config: CONFIG, ...input };
      expect(edgeResolveConversationBrand(args)).toBe(resolveConversationBrand(args));
      expect(voiceResolveConversationBrand(args)).toBe(resolveConversationBrand(args));
    }
  });

  it("resolveVoiceCallBrand agrees on all three sides", () => {
    const inputs: Array<Omit<VoiceCallBrandInput, "config">> = [
      { direction: "inbound", businessNumber: "+15550001001" },
      { direction: "inbound", businessNumber: "+15550009999", contactTags: ["brandy-lead"] },
      { direction: "outbound", explicitBrand: "brandy", contactTags: ["brandx-lead"] },
      { direction: "outbound", businessNumber: "+15550001002" },
      { direction: "inbound", storedSmsBrand: "brandx", priorCallBrand: "brandy" },
      { direction: "outbound", priorCallBrand: "brandy" },
      { direction: "inbound", explicitBrand: "brandy", businessNumber: "+15550001001" },
      { direction: "outbound", explicitBrand: "ghost", storedSmsBrand: "ghost" }
    ];
    for (const input of inputs) {
      const args = { config: CONFIG, ...input };
      expect(edgeResolveVoiceCallBrand(args)).toBe(resolveVoiceCallBrand(args));
      expect(voiceResolveVoiceCallBrand(args)).toBe(resolveVoiceCallBrand(args));
    }
    expect(edgeResolveVoiceCallBrand({ config: null, direction: "inbound" })).toBeNull();
    expect(voiceResolveVoiceCallBrand({ config: null, direction: "inbound" })).toBeNull();
  });

  it("filterBrandSections, the guard line, and the scoping line agree", () => {
    const brands = [
      null,
      "brandx",
      { key: "brandx", displayName: "Brand X" },
      { key: "brandy", displayName: "Brand Y" },
      { key: "ghost", displayName: "Ghost" }
    ];
    for (const brand of brands) {
      expect(edgeFilterBrandSections(IDENTITY_MD, brand)).toBe(
        filterBrandSections(IDENTITY_MD, brand)
      );
      expect(voiceFilterBrandSections(IDENTITY_MD, brand)).toBe(
        filterBrandSections(IDENTITY_MD, brand)
      );
    }
    expect(EDGE_GUARD).toBe(BRAND_POLICY_GUARD_LINE);
    expect(VOICE_GUARD).toBe(BRAND_POLICY_GUARD_LINE);
    expect(edgeScopingLine("Brand Y")).toBe(brandInjectionScopingLine("Brand Y"));
    expect(voiceScopingLine("Brand Y")).toBe(brandInjectionScopingLine("Brand Y"));
    expect(brandInjectionScopingLine("Brand Y")).toContain("talking to Brand Y");
  });

  it("findUnbrandedPersonaNames agrees on all three sides", () => {
    const names = ["Xena", "Yara", ""];
    expect(edgeFindUnbrandedPersonaNames(IDENTITY_MD, names)).toEqual(
      findUnbrandedPersonaNames(IDENTITY_MD, names)
    );
    expect(voiceFindUnbrandedPersonaNames(IDENTITY_MD, names)).toEqual(
      findUnbrandedPersonaNames(IDENTITY_MD, names)
    );
  });

  it("display-name headings match through the identity, markers drop as one block", () => {
    const forY = filterBrandSections(IDENTITY_MD, { key: "brandy", displayName: "Brand Y" });
    expect(forY).toContain("Brand Y requires a twelve month term.");
    expect(forY).not.toContain("month-to-month");
    expect(forY).not.toContain("brandx-brand");
    const forNone = filterBrandSections(IDENTITY_MD, null);
    expect(forNone).toContain("Shared facts for every caller.");
    expect(forNone).not.toContain("Brand X is");
    expect(forNone).not.toContain("Brand Y requires");
  });
});
