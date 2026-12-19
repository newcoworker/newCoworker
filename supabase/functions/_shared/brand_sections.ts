/**
 * Brand-scoped knowledge sections, Deno edge mirror.
 *
 * This module mirrors src/lib/brand-sections.ts the same way
 * `brand_config.ts` mirrors src/lib/brand-config.ts: the edge runtime
 * cannot import from `@/lib/*`, so the parser and filter are duplicated
 * here and pinned by tests/brand-edge-lockstep.test.ts. Change one,
 * change both.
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
 * `brandOnlySections` is mirror-only: the SMS worker injects exactly
 * the brand's slice into the customer preamble (the unbranded sections
 * already live in Rowboat's stored instructions, so re-injecting them
 * would duplicate the prompt). The Node side never needs the brand-only
 * slice (`buildAgentInstructions` filters in place), so there is no
 * src/lib counterpart and no knip-visible export to keep in step.
 */

/** A brand as the resolver knows it: the canonical key plus the display name. */
export type BrandIdentity = {
  /** Canonical brand key, e.g. "vfm". Normalized to lowercase by the parser. */
  key: string;
  /** Display name, e.g. "Vantage Flow Media". */
  displayName: string;
};

/**
 * Normalize a brand argument to an identity, or null when it carries no
 * usable brand (null, undefined, an empty string, or an identity with
 * neither a key nor a display name). A bare string is its own key and
 * display name, so existing string callers keep matching on the heading
 * text. A half-empty identity borrows the other half, so a key-only or
 * display-name-only identity still matches.
 */
export function toBrandIdentity(
  brand: string | BrandIdentity | null | undefined
): BrandIdentity | null {
  if (typeof brand === "string") {
    const key = brand.trim();
    return key.length > 0 ? { key, displayName: key } : null;
  }
  if (!brand) return null;
  const key = brand.key.trim();
  const displayName = brand.displayName.trim();
  if (key.length === 0 && displayName.length === 0) return null;
  return { key: key || displayName, displayName: displayName || key };
}

/** A heading that marks a section as belonging to a named brand. */
const BRAND_SECTION_HEADING_RE = /\bbusiness\s*:\s*(\S.*)$/i;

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

type BrandSection = {
  /** Heading text without the # marks; null for a pre-heading intro block. */
  heading: string | null;
  /** Brand this section belongs to, or null when it is unbranded. */
  brand: string | null;
  /** The section's full text, heading line included. Reassembly-faithful. */
  content: string;
};

const HEADING_RE = /^(#{1,6})\s+(\S.*)$/;

/**
 * A marker-delimited brand block opener, e.g.
 * `<!-- vfm-brand:identity:start -->` (apply-vfm-brand.ts). A line like
 * this starts a brand section even before its heading, so the whole
 * marked block (markers included) is dropped or kept as one unit.
 */
const BRAND_MARKER_START_RE = /^<!--\s*[\w-]+-brand:[^>]*:start\s*-->$/;

/** Any brand-block marker line (start or end), e.g. `<!-- vfm-brand:soul:end -->`. */
const BRAND_MARKER_RE = /^<!--\s*[\w-]+-brand:[^>]*\s*-->$/;

/** The brand a heading marks, or null when it marks none. */
function brandFromHeading(heading: string): string | null {
  const match = BRAND_SECTION_HEADING_RE.exec(heading);
  if (!match) return null;
  // The capture starts with a non-space char, so the trimmed name is
  // never empty: a "business:" heading with no name fails the regex.
  return match[1].trim();
}

/**
 * Split a markdown document into heading-led sections, tagging each with
 * the brand its heading marks (null when unbranded). Joining every
 * section's `content` with "\n" reproduces the input byte-for-byte.
 *
 * A heading nested deeper than the brand heading (more # marks) stays
 * inside the brand section until a heading of the same or shallower level
 * appears: a "### Pricing" under "## Second business: Vantage Flow Media"
 * is VFM content, not a new unbranded section. The level of the open
 * brand section is tracked on the group for this.
 *
 * A brand-block opener line (`<!-- vfm-brand:identity:start -->`) also
 * starts a section, so a marker-delimited block is one section; the
 * brand is taken from the first "business:" heading inside it. A section
 * with a brand marker but no "business:" heading (the VFM soul section,
 * "Serving two businesses") is unbranded and always kept: it holds the
 * shared two-business behavior rules, not one brand's policy facts.
 * Mirrors `splitIdentitySections` (src/lib/knowledge-tools/identity-sections.ts).
 */
function splitBrandSections(md: string): BrandSection[] {
  const lines = md.split("\n");
  const groups: Array<{
    heading: string | null;
    /** Level of the heading that marked this group as a brand section, or null when unbranded. */
    brandLevel: number | null;
    lines: string[];
  }> = [];
  for (const line of lines) {
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      const heading = headingMatch[2].trim();
      const level = headingMatch[1].length;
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
        prev.heading = heading;
        if (prev.brandLevel === null && brandFromHeading(heading)) {
          prev.brandLevel = level;
        }
        prev.lines.push(line);
        continue;
      }
      // A heading nested deeper than the open brand section's heading
      // stays inside that section; a heading of the same or shallower
      // level ends it.
      if (prev && prev.brandLevel !== null && level > prev.brandLevel) {
        prev.lines.push(line);
        continue;
      }
      groups.push({
        heading,
        brandLevel: brandFromHeading(heading) ? level : null,
        lines: [line],
      });
    } else if (BRAND_MARKER_START_RE.test(line)) {
      groups.push({ heading: null, brandLevel: null, lines: [line] });
    } else if (groups.length === 0) {
      groups.push({ heading: null, brandLevel: null, lines: [line] });
    } else {
      groups[groups.length - 1].lines.push(line);
    }
  }
  return groups.map((g) => {
    let brand: string | null = null;
    for (const line of g.lines) {
      const headingMatch = HEADING_RE.exec(line);
      if (headingMatch) {
        const found = brandFromHeading(headingMatch[2].trim());
        if (found) {
          brand = found;
          break;
        }
      }
    }
    return { heading: g.heading, brand, content: g.lines.join("\n") };
  });
}

function normalizeBrand(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * Return the markdown with brand-scoped sections filtered for a
 * conversation attributed to `brand` (null/empty = unknown).
 *
 * `brand` is the resolved brand key, or the brand identity (key plus
 * display name) when the caller has it. A section matches when its
 * heading equals the brand key OR the brand's display name
 * (case-insensitive): headings name the brand ("Vantage Flow Media")
 * while the resolver returns the key ("vfm"), and comparing the key to
 * the heading alone never matched.
 *
 * - brand given: keep unbranded sections plus sections for that brand
 *   (case-insensitive); drop every other brand's sections.
 * - brand unknown: drop ALL brand-scoped sections (their policy facts
 *   are withheld); unbranded sections pass through untouched.
 *
 * Kept sections are returned byte-for-byte, so a document with no brand
 * sections round-trips unchanged.
 */
export function filterBrandSections(
  md: string,
  brand: string | BrandIdentity | null | undefined
): string {
  if (md.length === 0) return md;
  const identity = toBrandIdentity(brand);
  const sections = splitBrandSections(md);
  const kept = sections.filter((s) => {
    if (s.brand === null) return true; // pragma: allowlist secret
    if (!identity) return false;
    const heading = normalizeBrand(s.brand);
    return (
      heading === normalizeBrand(identity.key) ||
      heading === normalizeBrand(identity.displayName)
    );
  });
  return kept.map((s) => s.content).join("\n");
}

/**
 * Only the sections tagged with `brand`, joined. The SMS worker injects
 * exactly these into the customer preamble: the unbranded sections
 * already live in Rowboat's stored instructions, so re-injecting them
 * would duplicate the prompt. Empty when the document has no section
 * for this brand (the caller then injects nothing and the turn proceeds
 * brand-free). Mirror-only: the Node side never needs the brand-only
 * slice, so there is no src/lib counterpart.
 *
 * `brand` is a key string or a brand identity. A heading matches the
 * key or the display name, same rule as filterBrandSections, so a
 * heading "Vantage Flow Media" matches the resolved key "vfm".
 */
export function brandOnlySections(
  md: string,
  brand: string | BrandIdentity | null | undefined
): string {
  if (md.length === 0) return "";
  const identity = toBrandIdentity(brand);
  if (!identity) return "";
  const sections = splitBrandSections(md);
  const kept = sections.filter((s) => {
    if (s.brand === null) return false;
    const heading = normalizeBrand(s.brand);
    return (
      heading === normalizeBrand(identity.key) ||
      heading === normalizeBrand(identity.displayName)
    );
  });
  return kept.map((s) => s.content).join("\n");
}

/**
 * Soul lint: persona names that appear in UNBRANDED sections.
 *
 * Unbranded soul blocks stay shared across brands, so a persona name
 * (e.g. "Samantha" for Fillrate) inside one leaks that brand's persona
 * into every conversation. The name belongs inside a brand-scoped
 * section (a `business:` heading or a `<key>-brand:` fenced block).
 *
 * Returns the distinct persona names found in unbranded sections
 * (case-insensitive substring match; persona names are distinctive
 * enough that a substring hit is a real leak). Empty when the document
 * has no persona name outside a brand section, or when no persona names
 * were configured. The vault sync logs a warning with the result so the
 * owner can move the name into the right block.
 */
export function findUnbrandedPersonaNames(md: string, personaNames: string[]): string[] {
  const names = personaNames
    .filter((n): n is string => typeof n === "string" && n.trim().length > 0)
    .map((n) => n.trim());
  if (md.length === 0 || names.length === 0) return [];
  const unbranded = splitBrandSections(md).filter((s) => s.brand === null);
  if (unbranded.length === 0) return [];
  const haystack = unbranded.map((s) => s.content).join("\n").toLowerCase();
  const found: string[] = [];
  const seenLower = new Set<string>();
  for (const name of names) {
    const lower = name.toLowerCase();
    if (haystack.includes(lower) && !seenLower.has(lower)) {
      seenLower.add(lower);
      found.push(name);
    }
  }
  return found;
}

/**
 * The scoping line a resolved brand's prompt block carries. It names
 * the brand and states the facts in the prompt are that brand's facts
 * for this conversation, so the model may use them for contract
 * terms, prices, and trial offers instead of handing off under
 * BRAND_POLICY_GUARD_LINE. Shared by the SMS brand injection and the
 * voice vault scoping so both surfaces scope the model the same way.
 */
export function brandInjectionScopingLine(displayName: string): string {
  return `The customer in this conversation is talking to ${displayName}. The brand facts below are ${displayName}'s facts for this conversation: use them when answering questions about ${displayName}'s contract terms, prices, or trial offers.`;
}
