/**
 * Brand-scoped knowledge sections.
 *
 * A single tenant can serve two businesses (KYP Ads + Vantage Flow Media
 * share one tenant, 056034a7). The business knowledge markdown holds a
 * section marked as belonging to the second brand, e.g.:
 *
 *   ## Second business: Vantage Flow Media
 *   Vantage Flow Media is month-to-month with no long-term contracts.
 *
 * Without scoping, the prompt assembly injects that section into EVERY
 * conversation, so a KYP lead asking about a trial hears VFM's
 * "no long-term contracts" wording (Nov 26, 2026: Proudly Pools).
 *
 * The rule, per the NCPO brief:
 * - A section marked as belonging to a named brand is only injected into
 *   a conversation attributed to that brand (by lead source, flow, or
 *   inbound number), and is never quoted to a contact of the other brand.
 * - When the brand can't be determined, policy facts from either brand
 *   (contract terms, prices, trials) are withheld and the AI asks or
 *   hands to the owner.
 *
 * This module is the parser + filter. `buildAgentInstructions` (the shared
 * prompt assembly in src/lib/vps/sync-vault.ts) applies it; the per-turn
 * engines pass the conversation's brand, the vault sync passes none
 * (unknown), so the synced Rowboat instructions never carry a brand's
 * policy facts to the wrong contact.
 *
 * No new tenant data: brand names come from the "business:" headings
 * already in the config, and the conversation's brand is matched against
 * the attribution the caller already has (lead source, flow, inbound
 * number / page). A heading that does not mark a brand is unbranded and
 * always included.
 */

/** A heading that marks a section as belonging to a named brand. */
export const BRAND_SECTION_HEADING_RE = /\bbusiness\s*:\s*(.+)$/i;

/**
 * Line the prompt carries when the conversation's brand is unknown and
 * the config holds brand-scoped sections. It tells the AI not to state
 * policy facts from memory (it cannot know which brand's policy applies)
 * and to hand the conversation to the owner.
 *
 * It deliberately does NOT tell the AI to ask which business the contact
 * means: the owner's standing rule (docs/tenants/kyp-ads.md, "Second
 * brand"; vfm-brand-content.ts) is that the assistant never asks which
 * business a contact means, and the soul section already in the prompt
 * covers answering in a way that works for either brand until it is clear.
 * The brief's "asks or hands to the owner" is satisfied by the hand-off.
 */
export const BRAND_POLICY_GUARD_LINE =
  "When a customer asks about contract terms, prices, or trial offers, do not state them from memory. Hand the conversation to the owner.";

export type BrandSection = {
  /** Heading text without the # marks; null for a pre-heading intro block. */
  heading: string | null;
  /** Brand this section belongs to, or null when it is unbranded. */
  brand: string | null;
  /** The section's full text, heading line included. Reassembly-faithful. */
  content: string;
};

const HEADING_RE = /^#{1,6}\s+(\S.*)$/;

/**
 * A marker-delimited brand block opener, e.g.
 * `<!-- vfm-brand:identity:start -->` (apply-vfm-brand.ts). A line like
 * this starts a brand section even before its heading, so the whole
 * marked block (markers included) is dropped or kept as one unit.
 */
const BRAND_MARKER_START_RE = /^<!--\s*[\w-]+-brand:[^>]*:start\s*-->$/;

/** Any brand-block marker line (start or end), e.g. `<!-- vfm-brand:soul:end -->`. */
const BRAND_MARKER_RE = /^<!--\s*[\w-]+-brand:[^>]*\s*-->$/;

/** The brand a heading marks, or null when it marks none. Exported for tests. */
export function brandFromHeading(heading: string | null): string | null {
  if (!heading) return null;
  const match = BRAND_SECTION_HEADING_RE.exec(heading);
  if (!match) return null;
  const name = match[1].trim();
  return name.length > 0 ? name : null;
}

/**
 * Split a markdown document into heading-led sections, tagging each with
 * the brand its heading marks (null when unbranded). Joining every
 * section's `content` with "\n" reproduces the input byte-for-byte.
 *
 * A brand-block opener line (`<!-- vfm-brand:identity:start -->`) also
 * starts a section, so a marker-delimited block is one section; the
 * brand is taken from the first "business:" heading inside it. A section
 * with a brand marker but no "business:" heading (the VFM soul section,
 * "Serving two businesses") is unbranded and always kept: it holds the
 * shared two-business behavior rules, not one brand's policy facts.
 * Mirrors `splitIdentitySections` (src/lib/knowledge-tools/identity-sections.ts).
 */
export function splitBrandSections(md: string): BrandSection[] {
  if (md.length === 0) return [];
  const lines = md.split("\n");
  const groups: Array<{ heading: string | null; lines: string[] }> = [];
  for (const line of lines) {
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      const prev = groups[groups.length - 1];
      // A heading joins the preceding group when that group is only blank
      // lines and/or brand-marker lines: the marker-delimited block and its
      // heading are one section (the brand comes from the heading inside
      // it), not a dangling marker section plus a separate heading section.
      if (
        prev &&
        prev.heading === null &&
        prev.lines.every((l) => l.trim() === "" || BRAND_MARKER_RE.test(l))
      ) {
        prev.heading = headingMatch[1].trim();
        prev.lines.push(line);
        continue;
      }
      groups.push({ heading: headingMatch[1].trim(), lines: [line] });
    } else if (BRAND_MARKER_START_RE.test(line)) {
      groups.push({ heading: null, lines: [line] });
    } else if (groups.length === 0) {
      groups.push({ heading: null, lines: [line] });
    } else {
      groups[groups.length - 1].lines.push(line);
    }
  }
  return groups.map((g) => {
    let brand: string | null = null;
    for (const line of g.lines) {
      const headingMatch = HEADING_RE.exec(line);
      if (headingMatch) {
        const found = brandFromHeading(headingMatch[1].trim());
        if (found) {
          brand = found;
          break;
        }
      }
    }
    return { heading: g.heading, brand, content: g.lines.join("\n") };
  });
}

/** Unique brand names marked in a markdown document, in first-seen order. */
export function extractBrandNames(md: string): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const section of splitBrandSections(md)) {
    if (section.brand) {
      const key = section.brand.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        names.push(section.brand);
      }
    }
  }
  return names;
}

/** True when the document holds at least one brand-scoped section. */
export function hasBrandSections(md: string): boolean {
  return splitBrandSections(md).some((s) => s.brand !== null);
}

function normalizeBrand(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * Return the markdown with brand-scoped sections filtered for a
 * conversation attributed to `brand` (null/empty = unknown).
 *
 * - brand given: keep unbranded sections plus sections for that brand
 *   (case-insensitive); drop every other brand's sections.
 * - brand unknown: drop ALL brand-scoped sections (their policy facts
 *   are withheld); unbranded sections pass through untouched.
 *
 * Kept sections are returned byte-for-byte, so a document with no brand
 * sections round-trips unchanged.
 */
export function filterBrandSections(md: string, brand: string | null | undefined): string {
  if (md.length === 0) return md;
  const want = typeof brand === "string" ? normalizeBrand(brand) : "";
  const sections = splitBrandSections(md);
  const kept = sections.filter((s) => {
    if (s.brand === null) return true;
    if (!want) return false;
    return normalizeBrand(s.brand) === want;
  });
  return kept.map((s) => s.content).join("\n");
}

/**
 * Resolve a conversation's brand from the attribution the caller already
 * has (lead source, flow name/id, inbound number, page id, ...), matched
 * against the brand names parsed from the tenant's config.
 *
 * Returns the single brand whose name appears (case-insensitive) in any
 * attribution signal, or null when none matches or more than one does
 * (ambiguous: fail closed to unknown, the policy facts stay withheld).
 */
export function resolveBrand(
  attribution: Array<string | null | undefined>,
  brandNames: string[]
): string | null {
  const signals = attribution
    .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    .map((s) => s.toLowerCase());
  if (signals.length === 0 || brandNames.length === 0) return null;
  const matches = brandNames.filter((name) =>
    signals.some((signal) => signal.includes(name.toLowerCase()))
  );
  return matches.length === 1 ? matches[0] : null;
}
