/**
 * Brand marking on business documents (per-conversation brand
 * separation, voice PR).
 *
 * A document belongs to a brand when its title or content marks it
 * that way: the title names the brand, a content heading names the
 * brand or carries a "business: <brand>" section heading, or the
 * content carries a "<key>-brand:" marker block (the same markers the
 * vault sections use). A document marked for another brand must never
 * be shared with, or quoted to, this call's brand; a document marked
 * for no brand is shared as before.
 *
 * A plain mention of a brand name in body text is not a marking: a
 * shared policy that happens to name both brands in a sentence is not
 * thereby one brand's document. Headings and markers are the owner's
 * structural signals, and the title is the document's own name.
 */

import type { BrandConfig } from "@/lib/brand-config";
import type { BrandIdentity } from "@/lib/brand-sections";

/** The brand scope a document read runs under. */
export type BrandDocumentScope = {
  /** True when the tenant has a brand config (brand handling runs). */
  active: boolean;
  /** Parsed config, or null when inactive or the config read failed. */
  config: BrandConfig | null;
  /** The call's resolved brand, or null when none resolved. */
  identity: BrandIdentity | null;
};

type BrandMarkableDocument = {
  title: string;
  content_md?: string | null;
  summary?: string | null;
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** True when `text` contains `phrase` as a whole phrase, case-insensitive. */
function containsPhrase(text: string, phrase: string): boolean {
  const wanted = phrase.trim();
  if (!wanted) return false;
  const re = new RegExp(
    `(?<![a-z0-9])${escapeRegExp(wanted)}(?![a-z0-9])`,
    "i"
  );
  return re.test(text);
}

const HEADING_LINE_RE = /^#{1,6}\s+(\S.*)$/;
const BRAND_MARKER_RE = /<!--\s*([\w-]+)-brand:[^>]*-->/g;
const BUSINESS_HEADING_RE = /\bbusiness\s*:\s*(\S.*)$/i;

/**
 * The brand keys a document is marked for, in config order. With no
 * config (the config read failed and the caller is failing closed),
 * any brand marker or "business:" heading marks the document for an
 * unknown brand, reported as the single key "*".
 */
function documentMarkedBrandKeys(
  doc: BrandMarkableDocument,
  config: BrandConfig | null
): string[] {
  const content = `${doc.content_md ?? ""}\n${doc.summary ?? ""}`;
  const headings: string[] = [];
  for (const line of content.split("\n")) {
    const match = HEADING_LINE_RE.exec(line.trim());
    if (match) headings.push(match[1].trim());
  }
  if (!config) {
    const hasMarker = /<!--\s*[\w-]+-brand:[^>]*-->/.test(content);
    const hasBusinessHeading = headings.some((h) => BUSINESS_HEADING_RE.test(h));
    return hasMarker || hasBusinessHeading ? ["*"] : [];
  }
  const marked: string[] = [];
  for (const brand of config.brands) {
    const names = [brand.displayName, brand.key];
    const inTitle = names.some((name) => containsPhrase(doc.title, name));
    const inHeading = headings.some((heading) => {
      const business = BUSINESS_HEADING_RE.exec(heading);
      if (business) {
        const named = business[1].trim().toLowerCase();
        if (named === brand.key.toLowerCase() || named === brand.displayName.toLowerCase()) {
          return true;
        }
      }
      return names.some((name) => containsPhrase(heading, name));
    });
    let inMarker = false;
    for (const match of content.matchAll(BRAND_MARKER_RE)) {
      if (match[1].toLowerCase() === brand.key.toLowerCase()) inMarker = true;
    }
    if (inTitle || inHeading || inMarker) marked.push(brand.key);
  }
  return marked;
}

/**
 * True when this document may be shared with, or quoted to, a call in
 * this brand scope. Only called for active tenants (the caller returns
 * the list untouched when inactive, so inactive tenants share
 * everything, exactly as before). An unmarked document shares, a
 * document marked only for the call's brand shares, and anything
 * marked for another brand (or for any brand when the call resolved to
 * none) does not.
 */
function isDocumentShareableForBrand(
  doc: BrandMarkableDocument,
  scope: BrandDocumentScope
): boolean {
  const marked = documentMarkedBrandKeys(doc, scope.config);
  if (marked.length === 0) return true;
  if (!scope.identity) return false;
  return marked.every((key) => key === scope.identity!.key);
}

/** The documents in `docs` shareable under this brand scope, in order. */
export function filterDocumentsForBrand<T extends BrandMarkableDocument>(
  docs: T[],
  scope: BrandDocumentScope
): T[] {
  if (!scope.active) return docs;
  return docs.filter((doc) => isDocumentShareableForBrand(doc, scope));
}
