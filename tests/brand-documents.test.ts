/**
 * Document brand marking: title, heading, and marker signals decide
 * whether a document may be shared with a call's brand. Exercised
 * through filterDocumentsForBrand, the production entry point.
 */
import { describe, expect, it } from "vitest";
import { parseBrandConfig } from "@/lib/brand-config";
import {
  filterDocumentsForBrand,
  type BrandDocumentScope
} from "@/lib/brand-documents";

const CONFIG = parseBrandConfig({
  brands: [
    { key: "brandx", displayName: "Brand X" },
    { key: "brandy", displayName: "Brand Y" }
  ]
})!;

const scopeX: BrandDocumentScope = {
  active: true,
  config: CONFIG,
  identity: { key: "brandx", displayName: "Brand X" }
};
const scopeY: BrandDocumentScope = {
  active: true,
  config: CONFIG,
  identity: { key: "brandy", displayName: "Brand Y" }
};
const scopeNone: BrandDocumentScope = { active: true, config: CONFIG, identity: null };
const inactive: BrandDocumentScope = { active: false, config: null, identity: null };
const failClosed: BrandDocumentScope = { active: true, config: null, identity: null };

type Doc = { title: string; content_md?: string | null; summary?: string | null };

/** Which scopes may share this document: X, Y, unresolved, fail-closed. */
function shareable(doc: Doc) {
  const kept = (scope: BrandDocumentScope) =>
    filterDocumentsForBrand([doc], scope).length === 1;
  return {
    x: kept(scopeX),
    y: kept(scopeY),
    none: kept(scopeNone),
    failClosed: kept(failClosed),
    inactive: kept(inactive)
  };
}

describe("document brand marking", () => {
  it("marks by title display name or key, as a whole phrase", () => {
    expect(shareable({ title: "Brand Y price sheet" })).toMatchObject({
      x: false,
      y: true,
      none: false
    });
    expect(shareable({ title: "brandx menu" })).toMatchObject({ x: true, y: false });
    // A key inside a larger word is not a marking.
    expect(shareable({ title: "Brandxyz menu" })).toMatchObject({
      x: true,
      y: true,
      none: true
    });
    expect(shareable({ title: "Price sheet" })).toMatchObject({ none: true });
  });

  it("marks by business heading, plain heading, and marker block", () => {
    expect(
      shareable({ title: "Terms", content_md: "## Second business: Brand X\n\nTerms." })
    ).toMatchObject({ x: true, y: false, none: false });
    expect(
      shareable({ title: "Terms", content_md: "# Brand Y pricing\n\nPrices." })
    ).toMatchObject({ x: false, y: true });
    expect(
      shareable({
        title: "Terms",
        content_md:
          "<!-- brandy-brand:identity:start -->\nTerms.\n<!-- brandy-brand:identity:end -->"
      })
    ).toMatchObject({ x: false, y: true, none: false });
  });

  it("a body mention without a heading or marker is not a marking", () => {
    expect(
      shareable({
        title: "Policy",
        content_md: "Brand X and Brand Y both follow this policy."
      })
    ).toMatchObject({ x: true, y: true, none: true });
  });

  it("a document marked for both brands shares with neither", () => {
    expect(shareable({ title: "Brand Y and Brand X comparison" })).toMatchObject({
      x: false,
      y: false,
      none: false,
      inactive: true
    });
  });

  it("summary headings mark too, and null content is safe", () => {
    expect(
      shareable({ title: "Terms", content_md: null, summary: "## Business: brandy\nSummary." })
    ).toMatchObject({ x: false, y: true });
    expect(shareable({ title: "Terms" })).toMatchObject({ none: true });
  });

  it("without a config, any marker or business heading blocks sharing", () => {
    expect(
      shareable({ title: "Terms", content_md: "<!-- brandy-brand:x:start -->\nTerms." })
    ).toMatchObject({ failClosed: false });
    expect(
      shareable({ title: "Terms", content_md: "## Second business: Brand Y\n\nTerms." })
    ).toMatchObject({ failClosed: false });
    // A title alone cannot be attributed without a config.
    expect(shareable({ title: "Brand Y terms" })).toMatchObject({ failClosed: true });
    expect(shareable({ title: "Terms" })).toMatchObject({ failClosed: true });
  });

  it("inactive tenants share everything", () => {
    expect(shareable({ title: "Brand X terms" }).inactive).toBe(true);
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

  it("a blank display name or key never marks a document", () => {
    const degenerate: BrandDocumentScope = {
      active: true,
      config: { brands: [{ key: " ", displayName: "  " }] } as never,
      identity: null
    };
    expect(filterDocumentsForBrand([{ title: "Price sheet" }], degenerate)).toHaveLength(1);
  });
});
