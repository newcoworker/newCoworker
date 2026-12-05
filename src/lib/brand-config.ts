/**
 * Per-business brand config (per-conversation brand separation).
 *
 * A tenant with two brands in one brain (HQ + Fillrate; KYP Ads + VFM)
 * configures its brands on the business row (`businesses.brand_config`,
 * migration 20261205165553). The config is what the brand resolver
 * (src/lib/brand-resolver.ts) matches against: contact tags, Meta page
 * ids, lead source, and inbound numbers all resolve through it.
 *
 * Shape (all fields except key/displayName optional):
 *   {
 *     "brands": [
 *       {
 *         "key": "fillrate",
 *         "displayName": "Fillrate",
 *         "tagMapping": { "fillrate-lead": "fillrate" },
 *         "tagPrefixes": { "fillrate-": "fillrate" },
 *         "pageIds": ["123456789"],
 *         "numbers": ["+16025550142"],
 *         "personaNames": ["Samantha"]
 *       }
 *     ]
 *   }
 *
 * `parseBrandConfig` is the only way to read it: anything malformed
 * parses to null (fail-closed, the conversation gets the primary brand
 * only and no other brand's sections leak). Keys are normalized to
 * lowercase; a mapping that points at a brand key with no definition
 * is dropped at parse time so the resolver can never return a brand
 * the config does not know.
 */

/** One brand a tenant serves, as configured on the business row. */
type BrandDefinition = {
  /** Canonical brand key, e.g. "fillrate". Normalized to lowercase. */
  key: string;
  /** Display name, e.g. "Fillrate". */
  displayName: string;
  /** Exact contact tag -> brand key, e.g. { "fillrate-lead": "fillrate" }. */
  tagMapping?: Record<string, string>;
  /** Contact-tag prefix -> brand key, e.g. { "fillrate-": "fillrate" }. */
  tagPrefixes?: Record<string, string>;
  /** Meta page ids that belong to this brand. */
  pageIds?: string[];
  /** Inbound numbers (E.164) that belong to this brand. */
  numbers?: string[];
  /** Persona names for the soul lint, e.g. ["Samantha"]. */
  personaNames?: string[];
};

/** The parsed per-business brand config. */
export type BrandConfig = {
  brands: BrandDefinition[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    const s = asNonEmptyString(item);
    if (s) out.push(s);
  }
  return out.length > 0 ? out : undefined;
}

function asStringMap(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    const key = asNonEmptyString(k);
    const val = asNonEmptyString(v);
    if (key && val) out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeKey(key: string): string {
  return key.trim().toLowerCase();
}

/**
 * Parse a raw `businesses.brand_config` value (jsonb) into a BrandConfig,
 * or null when it is absent or malformed. Never throws: a bad config is
 * the same as no config (fail-closed, primary brand only).
 *
 * Normalization: brand keys are lowercased; tag-mapping keys are
 * lowercased (tags match case-insensitively); page ids, numbers, and
 * persona names are trimmed. A mapping entry that points at a brand key
 * with no definition in the same config is dropped.
 */
export function parseBrandConfig(value: unknown): BrandConfig | null {
  if (!isRecord(value)) return null;
  const rawBrands = value.brands;
  if (!Array.isArray(rawBrands)) return null;
  const parsed: BrandDefinition[] = [];
  for (const raw of rawBrands) {
    if (!isRecord(raw)) continue;
    const key = asNonEmptyString(raw.key);
    const displayName = asNonEmptyString(raw.displayName);
    if (!key || !displayName) continue;
    const def: BrandDefinition = { key: normalizeKey(key), displayName };
    const tagMapping = asStringMap(raw.tagMapping);
    if (tagMapping) {
      const lowered: Record<string, string> = {};
      for (const [k, v] of Object.entries(tagMapping)) lowered[normalizeKey(k)] = normalizeKey(v);
      def.tagMapping = lowered;
    }
    const tagPrefixes = asStringMap(raw.tagPrefixes);
    if (tagPrefixes) {
      const lowered: Record<string, string> = {};
      for (const [k, v] of Object.entries(tagPrefixes)) lowered[normalizeKey(k)] = normalizeKey(v);
      def.tagPrefixes = lowered;
    }
    const pageIds = asStringArray(raw.pageIds);
    if (pageIds) def.pageIds = pageIds;
    const numbers = asStringArray(raw.numbers);
    if (numbers) def.numbers = numbers;
    const personaNames = asStringArray(raw.personaNames);
    if (personaNames) def.personaNames = personaNames;
    parsed.push(def);
  }
  if (parsed.length === 0) return null;
  const knownKeys = new Set(parsed.map((b) => b.key));
  // A mapping that points at a brand key with no definition can never
  // resolve; drop it now so the resolver cannot return an unknown brand.
  for (const def of parsed) {
    if (def.tagMapping) {
      for (const k of Object.keys(def.tagMapping)) {
        if (!knownKeys.has(def.tagMapping[k])) delete def.tagMapping[k];
      }
      if (Object.keys(def.tagMapping).length === 0) delete def.tagMapping;
    }
    if (def.tagPrefixes) {
      for (const k of Object.keys(def.tagPrefixes)) {
        if (!knownKeys.has(def.tagPrefixes[k])) delete def.tagPrefixes[k];
      }
      if (Object.keys(def.tagPrefixes).length === 0) delete def.tagPrefixes;
    }
  }
  return { brands: parsed };
}

/** All persona names configured across every brand (for the soul lint). */
export function brandPersonaNames(config: BrandConfig | null): string[] {
  if (!config) return [];
  const names: string[] = [];
  for (const brand of config.brands) {
    for (const name of brand.personaNames ?? []) {
      if (!names.includes(name)) names.push(name);
    }
  }
  return names;
}
