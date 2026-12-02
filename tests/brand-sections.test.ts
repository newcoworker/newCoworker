import { describe, expect, it } from "vitest";
import {
  brandFromHeading,
  extractBrandNames,
  filterBrandSections,
  hasBrandSections,
  resolveBrand,
  splitBrandSections
} from "@/lib/brand-sections";

/**
 * Unit tests for the brand-sections parser (src/lib/brand-sections.ts).
 * These pin 100% coverage on the module: every exported helper is
 * exercised, including the ones buildAgentInstructions does not call
 * (extractBrandNames, hasBrandSections, resolveBrand), so the repo's
 * coverage gate stays green.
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

describe("brandFromHeading", () => {
  it("returns the brand name after a business: marker", () => {
    expect(brandFromHeading("Second business: Vantage Flow Media")).toBe(
      "Vantage Flow Media"
    );
  });

  it("returns null for a heading that marks no brand", () => {
    expect(brandFromHeading("Serving two businesses")).toBeNull();
    expect(brandFromHeading("Business Name: KYP Ads")).toBeNull();
  });

  it("returns null for a null heading and for a bare marker with no name", () => {
    expect(brandFromHeading(null)).toBeNull();
    expect(brandFromHeading("business:")).toBeNull();
    expect(brandFromHeading("business:   ")).toBeNull();
  });
});

describe("splitBrandSections", () => {
  it("round-trips a document with no brand sections byte-for-byte", () => {
    const md = "Business Name: KYP Ads\n\nWe run Meta ads.";
    const sections = splitBrandSections(md);
    expect(sections.map((s) => s.content).join("\n")).toBe(md);
    expect(sections.every((s) => s.brand === null)).toBe(true);
  });

  it("tags the marker-delimited VFM block with its brand", () => {
    const sections = splitBrandSections(KYP_VFM_IDENTITY);
    expect(sections.length).toBe(2);
    expect(sections[0].brand).toBeNull();
    expect(sections[1].brand).toBe("Vantage Flow Media");
    expect(sections[1].heading).toBe("Second business: Vantage Flow Media");
    expect(sections.map((s) => s.content).join("\n")).toBe(KYP_VFM_IDENTITY);
  });

  it("returns no sections for an empty document", () => {
    expect(splitBrandSections("")).toEqual([]);
  });

  it("a marker block with no business heading is unbranded and always kept", () => {
    const md = [
      "You are the assistant.",
      "<!-- vfm-brand:soul:start -->",
      "## Serving two businesses",
      "",
      "You help with BOTH businesses.",
      "<!-- vfm-brand:soul:end -->"
    ].join("\n");
    const sections = splitBrandSections(md);
    expect(sections.every((s) => s.brand === null)).toBe(true);
    expect(filterBrandSections(md, null)).toBe(md);
  });
});

describe("extractBrandNames", () => {
  it("returns the marked brand names in first-seen order", () => {
    expect(extractBrandNames(KYP_VFM_IDENTITY)).toEqual(["Vantage Flow Media"]);
  });

  it("dedupes the same brand case-insensitively", () => {
    const md = [
      "## Second business: Vantage Flow Media",
      "VFM facts.",
      "## Third business: vantage flow media",
      "More VFM facts."
    ].join("\n");
    expect(extractBrandNames(md)).toEqual(["Vantage Flow Media"]);
  });

  it("returns an empty list when nothing is marked", () => {
    expect(extractBrandNames("Business Name: KYP Ads\n\nWe run Meta ads.")).toEqual([]);
  });
});

describe("hasBrandSections", () => {
  it("is true when a brand section exists and false otherwise", () => {
    expect(hasBrandSections(KYP_VFM_IDENTITY)).toBe(true);
    expect(hasBrandSections("Business Name: KYP Ads")).toBe(false);
    expect(hasBrandSections("")).toBe(false);
  });
});

describe("filterBrandSections", () => {
  it("keeps the matching brand and drops the other", () => {
    const out = filterBrandSections(KYP_VFM_IDENTITY, "Vantage Flow Media");
    expect(out).toContain("no long-term contracts");
    expect(out).toContain("Business Name: KYP Ads");
  });

  it("drops every brand section when the brand is unknown", () => {
    const out = filterBrandSections(KYP_VFM_IDENTITY, null);
    expect(out).not.toContain("no long-term contracts");
    expect(out).toContain("Business Name: KYP Ads");
  });

  it("returns an empty document unchanged", () => {
    expect(filterBrandSections("", null)).toBe("");
    expect(filterBrandSections("", "KYP Ads")).toBe("");
  });
});

describe("resolveBrand", () => {
  const NAMES = ["KYP Ads", "Vantage Flow Media"];

  it("returns the single brand whose name appears in an attribution signal", () => {
    expect(resolveBrand(["KYP Ads lead form"], NAMES)).toBe("KYP Ads");
    expect(resolveBrand(["flow: Vantage Flow Media onboarding"], NAMES)).toBe("Vantage Flow Media");
  });

  it("matches case-insensitively", () => {
    expect(resolveBrand(["VANTAGE FLOW MEDIA"], NAMES)).toBe("Vantage Flow Media");
  });

  it("returns null when no signal matches, or when signals are empty", () => {
    expect(resolveBrand(["unrelated-source"], NAMES)).toBeNull();
    expect(resolveBrand([], NAMES)).toBeNull();
    expect(resolveBrand([null, undefined, "   "], NAMES)).toBeNull();
  });

  it("returns null when no brand names are known", () => {
    expect(resolveBrand(["kyp-ads"], [])).toBeNull();
  });

  it("returns null when more than one brand matches (ambiguous, fail closed)", () => {
    expect(resolveBrand(["KYP Ads and Vantage Flow Media"], NAMES)).toBeNull();
  });
});
