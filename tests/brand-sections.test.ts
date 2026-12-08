import { describe, expect, it } from "vitest";
import { filterBrandSections, findUnbrandedPersonaNames } from "@/lib/brand-sections";

/**
 * Tests for the brand-sections filter (src/lib/brand-sections.ts).
 * Everything is exercised through the exported `filterBrandSections`:
 * the parser helpers are module-private by design, because the repo's
 * knip-exports ratchet fails CI on any new export whose only caller is a
 * test. The tests below still pin 100% coverage on the module.
 */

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

describe("filterBrandSections", () => {
  it("round-trips a document with no brand sections byte-for-byte", () => {
    const md = "Business Name: KYP Ads\n\nWe run Meta ads.";
    expect(filterBrandSections(md, "KYP Ads")).toBe(md);
    expect(filterBrandSections(md, null)).toBe(md);
    expect(filterBrandSections(md, undefined)).toBe(md);
  });

  it("returns an empty document unchanged", () => {
    expect(filterBrandSections("", null)).toBe("");
    expect(filterBrandSections("", "KYP Ads")).toBe("");
  });

  it("drops the VFM section for a KYP conversation, markers included", () => {
    const out = filterBrandSections(KYP_VFM_IDENTITY, "KYP Ads");
    expect(out).toContain("Business Name: KYP Ads");
    expect(out).toContain("We run Meta ads for home service businesses.");
    expect(out).not.toContain("no long-term contracts");
    expect(out).not.toContain("month-to-month");
    expect(out).not.toContain("Second business: Vantage Flow Media");
    // The marker-delimited block is one section, so its opener goes with it.
    expect(out).not.toContain("vfm-brand:identity");
  });

  it("keeps the VFM section for a VFM conversation, case-insensitively", () => {
    const out = filterBrandSections(KYP_VFM_IDENTITY, "Vantage Flow Media");
    expect(out).toContain("no long-term contracts");
    expect(filterBrandSections(KYP_VFM_IDENTITY, "vantage flow media")).toContain(
      "no long-term contracts"
    );
  });

  it("drops every brand section when the brand is unknown", () => {
    for (const brand of [null, undefined, ""]) {
      const out = filterBrandSections(KYP_VFM_IDENTITY, brand);
      expect(out).not.toContain("no long-term contracts");
      expect(out).not.toContain("Second business: Vantage Flow Media");
      expect(out).toContain("Business Name: KYP Ads");
    }
  });

  it("a marker block with no business heading is unbranded and always kept", () => {
    for (const brand of ["KYP Ads", "Vantage Flow Media", null]) {
      const out = filterBrandSections(KYP_VFM_SOUL, brand);
      expect(out).toContain("Do NOT ask which business a contact means");
      expect(out).toContain("vfm-brand:soul:start");
      expect(out).toContain("vfm-brand:soul:end");
    }
    expect(filterBrandSections(KYP_VFM_SOUL, null)).toBe(KYP_VFM_SOUL);
  });

  it("a bare business marker with no name is unbranded and always kept", () => {
    const md = ["## business:", "", "Some shared note."].join("\n");
    expect(filterBrandSections(md, null)).toBe(md);
    expect(filterBrandSections(md, "KYP Ads")).toBe(md);
  });

  it("a business marker with only whitespace after the colon is unbranded", () => {
    const md = ["## business:   ", "", "Some shared note."].join("\n");
    expect(filterBrandSections(md, null)).toBe(md);
  });

  it("a heading after leading blank lines joins the intro block", () => {
    const md = "\n\n## Business Name: KYP Ads\n\nWe run Meta ads.";
    expect(filterBrandSections(md, null)).toBe(md);
    expect(filterBrandSections(md, "KYP Ads")).toBe(md);
  });

  it("keeps an unbranded section that follows a brand section", () => {
    const md = [
      "## Second business: Vantage Flow Media",
      "VFM facts.",
      "",
      "## Shared notes",
      "Applies to both brands."
    ].join("\n");
    const out = filterBrandSections(md, "KYP Ads");
    expect(out).not.toContain("VFM facts.");
    expect(out).toContain("Applies to both brands.");
  });

  // A sub-heading under a brand section stays inside that brand's section:
  // "### Pricing" under "## Second business: Vantage Flow Media" is VFM
  // content, not a new unbranded section (NCPO fix brief, Dec 2 5:14 AM).
  const NESTED_BRAND_DOC = [
    "## Second business: Vantage Flow Media",
    "VFM is month-to-month.",
    "",
    "### Pricing",
    "VFM costs $999 no contracts.",
    "",
    "## Hours",
    "Open 9 to 5."
  ].join("\n");

  const TWO_LEVEL_NESTED_DOC = [
    "## Second business: Vantage Flow Media",
    "VFM facts.",
    "",
    "### Pricing",
    "VFM costs $999.",
    "",
    "#### Details",
    "VFM details here.",
    "",
    "## Hours",
    "Open 9 to 5."
  ].join("\n");

  it("drops sub-heading content under a brand section for the other brand, keeps it for its own brand", () => {
    const kyp = filterBrandSections(NESTED_BRAND_DOC, "KYP Ads");
    expect(kyp).not.toContain("VFM costs $999");
    expect(kyp).not.toContain("month-to-month");
    expect(kyp).not.toContain("Second business: Vantage Flow Media");
    const vfm = filterBrandSections(NESTED_BRAND_DOC, "Vantage Flow Media");
    expect(vfm).toContain("VFM costs $999 no contracts.");
    expect(vfm).toContain("VFM is month-to-month.");
  });

  it("a same-level or shallower heading ends the brand section and later unbranded content is kept", () => {
    const sameLevel = filterBrandSections(NESTED_BRAND_DOC, "KYP Ads");
    expect(sameLevel).not.toContain("VFM costs $999");
    expect(sameLevel).toContain("Open 9 to 5.");

    const shallower = [
      "## Second business: Vantage Flow Media",
      "VFM facts.",
      "",
      "### Pricing",
      "VFM costs $999.",
      "",
      "# Overview",
      "Shared overview."
    ].join("\n");
    const out = filterBrandSections(shallower, "KYP Ads");
    expect(out).not.toContain("VFM costs");
    expect(out).toContain("Shared overview.");
  });

  it("keeps two levels of nesting inside the brand section", () => {
    const kyp = filterBrandSections(TWO_LEVEL_NESTED_DOC, "KYP Ads");
    expect(kyp).not.toContain("VFM costs");
    expect(kyp).not.toContain("VFM details here.");
    expect(kyp).toContain("Open 9 to 5.");
    const vfm = filterBrandSections(TWO_LEVEL_NESTED_DOC, "Vantage Flow Media");
    expect(vfm).toContain("VFM costs $999.");
    expect(vfm).toContain("VFM details here.");
  });

  it("an unknown brand drops the whole nested block", () => {
    for (const brand of [null, undefined, ""]) {
      const out = filterBrandSections(TWO_LEVEL_NESTED_DOC, brand);
      expect(out).not.toContain("VFM facts.");
      expect(out).not.toContain("VFM costs");
      expect(out).not.toContain("VFM details here.");
      expect(out).toContain("Open 9 to 5.");
    }
  });
});

describe("filterBrandSections with a brand identity (key + displayName)", () => {
  // Bugbot High on PR #2470: the resolved brand KEY (e.g. "vfm") was
  // compared to the "business:" heading text ("Vantage Flow Media"), so
  // the key never matched, the brand's sections were dropped, and the
  // policy guard line was skipped too because a brand string was
  // resolved. A section matches when its heading equals the brand key
  // OR the brand's displayName (normalized).
  it("keeps the section when the heading equals the display name, not the key", () => {
    const out = filterBrandSections(KYP_VFM_IDENTITY, {
      key: "vfm",
      displayName: "Vantage Flow Media"
    });
    expect(out).toContain("no long-term contracts");
    expect(out).toContain("Second business: Vantage Flow Media");
  });

  it("keeps the section when the heading equals the key", () => {
    const out = filterBrandSections(KYP_VFM_IDENTITY, {
      key: "Vantage Flow Media",
      displayName: "VFM"
    });
    expect(out).toContain("no long-term contracts");
  });

  it("matches key and display name case-insensitively", () => {
    const out = filterBrandSections(KYP_VFM_IDENTITY, {
      key: "VFM",
      displayName: "vantage flow media"
    });
    expect(out).toContain("no long-term contracts");
  });

  it("drops the section when neither the key nor the display name matches the heading", () => {
    const out = filterBrandSections(KYP_VFM_IDENTITY, {
      key: "other",
      displayName: "Other Brand"
    });
    expect(out).not.toContain("no long-term contracts");
    expect(out).not.toContain("Second business: Vantage Flow Media");
  });

  it("an identity with no usable key or display name is unknown", () => {
    for (const brand of [
      { key: "", displayName: "" },
      { key: "  ", displayName: "   " }
    ]) {
      const out = filterBrandSections(KYP_VFM_IDENTITY, brand);
      expect(out).not.toContain("no long-term contracts");
      expect(out).toContain("Business Name: KYP Ads");
    }
  });

  it("a missing display name still matches on the key", () => {
    const out = filterBrandSections(KYP_VFM_IDENTITY, {
      key: "Vantage Flow Media",
      displayName: ""
    });
    expect(out).toContain("no long-term contracts");
  });

  it("a missing key still matches on the display name", () => {
    const out = filterBrandSections(KYP_VFM_IDENTITY, {
      key: "",
      displayName: "Vantage Flow Media"
    });
    expect(out).toContain("no long-term contracts");
  });
});

describe("findUnbrandedPersonaNames", () => {
  const SOUL_WITH_LEAK = [
    "You are the owner's assistant: warm, concise, helpful.",
    "Samantha answers the phone for every brand.",
    "",
    "<!-- fillrate-brand:soul:start -->",
    "## Second business: Fillrate",
    "",
    "Samantha from Fillrate handles fit calls.",
    "<!-- fillrate-brand:soul:end -->"
  ].join("\n");

  const SOUL_CLEAN = [
    "You are the owner's assistant: warm, concise, helpful.",
    "",
    "<!-- fillrate-brand:soul:start -->",
    "## Second business: Fillrate",
    "",
    "Samantha from Fillrate handles fit calls.",
    "<!-- fillrate-brand:soul:end -->"
  ].join("\n");

  it("flags a persona name in an unbranded soul block", () => {
    expect(findUnbrandedPersonaNames(SOUL_WITH_LEAK, ["Samantha"])).toEqual(["Samantha"]);
  });

  it("does not flag a persona name that only appears inside a brand section", () => {
    expect(findUnbrandedPersonaNames(SOUL_CLEAN, ["Samantha"])).toEqual([]);
  });

  it("matches persona names case-insensitively and deduplicates", () => {
    const md = "samantha answers.\n\nSAMANTHA again.";
    expect(findUnbrandedPersonaNames(md, ["Samantha", "samantha"])).toEqual(["Samantha"]);
  });

  it("returns every leaked persona name, not just the first", () => {
    const md = "Samantha and Quinn both answer the phone.";
    expect(findUnbrandedPersonaNames(md, ["Samantha", "Quinn", "Morgan"])).toEqual([
      "Samantha",
      "Quinn"
    ]);
  });

  it("returns an empty list for an empty document or no persona names", () => {
    expect(findUnbrandedPersonaNames("", ["Samantha"])).toEqual([]);
    expect(findUnbrandedPersonaNames(SOUL_WITH_LEAK, [])).toEqual([]);
    expect(findUnbrandedPersonaNames(SOUL_WITH_LEAK, ["", "  "])).toEqual([]);
  });

  it("returns an empty list when the document has no unbranded sections at all", () => {
    const fullyBranded = [
      "<!-- fillrate-brand:soul:start -->",
      "## Second business: Fillrate",
      "",
      "Samantha from Fillrate handles fit calls.",
      "<!-- fillrate-brand:soul:end -->"
    ].join("\n");
    expect(findUnbrandedPersonaNames(fullyBranded, ["Samantha"])).toEqual([]);
  });

  it("ignores non-string persona names", () => {
    expect(findUnbrandedPersonaNames(SOUL_WITH_LEAK, [7 as never, null as never])).toEqual([]);
  });
});
