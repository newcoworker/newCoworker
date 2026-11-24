/**
 * Public name for an internal lead source, for anything a lead hears or reads.
 *
 * Referral networks stamp an internal vendor name on the contact
 * (`contacts.lead_source`, flow vars, call briefings). The person who inquired
 * never heard that name. ReferralExchange leads arrived through
 * RealEstateAgents.com, and a follow-up that says "your inquiry through
 * ReferralExchange" names a vendor the public does not know.
 *
 * Owner summaries, the dashboard, and alerts to the owner keep the internal
 * name, unless the business sets a display-name override: then owner-facing
 * output shows the override spelling instead (applyOwnerFacingSourceNames),
 * so the internal vendor name never reaches the owner for that tenant. Call
 * this only on lead-facing speech and text.
 *
 * Matching is case-insensitive. "ReferralExchange", "Referral Exchange",
 * "referral-exchange", and "referralexchange" are one source. An unknown
 * source falls back to the trimmed raw name.
 *
 * Per-business overrides: pass a map of internal name to public name. There
 * is no lead-source settings table, so the built-in map is the default and a
 * caller that learns a tenant override passes it here. An override on the
 * same source replaces the built-in public name.
 *
 * Lockstep copy: this file and vps/voice-bridge/src/public-lead-source.ts are
 * the same bytes. The voice bridge cannot import the Deno module.
 * tests/public-lead-source.test.ts pins that.
 */

export type PublicLeadSourceOverrides = Readonly<Record<string, string>>;

export type LeadSourceMention = {
  /** Canonical internal vendor label, the one the model must not say. */
  internalName: string;
  /** Name the lead already knows. */
  publicName: string;
};

/** Built-in internal label to the name a lead would recognize. */
export const DEFAULT_PUBLIC_LEAD_SOURCES: readonly {
  internalName: string;
  publicName: string;
}[] = [{ internalName: "ReferralExchange", publicName: "RealEstateAgents.com" }];

type SourceRule = {
  key: string;
  internalName: string;
  publicName: string;
  /** The built-in public spelling, before any per-business override. */
  builtInPublicName: string;
  parts: number;
};

/** CamelCase and separators both split, then the pieces are matched loosely. */
function sourceNameParts(label: string): string[] {
  const splitCamel = label.trim().replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  return splitCamel
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part.length > 0)
    .map((part) => part.toLowerCase());
}

function matchKey(label: string): string {
  return sourceNameParts(label).join("");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * "Referral Exchange", "referral-exchange", and "ReferralExchange" are one
 * match. Parts stay in order so a shorter name cannot eat the front of a
 * longer one before the longer rule runs.
 */
function sourceNameRegExp(label: string): RegExp {
  const body = sourceNameParts(label).map(escapeRegExp).join("[\\s_\\-./]*");
  return new RegExp(`\\b${body}\\b`, "gi");
}

function rulesFor(overrides?: PublicLeadSourceOverrides | null): SourceRule[] {
  const byKey = new Map<string, SourceRule>();
  for (const row of DEFAULT_PUBLIC_LEAD_SOURCES) {
    const key = matchKey(row.internalName);
    byKey.set(key, {
      key,
      internalName: row.internalName,
      publicName: row.publicName,
      builtInPublicName: row.publicName,
      parts: sourceNameParts(row.internalName).length
    });
  }
  if (overrides) {
    for (const [rawKey, rawValue] of Object.entries(overrides)) {
      const internalName = rawKey.trim();
      const publicName = typeof rawValue === "string" ? rawValue.trim() : "";
      const key = matchKey(internalName);
      if (!key || !publicName) continue;
      const existing = byKey.get(key);
      byKey.set(key, {
        key,
        internalName,
        publicName,
        builtInPublicName: existing ? existing.builtInPublicName : publicName,
        parts: sourceNameParts(internalName).length
      });
    }
  }
  return [...byKey.values()].sort(
    (a, b) => b.parts - a.parts || b.internalName.length - a.internalName.length
  );
}

/**
 * The per-business display name for one source, or null when the business
 * sets none. A business with no setting keeps the built-in spelling.
 */
export function overrideDisplayName(
  internalName: string,
  overrides?: PublicLeadSourceOverrides | null
): string | null {
  if (!overrides) return null;
  const wanted = matchKey(internalName);
  if (!wanted) return null;
  for (const [rawKey, rawValue] of Object.entries(overrides)) {
    if (matchKey(rawKey) !== wanted) continue;
    const display = typeof rawValue === "string" ? rawValue.trim() : "";
    if (display) return display;
  }
  return null;
}

/**
 * The name to say or write for one source label. Unknown labels come back
 * trimmed, so a tenant with no mapping is unchanged.
 *
 * A per-business override also rewrites the built-in public spelling: a
 * script that already says "RealEstateAgents.com" must say the tenant's
 * "Realestateagents.com" instead, not keep the built-in case.
 */
export function publicLeadSourceName(
  raw: string,
  overrides?: PublicLeadSourceOverrides | null
): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const rules = rulesFor(overrides);
  const rule = rules.find((candidate) => candidate.key === matchKey(trimmed));
  if (rule) return rule.publicName;
  const byPublic = rules.find(
    (candidate) =>
      matchKey(candidate.builtInPublicName) === matchKey(trimmed) ||
      matchKey(candidate.publicName) === matchKey(trimmed)
  );
  return byPublic ? byPublic.publicName : trimmed;
}

/**
 * Canonicalize one extracted field value at filing time. Only web_source
 * is repaired: the browse extractor reads the referral portal's "Web
 * Source" row, which is often a site logo, and files a garble like
 * "RealRealEstateAgents.com". Filed raw, that garble reaches every surface
 * that reads vars.web_source directly (emails, summaries, speech), because
 * only the owner-summary header repairs it at render time. Other fields
 * pass through untouched.
 */
export function canonicalizeExtractedSourceField(
  name: string,
  value: string,
  overrides?: PublicLeadSourceOverrides | null
): string {
  if (name !== "web_source") return value;
  return canonicalLeadSourceName(value, overrides);
}

/**
 * Parse a stored business_configs.lead_source_display_names value into the
 * overrides map a caller passes to the name functions. Null when the value
 * is missing, not an object, or holds no usable entry. Blank keys, blank
 * values, and non-string values are skipped, never stored.
 */
export function parseLeadSourceDisplayNames(value: unknown): PublicLeadSourceOverrides | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const out: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(value as Record<string, unknown>)) {
    const key = rawKey.trim();
    const display = typeof rawValue === "string" ? rawValue.trim() : "";
    if (!key || !display) continue;
    out[key] = display;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Run var carrying a business's lead-source display names, seeded by the
 * worker at run start from business_configs.lead_source_display_names so
 * sync render paths and the voice bridge read the same map without their
 * own database read. JSON string of the overrides map.
 */
export const LEAD_SOURCE_DISPLAY_NAMES_VAR = "__lead_source_display_names";

/** The overrides map a run var carries, or null when none is seeded. */
export function overridesFromVars(
  vars: Record<string, unknown> | null | undefined
): PublicLeadSourceOverrides | null {
  if (!vars) return null;
  const raw = vars[LEAD_SOURCE_DISPLAY_NAMES_VAR];
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    return parseLeadSourceDisplayNames(JSON.parse(raw));
  } catch {
    return null;
  }
}

// deno-lint-ignore no-explicit-any
type AnyClient = any;

/**
 * Read one business's lead-source display names from
 * business_configs.lead_source_display_names. Null when the business sets
 * none. Fails open to null on a read error: a tenant with no setting keeps
 * the built-in spelling, and a failed lookup must never fail a run.
 */
export async function readLeadSourceDisplayNames(
  supabase: AnyClient,
  businessId: string
): Promise<PublicLeadSourceOverrides | null> {
  try {
    const { data, error } = await supabase
      .from("business_configs")
      .select("lead_source_display_names")
      .eq("business_id", businessId)
      .maybeSingle();
    if (error) return null;
    const row = data as { lead_source_display_names?: unknown } | null;
    return parseLeadSourceDisplayNames(row?.lead_source_display_names ?? null);
  } catch {
    return null;
  }
}

/**
 * Known lead sources and the name the owner summary shows for each.
 *
 * The browse extractor reads the referral portal's "Web Source" row, which
 * is often a site logo, and files a garble: "RealRealEstateAgents com" for
 * RealEstateAgents.com (Kyla Bancroft, Rushab Shah, Omar Milflores). The
 * summary normalizes the value against this list instead of printing the
 * garble. An unknown source passes through trimmed, never remapped to a
 * guess. The internal vendor name stays as-is on owner text unless the
 * business sets a display-name override, in which case the override
 * spelling shows instead: only the garbled spellings of the public site
 * collapse to the site name.
 *
 * `internal` is the vendor label a per-business display-name override is
 * keyed by. The public site row carries the vendor name because the site
 * name and the vendor name are different strings for that source.
 */
export const KNOWN_LEAD_SOURCES: readonly {
  /** Name the owner summary shows. */
  display: string;
  /** Internal vendor label the display-name override is keyed by. */
  internal: string;
  /** Normalized spellings that mean this source (see canonicalSourceKey). */
  keys: readonly string[];
}[] = [
  {
    display: "RealEstateAgents.com",
    internal: "ReferralExchange",
    keys: ["realestateagentscom", "realestateagents"]
  },
  { display: "ReferralExchange", internal: "ReferralExchange", keys: ["referralexchange"] },
  { display: "Realtor.com", internal: "Realtor.com", keys: ["realtorcom"] },
  { display: "Clever", internal: "Clever", keys: ["clever"] },
  { display: "HomeLight", internal: "HomeLight", keys: ["homelight"] },
  { display: "Zillow", internal: "Zillow", keys: ["zillow"] }
];

/**
 * The match key for one source label: camelCase and separators split, then
 * consecutive duplicate parts collapse, so "RealRealEstateAgents com"
 * ("real", "real", "estate", "agents", "com") keys the same as
 * "RealEstateAgents.com". Compare with matchKey, which keeps the doubling.
 */
function canonicalSourceKey(label: string): string {
  const parts = sourceNameParts(label);
  const deduped: string[] = [];
  for (const part of parts) {
    if (deduped[deduped.length - 1] !== part) deduped.push(part);
  }
  return deduped.join("");
}

/**
 * The owner-summary name for one source label. A garbled spelling of a
 * known source returns that source's display name; anything else comes back
 * trimmed, so a tenant with no mapping is unchanged.
 *
 * With a per-business override, the display is the tenant's name: the
 * internal vendor name and the garbled public spelling both resolve to it,
 * so the owner summary shows "Realestateagents.com" for tenant A. Without
 * an override the internal vendor name stays as-is on owner text.
 */
export function canonicalLeadSourceName(
  raw: string,
  overrides?: PublicLeadSourceOverrides | null
): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const key = canonicalSourceKey(trimmed);
  const found = KNOWN_LEAD_SOURCES.find((source) => source.keys.includes(key));
  if (!found) return trimmed;
  const display =
    overrideDisplayName(found.internal, overrides) ??
    overrideDisplayName(found.display, overrides) ??
    found.display;
  return display;
}

/**
 * Repair garbled source mentions inside owner-facing prose (a call
 * briefing, a captured note). Only the ".com" sources rewrite, and only
 * when the trailing "com" is present, so a bare generic phrase ("we are
 * real estate agents") and a bare vendor word ("a Realtor called") are
 * untouched. The first part may repeat, which is the extractor's doubling
 * ("RealRealEstateAgents com"). A second pass is a no-op: the display name
 * matches its own pattern and rewrites to itself.
 */
function canonicalMentionRegExp(display: string): RegExp {
  const parts = sourceNameParts(display);
  const first = escapeRegExp(parts[0]);
  const rest = parts.slice(1).map(escapeRegExp).join("[\\s._\\-]*");
  return new RegExp(`\\b(?:${first}[\\s._\\-]*){1,2}${rest}\\b`, "gi");
}

export function canonicalizeLeadSourceMentions(
  text: string,
  overrides?: PublicLeadSourceOverrides | null
): string {
  if (!text) return "";
  let next = text;
  for (const source of KNOWN_LEAD_SOURCES) {
    if (!source.display.endsWith(".com")) continue;
    const display =
      overrideDisplayName(source.internal, overrides) ??
      overrideDisplayName(source.display, overrides) ??
      source.display;
    next = next.replace(canonicalMentionRegExp(source.display), display);
  }
  return next;
}

/**
 * Replace every known internal source inside lead-facing prose. The public
 * name keeps its own spelling. A second pass is a no-op, which is what lets
 * the planner and the send path both apply this.
 */

/**
 * Owner-facing source names: when a business sets display names, the
 * internal vendor name must never reach the owner in any spelling, on any
 * owner-facing surface. Returns the text unchanged when no override is set,
 * so a tenant without one is byte-identical. Only sources the tenant
 * actually overrode are rewritten; a built-in source with no override
 * keeps its built-in spelling.
 *
 * This is the owner-facing counterpart of applyLeadFacingSourceNames: the
 * lead-facing rewrite runs on speech and text to the lead, this one runs
 * on the owner summary and briefing. The owner SMS composer calls this,
 * never applyLeadFacingSourceNames.
 */
export function applyOwnerFacingSourceNames(
  text: string,
  overrides?: PublicLeadSourceOverrides | null
): string {
  if (!text || !overrides) return text;
  const overridden = new Set(
    Object.keys(overrides)
      .map((key) => matchKey(key.trim()))
      .filter((key) => key.length > 0)
  );
  let next = text;
  for (const rule of rulesFor(overrides)) {
    if (!overridden.has(rule.key)) continue;
    next = next.replace(sourceNameRegExp(rule.internalName), rule.publicName);
    // A script that already says the built-in public spelling must say the
    // tenant's spelling instead; replacing it with the same string is a
    // no-op, which keeps a second pass a no-op.
    if (rule.builtInPublicName !== rule.publicName) {
      next = next.replace(sourceNameRegExp(rule.builtInPublicName), rule.publicName);
    }
  }
  return next;
}
/**
 * Prose for one send. A lead gets the public site name. A teammate or the
 * owner keeps the internal vendor name. SMS and WhatsApp call this only
 * after the worker knows which of those the recipient is: the planner
 * cannot tell a templated roster number from a lead number.
 */
export function textForLead(
  text: string,
  toLead: boolean,
  overrides?: PublicLeadSourceOverrides | null
): string {
  if (!toLead) return text;
  return applyLeadFacingSourceNames(text, overrides).text;
}

export function applyLeadFacingSourceNames(
  text: string,
  overrides?: PublicLeadSourceOverrides | null
): { text: string; mentions: LeadSourceMention[] } {
  if (!text) return { text: "", mentions: [] };
  const mentions: LeadSourceMention[] = [];
  let next = text;
  for (const rule of rulesFor(overrides)) {
    const replaced = next.replace(sourceNameRegExp(rule.internalName), rule.publicName);
    // A script that already says the built-in public spelling must say the
    // tenant's spelling instead. The built-in pattern is case-insensitive,
    // so it also matches the override spelling itself; replacing it with
    // the same string is a no-op, which keeps a second pass a no-op.
    const rewritten =
      rule.builtInPublicName !== rule.publicName
        ? replaced.replace(sourceNameRegExp(rule.builtInPublicName), rule.publicName)
        : replaced;
    if (rewritten === next) continue;
    next = rewritten;
    mentions.push({ internalName: rule.internalName, publicName: rule.publicName });
  }
  return { text: next, mentions };
}

/**
 * The sentence the call briefing gives the model: say the public name, and
 * never the internal vendor name. Empty when the text named no mapped source.
 * Duplicate mentions (the opener and the briefing both named it) collapse.
 */
export function leadSourceSpeechInstruction(mentions: readonly LeadSourceMention[]): string {
  const seen = new Map<string, LeadSourceMention>();
  for (const mention of mentions) {
    if (!seen.has(mention.internalName)) seen.set(mention.internalName, mention);
  }
  const list = [...seen.values()];
  if (list.length === 0) return "";
  if (list.length === 1) {
    const mention = list[0];
    return (
      `When you tell them where they inquired, say "${mention.publicName}". ` +
      `Never say "${mention.internalName}". That name is internal, and the person ` +
      "you are speaking with has not heard of it."
    );
  }
  const say = list.map((mention) => `"${mention.publicName}"`).join(" and ");
  const never = list.map((mention) => `"${mention.internalName}"`).join(" or ");
  return (
    `When you tell them where they inquired, say ${say}. Never say ${never}. ` +
    "Those names are internal, and the person you are speaking with has not heard of them."
  );
}

/**
 * Mid-call briefing cue. The coordinator line is not read aloud. The facts
 * use the public name, and the never-say line rides along when a mapping hit.
 * With no mapped source the sentence is the historical cue unchanged.
 */
export function midCallLeadBrief(
  delta: string,
  overrides?: PublicLeadSourceOverrides | null
): string {
  const applied = applyLeadFacingSourceNames(delta, overrides);
  const instruction = leadSourceSpeechInstruction(applied.mentions);
  const facts = instruction ? `${applied.text} ${instruction}` : applied.text;
  return (
    `[Coordinator, do NOT read this aloud] The office just received the client's details: ${facts} ` +
    "Use them from now on and never ask for anything they cover. If the customer already gave you one of these, or you had to ask because we did not have them, briefly acknowledge that their information has now come through so they never repeat themselves. Then carry on naturally from wherever the conversation is."
  );
}
