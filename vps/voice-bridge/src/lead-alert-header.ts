/**
 * Lockstep copy of applyStandardLeadHeader in
 * supabase/functions/_shared/ai_flows/lead_alert_header.ts.
 *
 * The bridge image only contains this package, so it cannot import the
 * shared module. tests/lead-alert-header-lockstep.test.ts compares outputs.
 */

import { canonicalLeadSourceName, overridesFromVars } from "./public-lead-source.js";

const SENTINELS = new Set([
  "",
  "-",
  "empty",
  "n/a",
  "na",
  "none",
  "not given",
  "not_given",
  "null",
  "unknown",
  // The model's filler when it has no street: "the area" is never an
  // address, a city, a type, or a source, so it counts as missing
  // everywhere a sentinel does.
  "the area",
  "in the area"
]);

const LEAD_TYPE_KEYS = [
  "lead_type",
  "route_lead_type",
  "sms_lead_type",
  "buyer_seller",
  "buyer_or_seller"
];

const ADDRESS_KEYS = ["lead_address", "property_address", "full_address", "address"];
const CITY_KEYS = ["city", "lead_city", "location"];
const STATE_KEYS = ["state", "lead_state"];
const ZIP_KEYS = ["zip", "lead_zip", "zip_code", "postal_code"];

/**
 * Lead contact vars the header's own type/address/extra key lists do not
 * already cover: a name, or the buyer/seller phone a lead run files.
 * SIGHT_PHONE_KEYS in lead_contact_sight.ts is the wider sibling list;
 * only these three change whether an owner alert is about a lead at all.
 */
const LEAD_CONTACT_KEYS = ["lead_name", "seller_phone", "buyer_phone"];

type LeadTypeLabel = "Buyer" | "Seller" | "Both" | "Unknown";
type ExtraAlertField = "price" | "phone" | "email" | "source";

const EXTRA_FIELDS: Record<
  ExtraAlertField,
  { label: string; keys: string[]; already: RegExp }
> = {
  price: { label: "Price", keys: ["price", "lead_price"], already: /^price\s*:/i },
  phone: {
    label: "Phone",
    keys: ["lead_phone", "phone"],
    already: /^(phone|callback)\s*:/i
  },
  email: { label: "Email", keys: ["lead_email", "email"], already: /^email\s*:/i },
  source: {
    label: "Source",
    keys: ["lead_source", "web_source", "source"],
    already: /^(source|lead source)\s*:/i
  }
};

const EXTRA_ORDER: ExtraAlertField[] = ["price", "phone", "email", "source"];

function isSentinel(value: string): boolean {
  return SENTINELS.has(value.trim().toLowerCase());
}

/**
 * A captured or extracted address that means "unknown": the model's filler
 * when it has no street ("the area"), alongside the existing sentinels.
 * The call summary composer uses this so the Address line is left out
 * instead of printing the placeholder.
 */
export function isPlaceholderAddress(value: string): boolean {
  return isSentinel(value);
}

function isEmptyExtracted(value: string): boolean {
  const t = value.trim().toLowerCase();
  return t === "" || t === "none" || t === "n/a" || t === "na" || t === "null" || t === "unknown";
}

/**
 * Lockstep with isCoarsePostalAddress in referral_identity.ts. A trailing
 * ZIP is coarse with or without a state, in either order, including a full
 * state name and a trailing USA. A street number stays.
 *
 * Exported for the call summary composer: a full briefing street replaces
 * an Address line only when this says the line is coarse.
 */
const ZIP_GROUP = String.raw`\d{5}(?:-\d{4})?`;
const ZIP_ONLY = new RegExp(`^${ZIP_GROUP}$`);
const TRAILING_COUNTRY = /\s*,?\s*(?:USA|U\.S\.A\.|United States)\s*$/i;
const ZIP_THEN_STATE = new RegExp(`(?:^|[\\s,])${ZIP_GROUP}\\s+[A-Za-z]{2}\\s*$`);
const WORDS_THEN_ZIP = new RegExp(
  `(?:^|[\\s,])(?:[A-Za-z]{2}|[A-Za-z][A-Za-z .'-]{2,})\\s*,?\\s*${ZIP_GROUP}\\s*$`
);
const TRAILING_ZIP = new RegExp(`(?:^|[\\s,])${ZIP_GROUP}\\s*$`);

export function isCoarsePostalAddress(value: string): boolean {
  if (isEmptyExtracted(value)) return true;
  let text = value.trim().replace(TRAILING_COUNTRY, "");
  if (ZIP_ONLY.test(text)) return true;
  text = text.replace(ZIP_THEN_STATE, "");
  text = text.replace(WORDS_THEN_ZIP, "");
  text = text.replace(TRAILING_ZIP, "");
  return !/\d/.test(text);
}

function readString(vars: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = vars[key];
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed || isSentinel(trimmed)) continue;
    return trimmed;
  }
  return "";
}

function canonicalLeadType(raw: string | null | undefined): LeadTypeLabel {
  const text = (raw ?? "").trim().toLowerCase();
  if (!text || isSentinel(text)) return "Unknown";
  if (text === "both") return "Both";
  const buyer = /\bbuy/.test(text);
  const seller = /\bsell/.test(text);
  if (buyer && seller) return "Both";
  if (seller) return "Seller";
  if (buyer) return "Buyer";
  return "Unknown";
}

function readCanonicalLeadType(vars: Record<string, unknown>): LeadTypeLabel {
  return canonicalLeadType(readString(vars, LEAD_TYPE_KEYS));
}

export function readLeadAddress(vars: Record<string, unknown>): string {
  const candidates: string[] = [];
  for (const key of ADDRESS_KEYS) {
    const value = vars[key];
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed || isSentinel(trimmed)) continue;
    candidates.push(trimmed);
  }
  const street = candidates.find((value) => !isCoarsePostalAddress(value));
  if (street) return street;
  if (candidates.length > 0) return candidates[0];
  const city = readString(vars, CITY_KEYS);
  const state = readString(vars, STATE_KEYS);
  const zip = readString(vars, ZIP_KEYS);
  const stateZip = [state, zip].filter(Boolean).join(" ");
  return [city, stateZip].filter(Boolean).join(", ");
}

function labelValue(line: string, label: RegExp): string {
  return line.trim().replace(label, "").trim();
}

/**
 * Whether the run knows ANYTHING about a lead: a real type, an address, a
 * contact (name, phone, email), a price, or a source. A weekly portal batch
 * sweep (Clever Update Leads) has none of these, so its owner alert must not
 * gain a "Lead type: Unknown" line it never asked for. A real lead run with
 * an unknown buyer/seller still has a phone, a name, or a source, so it
 * keeps the line.
 */
function hasLeadContext(vars: Record<string, unknown>): boolean {
  if (readCanonicalLeadType(vars) !== "Unknown") return true;
  if (readLeadAddress(vars) !== "") return true;
  const keys = [
    ...LEAD_CONTACT_KEYS,
    ...EXTRA_ORDER.flatMap((field) => EXTRA_FIELDS[field].keys)
  ];
  return readString(vars, keys) !== "";
}

const LEAD_TYPE_LINE = /^lead type\s*:/i;
// An Address line, plain or labeled as heard on the call. The labeled
// form is a street the call captured when nothing was on file, and the
// header must still see it as the Address line (so a coarse run address
// is not added as a second line next to it). Lockstep with the shared
// header in supabase/functions/_shared/ai_flows/lead_alert_header.ts.
const ADDRESS_LINE = /^address(?:\s*\(heard on the call\))?\s*:/i;
const SOURCE_LINE = /^(source|lead source)\s*:/i;
const STAR_LINE = /^\*{8,}\s*$/;

/**
 * Insert or rewrite the standard header. Existing real values stay. A coarse
 * or sentinel address is replaced when the run now has a street.
 *
 * `omitUnknownLeadType` is for owner alerts from runs with no lead context
 * at all (weekly portal batch sweeps): when the run knows nothing about a
 * lead and the template never asked for a "Lead type:" line, no
 * "Lead type: Unknown" line is prepended. A template that already prints
 * one keeps its line (rewritten as before), and a run with any lead context
 * keeps the old behavior. The default is unchanged, so direct callers that
 * never pass the flag see exactly what they saw before.
 */
export function applyStandardLeadHeader(
  body: string,
  vars: Record<string, unknown>,
  opts?: { extraFields?: readonly string[]; omitUnknownLeadType?: boolean }
): string {
  const lines = body === "" ? [] : body.split("\n");
  const desiredType = readCanonicalLeadType(vars);
  const desiredAddress = readLeadAddress(vars);
  const desiredStreet = desiredAddress !== "" && !isCoarsePostalAddress(desiredAddress);
  // A business's lead-source display names, seeded into the run vars at run
  // start: the owner summary shows the tenant's spelling (tenant A:
  // "Realestateagents.com"), a tenant with no setting keeps the built-in one.
  const overrides = overridesFromVars(vars);

  const typeIdx = lines.findIndex((line) => LEAD_TYPE_LINE.test(line.trim()));
  if (typeIdx >= 0) {
    const current = labelValue(lines[typeIdx], LEAD_TYPE_LINE);
    const currentType = canonicalLeadType(current);
    const keep =
      desiredType === "Unknown" &&
      (currentType === "Buyer" || currentType === "Seller" || currentType === "Both");
    if (!keep) lines[typeIdx] = `Lead type: ${desiredType}`;
  }

  const addressIdx = lines.findIndex((line) => ADDRESS_LINE.test(line.trim()));
  let dropAddressIdx = -1;
  if (addressIdx >= 0) {
    const current = labelValue(lines[addressIdx], ADDRESS_LINE);
    const sentinel = isSentinel(current);
    const coarse = isCoarsePostalAddress(current);
    if (sentinel) {
      if (desiredAddress) lines[addressIdx] = `Address: ${desiredAddress}`;
      else dropAddressIdx = addressIdx;
    } else if (coarse && desiredStreet) {
      lines[addressIdx] = `Address: ${desiredAddress}`;
    }
  }

  // A template that already prints a Source line keeps the line, but a
  // garbled value on it is still repaired: the extractor files
  // "RealRealEstateAgents com" into web_source, and the template renders
  // it verbatim. Clean values rewrite to themselves, so this is a no-op
  // for every source that is already right.
  const sourceIdx = lines.findIndex((line) => SOURCE_LINE.test(line.trim()));
  if (sourceIdx >= 0) {
    const current = labelValue(lines[sourceIdx], SOURCE_LINE);
    const canonical = canonicalLeadSourceName(current, overrides);
    if (canonical !== current) {
      lines[sourceIdx] = lines[sourceIdx].replace(
        /^(\s*(?:source|lead source)\s*:\s*).*$/i,
        (_match, prefix: string) => `${prefix}${canonical}`
      );
    }
  }

  const kept: string[] = [];
  let seenType = false;
  let seenAddress = false;
  for (let i = 0; i < lines.length; i++) {
    if (i === dropAddressIdx) {
      seenAddress = true;
      continue;
    }
    const line = lines[i];
    if (LEAD_TYPE_LINE.test(line.trim())) {
      if (seenType) continue;
      seenType = true;
    }
    if (ADDRESS_LINE.test(line.trim())) {
      if (seenAddress) continue;
      seenAddress = true;
    }
    kept.push(line);
  }

  const missing: string[] = [];
  // No lead context and no "Lead type:" line asked for: leave the body
  // alone instead of stamping "Unknown" on a batch alert. A line already
  // present was handled above and is never removed here.
  const omitUnknownType =
    opts?.omitUnknownLeadType === true &&
    desiredType === "Unknown" &&
    !hasLeadContext(vars);
  if (!seenType && !omitUnknownType) missing.push(`Lead type: ${desiredType}`);
  if (!seenAddress && desiredAddress) missing.push(`Address: ${desiredAddress}`);

  const requested = new Set(opts?.extraFields ?? []);
  for (const field of EXTRA_ORDER) {
    if (!requested.has(field)) continue;
    const spec = EXTRA_FIELDS[field];
    if (kept.some((line) => spec.already.test(line.trim()))) continue;
    const value = readString(vars, spec.keys);
    if (!value) continue;
    // A garbled source files as "RealRealEstateAgents com"; the extra line
    // shows the canonical site instead. Other fields pass through as-is.
    const display = field === "source" ? canonicalLeadSourceName(value, overrides) : value;
    missing.push(`${spec.label}: ${display}`);
  }

  const insertAt = kept.length > 0 && STAR_LINE.test(kept[0].trim()) ? 1 : 0;
  kept.splice(insertAt, 0, ...missing);
  return kept.join("\n");
}
