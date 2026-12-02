import { describe, expect, it } from "vitest";
import { filterBrandSections } from "@/lib/brand-sections";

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
});
