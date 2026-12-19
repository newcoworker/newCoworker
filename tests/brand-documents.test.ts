/**
 * Document brand marking: title, heading, and marker signals decide
 * whether a document may be shared with a call's brand.
 */
import { describe, expect, it } from "vitest";
import { parseBrandConfig } from "@/lib/brand-config";
import {
  documentMarkedBrandKeys,
  filterDocumentsForBrand,
  isDocumentShareableForBrand,
  type BrandDocumentScope
} from "@/lib/brand-documents";

const CONFIG = parseBrandConfig({
  brands: [
    { key: "brandx", displayName: "Brand X" },
    { key: "brandy", displayName: "Brand Y" }
  ]
})!;

const scopeY: BrandDocumentScope = {
  active: true,
  config: CONFIG,
  identity: { key: "brandy", displayName: "Brand Y" }
};
const scopeNone: BrandDocumentScope = { active: true, config: CONFIG, identity: null };
const inactive: BrandDocumentScope = { active: false, config: null, identity: null };

describe("documentMarkedBrandKeys", () => {
  it("marks by title display name or key, as a whole phrase", () => {
    expect(documentMarkedBrandKeys({ title: "Brand Y price sheet" }, CONFIG)).toEqual([
      "brandy"
    ]);
    expect(documentMarkedBrandKeys({ title: "brandx menu" }, CONFIG)).toEqual(["brandx"]);
    // A key inside a larger word is not a marking.
    expect(documentMarkedBrandKeys({ title: "Brandxyz menu" }, CONFIG)).toEqual([]);
    expect(documentMarkedBrandKeys({ title: "Price sheet" }, CONFIG)).toEqual([]);
  });

  it("marks by business heading, plain heading, and marker block", () => {
    expect(
      documentMarkedBrandKeys(
        { title: "Terms", content_md: "## Second business: Brand X\n\nTerms." },
        CONFIG
      )
    ).toEqual(["brandx"]);
    expect(
      documentMarkedBrandKeys(
        { title: "Terms", content_md: "# Brand Y pricing\n\nPrices." },
        CONFIG
      )
    ).toEqual(["brandy"]);
    expect(
      documentMarkedBrandKeys(
        {
          title: "Terms",
          content_md: "<!-- brandy-brand:identity:start -->\nTerms.\n<!-- brandy-brand:identity:end -->"
        },
        CONFIG
      )
    ).toEqual(["brandy"]);
  });

  it("a body mention without a heading or marker is not a marking", () => {
    expect(
      documentMarkedBrandKeys(
        { title: "Policy", content_md: "Brand X and Brand Y both follow this policy." },
        CONFIG
      )
    ).toEqual([]);
  });

  it("marks both brands when both are named, in config order", () => {
    expect(
      documentMarkedBrandKeys({ title: "Brand Y and Brand X comparison" }, CONFIG)
    ).toEqual(["brandx", "brandy"]);
  });

  it("summary headings mark too, and null content is safe", () => {
    expect(
      documentMarkedBrandKeys(
        { title: "Terms", content_md: null, summary: "## Business: brandy\nSummary." },
        CONFIG
      )
    ).toEqual(["brandy"]);
    expect(documentMarkedBrandKeys({ title: "Terms" }, CONFIG)).toEqual([]);
  });

  it("without a config, any marker or business heading marks unknown", () => {
    expect(
      documentMarkedBrandKeys(
        { title: "Terms", content_md: "<!-- brandy-brand:x:start -->\nTerms." },
        null
      )
    ).toEqual(["*"]);
    expect(
      documentMarkedBrandKeys(
        { title: "Terms", content_md: "## Second business: Brand Y\n\nTerms." },
        null
      )
    ).toEqual(["*"]);
    expect(documentMarkedBrandKeys({ title: "Brand Y terms" }, null)).toEqual([]);
  });
});

describe("isDocumentShareableForBrand", () => {
  it("inactive tenants share everything", () => {
    expect(isDocumentShareableForBrand({ title: "Brand X terms" }, inactive)).toBe(true);
  });

  it("unmarked and own-brand documents share; other-brand documents do not", () => {
    expect(isDocumentShareableForBrand({ title: "Price sheet" }, scopeY)).toBe(true);
    expect(isDocumentShareableForBrand({ title: "Brand Y price sheet" }, scopeY)).toBe(true);
    expect(isDocumentShareableForBrand({ title: "Brand X price sheet" }, scopeY)).toBe(false);
    expect(
      isDocumentShareableForBrand({ title: "Brand X and Brand Y comparison" }, scopeY)
    ).toBe(false);
  });

  it("no resolved brand shares only unmarked documents", () => {
    expect(isDocumentShareableForBrand({ title: "Price sheet" }, scopeNone)).toBe(true);
    expect(isDocumentShareableForBrand({ title: "Brand Y price sheet" }, scopeNone)).toBe(
      false
    );
  });

  it("fail-closed scope without config blocks marked documents only", () => {
    const failClosed: BrandDocumentScope = { active: true, config: null, identity: null };
    expect(
      isDocumentShareableForBrand(
        { title: "Terms", content_md: "## Second business: Brand Y\n\nTerms." },
        failClosed
      )
    ).toBe(false);
    expect(isDocumentShareableForBrand({ title: "Terms" }, failClosed)).toBe(true);
  });

  it("filterDocumentsForBrand keeps order and returns the same list inactive", () => {
    const docs = [
      { title: "Brand X terms" },
      { title: "Price sheet" },
      { title: "Brand Y terms" }
    ];
    expect(filterDocumentsForBrand(docs, scopeY).map((d) => d.title)).toEqual([
      "Price sheet",
      "Brand Y terms"
    ]);
    expect(filterDocumentsForBrand(docs, inactive)).toBe(docs);
  });
});

describe("documentMarkedBrandKeys degenerate config", () => {
  it("a blank display name or key never marks a document", () => {
    const degenerate = {
      brands: [{ key: " ", displayName: "  " }]
    } as never;
    expect(documentMarkedBrandKeys({ title: "Price sheet" }, degenerate)).toEqual([]);
  });
});
