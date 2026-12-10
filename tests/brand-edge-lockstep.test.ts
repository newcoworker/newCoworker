/**
 * Lockstep tests for the Deno edge mirrors of the brand modules.
 *
 * The SMS worker runs in Deno and cannot import from `@/lib/*`, so
 * `supabase/functions/_shared/brand_config.ts`, `brand_resolver.ts`,
 * and `brand_sections.ts` are line-for-line mirrors of
 * `src/lib/brand-config.ts`, `src/lib/brand-resolver.ts`, and
 * `src/lib/brand-sections.ts`. This file pins them together: every
 * fixture runs through BOTH implementations and the outputs must be
 * identical. Change one, change both.
 *
 * (Same pattern as tests/residency-edge-lockstep.test.ts.)
 */
import { describe, expect, it } from "vitest";
import {
  brandPersonaNames,
  parseBrandConfig
} from "@/lib/brand-config";
import {
  brandPersonaNames as edgeBrandPersonaNames,
  parseBrandConfig as edgeParseBrandConfig
} from "../supabase/functions/_shared/brand_config";
import { resolveConversationBrand } from "@/lib/brand-resolver";
import { resolveConversationBrand as edgeResolveConversationBrand } from "../supabase/functions/_shared/brand_resolver";
import {
  BRAND_POLICY_GUARD_LINE,
  filterBrandSections,
  findUnbrandedPersonaNames,
  type BrandIdentity
} from "@/lib/brand-sections";
import {
  BRAND_POLICY_GUARD_LINE as EDGE_BRAND_POLICY_GUARD_LINE,
  filterBrandSections as edgeFilterBrandSections,
  findUnbrandedPersonaNames as edgeFindUnbrandedPersonaNames
} from "../supabase/functions/_shared/brand_sections";

const RAW_CONFIGS: unknown[] = [
  null,
  undefined,
  "nope",
  42,
  [],
  {},
  { brands: "nope" },
  { brands: [] },
  { brands: [null, 42, "x"] },
  { brands: [{ key: "fillrate" }] },
  { brands: [{ displayName: "Fillrate" }] },
  {
    brands: [
      {
        key: "fillrate",
        displayName: "Fillrate",
        tagMapping: { "fillrate-lead": "fillrate" },
        tagPrefixes: { "fillrate-": "fillrate" },
        pageIds: ["111"],
        numbers: ["+16025550142"],
        personaNames: ["Samantha"]
      },
      { key: "hq", displayName: "HQ", pageIds: ["222"] }
    ]
  },
  // Uppercase keys normalize to lowercase on both sides.
  {
    brands: [
      {
        key: "FillRate",
        displayName: "  Fillrate  ",
        tagMapping: { "FILLRATE-LEAD": "FILLRATE" },
        tagPrefixes: { "Fillrate-": "FillRate" },
        pageIds: [" 111 ", 42, ""],
        numbers: ["+16025550142", 42, ""],
        personaNames: ["Samantha", 42, ""]
      }
    ]
  },
  // A mapping that points at a brand key with no definition is dropped.
  {
    brands: [
      {
        key: "fillrate",
        displayName: "Fillrate",
        tagMapping: { "fillrate-lead": "fillrate", "ghost-lead": "ghost" },
        tagPrefixes: { "ghost-": "ghost" }
      }
    ]
  },
  // Mapping entries with an empty key or a non-string value are skipped.
  {
    brands: [
      {
        key: "fillrate",
        displayName: "Fillrate",
        tagMapping: { "": "fillrate", "fillrate-lead": 42, "ok": "fillrate" }
      }
    ]
  },
  // A mapping whose entries are all invalid is dropped.
  {
    brands: [
      {
        key: "fillrate",
        displayName: "Fillrate",
        tagMapping: { "ghost-lead": "ghost" }
      }
    ]
  },
  // An array whose entries are all invalid parses to no array at all.
  {
    brands: [
      {
        key: "fillrate",
        displayName: "Fillrate",
        pageIds: [42, "", "   "],
        numbers: [null]
      }
    ]
  },
  // A mapping whose entries are all invalid parses to no mapping at all.
  {
    brands: [
      {
        key: "fillrate",
        displayName: "Fillrate",
        tagMapping: { "": "x", "a": 42 }
      }
    ]
  },
  // The same persona name on two brands is deduplicated.
  {
    brands: [
      { key: "fillrate", displayName: "Fillrate", personaNames: ["Samantha"] },
      { key: "hq", displayName: "HQ", personaNames: ["Samantha", "Alex"] }
    ]
  }
];

const RESOLVER_CONFIG = parseBrandConfig({
  brands: [
    {
      key: "fillrate",
      displayName: "Fillrate",
      tagMapping: { "fillrate-lead": "fillrate" },
      tagPrefixes: { "fillrate-": "fillrate" },
      pageIds: ["111"],
      numbers: ["+16025550142"]
    },
    {
      key: "hq",
      displayName: "HQ",
      tagMapping: { "hq-lead": "hq" },
      pageIds: ["222"],
      numbers: ["+16025550100"]
    }
  ]
})!;

// Second config: display names that differ from the keys (so a lead
// source can match by display name only), and a first brand with no
// page ids or numbers (so the resolver's `?? []` fallback runs).
const RESOLVER_CONFIG_DISPLAY = parseBrandConfig({
  brands: [
    {
      key: "fillrate",
      displayName: "Fillrate Ads",
      tagMapping: { "fillrate-lead": "fillrate" },
      tagPrefixes: { "fillrate-": "fillrate" }
    },
    {
      key: "hq",
      displayName: "Headquarters",
      tagMapping: { "hq-lead": "hq" },
      pageIds: ["222"],
      numbers: ["+16025550100"]
    }
  ]
})!;

const RESOLVER_INPUTS = [
  {},
  { config: null },
  { contactTags: ["fillrate-lead"] },
  { contactTags: ["FILLRATE-LEAD"] },
  { contactTags: ["fillrate-2026"] },
  { contactTags: ["unknown-tag"] },
  { contactTags: ["unknown-tag", "hq-lead"] },
  { contactTags: [42, null, ""] as unknown as string[] },
  { pageId: "111" },
  { pageId: " 111 " },
  { pageId: "999" },
  { flowPageId: "111" },
  { pageId: "222", flowPageId: "111" },
  { contactTags: ["fillrate-lead"], pageId: "222" },
  { contactLeadSource: "fillrate" },
  { contactLeadSource: "Fillrate" },
  { contactLeadSource: "FILLRATE" },
  { contactLeadSource: "HQ" },
  { contactLeadSource: "unknown source" },
  // Display names that differ from the keys (RESOLVER_CONFIG_DISPLAY).
  { contactLeadSource: "Fillrate Ads" },
  { contactLeadSource: "Headquarters" },
  { contactLeadSource: "headquarters" },
  { inboundNumber: "+16025550142" },
  { inboundNumber: "6025550142" },
  { inboundNumber: "(602) 555-0142" },
  { inboundNumber: "+16025550999" },
  { storedBrand: "fillrate" },
  { storedBrand: "FILLRATE" },
  { storedBrand: "ghost" },
  { contactLeadSource: "hq", storedBrand: "fillrate" },
  { inboundNumber: "+16025550142", storedBrand: "hq" }
];

const KYP_VFM_IDENTITY = [
  "Business Name: KYP Ads",
  "We run Meta ads for home service businesses.",
  "",
  "<!-- vfm-brand:identity:start -->",
  "## Second business: Vantage Flow Media",
  "",
  "Vantage Flow Media is month-to-month with no long-term contracts.",
  "<!-- vfm-brand:identity:end -->"
].join("\n");

const KYP_VFM_SOUL = [
  "You are the owner's assistant: warm, concise, helpful.",
  "<!-- vfm-brand:soul:start -->",
  "## Serving two businesses",
  "",
  "You help with BOTH of the owner's businesses: KYP Ads and Vantage Flow Media.",
  "Do NOT ask which business a contact means. Never mention the other business to a lead.",
  "<!-- vfm-brand:soul:end -->"
].join("\n");

const SECTION_DOCS = [
  "",
  "Business Name: KYP Ads\n\nWe run Meta ads.",
  KYP_VFM_IDENTITY,
  KYP_VFM_SOUL,
  [KYP_VFM_IDENTITY, "", KYP_VFM_SOUL].join("\n"),
  // A deeper heading stays inside the brand section; a same-level
  // heading ends it and the later unbranded content is kept.
  [
    "Business Name: KYP Ads",
    "We run Meta ads for home service businesses.",
    "",
    "## Second business: Vantage Flow Media",
    "",
    "Vantage Flow Media is month-to-month with no long-term contracts.",
    "",
    "### Pricing",
    "",
    "VFM pricing is month-to-month.",
    "",
    "## Unbranded heading",
    "",
    "Shared closing line."
  ].join("\n"),
  // Entirely a brand section: no unbranded part at all.
  [
    "<!-- vfm-brand:identity:start -->",
    "## Second business: Vantage Flow Media",
    "",
    "Vantage Flow Media is month-to-month with no long-term contracts.",
    "<!-- vfm-brand:identity:end -->"
  ].join("\n")
];

const SECTION_BRANDS: Array<string | BrandIdentity | null | undefined> = [
  null,
  undefined,
  "",
  "   ",
  "vfm",
  "VFM",
  "kyp",
  "ghost",
  // Identity: headings name the brand, the resolver returns the key.
  { key: "vfm", displayName: "Vantage Flow Media" },
  { key: "kyp", displayName: "KYP Ads" },
  { key: "", displayName: "" },
  { key: "vfm", displayName: "" },
  { key: "", displayName: "Vantage Flow Media" },
  { key: "   ", displayName: "   " }
];

describe("brand edge lockstep", () => {
  it("parseBrandConfig agrees on every raw config fixture", () => {
    for (const raw of RAW_CONFIGS) {
      expect(edgeParseBrandConfig(raw)).toEqual(parseBrandConfig(raw));
    }
  });

  it("brandPersonaNames agrees on every parsed config", () => {
    for (const raw of RAW_CONFIGS) {
      const config = parseBrandConfig(raw);
      expect(edgeBrandPersonaNames(edgeParseBrandConfig(raw))).toEqual(
        brandPersonaNames(config)
      );
    }
  });

  it("resolveConversationBrand agrees on every evidence fixture", () => {
    for (const config of [RESOLVER_CONFIG, RESOLVER_CONFIG_DISPLAY]) {
      for (const input of RESOLVER_INPUTS) {
        const args = { config, ...input };
        expect(edgeResolveConversationBrand(args)).toBe(resolveConversationBrand(args));
      }
    }
  });

  it("resolveConversationBrand agrees on a null config", () => {
    expect(edgeResolveConversationBrand({ config: null })).toBe(
      resolveConversationBrand({ config: null })
    );
  });

  it("filterBrandSections agrees on every document and brand", () => {
    for (const md of SECTION_DOCS) {
      for (const brand of SECTION_BRANDS) {
        expect(edgeFilterBrandSections(md, brand)).toBe(filterBrandSections(md, brand));
      }
    }
  });

  it("findUnbrandedPersonaNames agrees on every document", () => {
    const names = ["Samantha", "samantha", "Vantage", "", 42 as unknown as string];
    for (const md of SECTION_DOCS) {
      expect(edgeFindUnbrandedPersonaNames(md, names)).toEqual(
        findUnbrandedPersonaNames(md, names)
      );
    }
  });

  it("findUnbrandedPersonaNames agrees when every persona name is invalid", () => {
    const invalid = ["", "   ", 42 as unknown as string, null as unknown as string];
    for (const md of SECTION_DOCS) {
      expect(edgeFindUnbrandedPersonaNames(md, invalid)).toEqual(
        findUnbrandedPersonaNames(md, invalid)
      );
    }
    expect(edgeFindUnbrandedPersonaNames(KYP_VFM_SOUL, invalid)).toEqual([]);
  });

  it("the guard line is the same string on both sides", () => {
    expect(EDGE_BRAND_POLICY_GUARD_LINE).toBe(BRAND_POLICY_GUARD_LINE);
  });
});
