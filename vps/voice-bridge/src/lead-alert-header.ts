/**
 * Lockstep copy of applyStandardLeadHeader in
 * supabase/functions/_shared/ai_flows/lead_alert_header.ts.
 *
 * The bridge image only contains this package, so it cannot import the
 * shared module. tests/lead-alert-header-lockstep.test.ts compares outputs.
 */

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
  "unknown"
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

function isEmptyExtracted(value: string): boolean {
  const t = value.trim().toLowerCase();
  return t === "" || t === "none" || t === "n/a" || t === "na" || t === "null" || t === "unknown";
}

/**
 * Lockstep with isCoarsePostalAddress in referral_identity.ts. A trailing
 * ZIP is coarse with or without a state, in either order, including a full
 * state name and a trailing USA. A street number stays.
 */
const ZIP_GROUP = String.raw`\d{5}(?:-\d{4})?`;
const ZIP_ONLY = new RegExp(`^${ZIP_GROUP}$`);
const TRAILING_COUNTRY = /\s*,?\s*(?:USA|U\.S\.A\.|United States)\s*$/i;
const ZIP_THEN_STATE = new RegExp(`(?:^|[\\s,])${ZIP_GROUP}\\s+[A-Za-z]{2}\\s*$`);
const WORDS_THEN_ZIP = new RegExp(
  `(?:^|[\\s,])(?:[A-Za-z]{2}|[A-Za-z][A-Za-z .'-]{2,})\\s*,?\\s*${ZIP_GROUP}\\s*$`
);
const TRAILING_ZIP = new RegExp(`(?:^|[\\s,])${ZIP_GROUP}\\s*$`);

function isCoarsePostalAddress(value: string): boolean {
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

function readLeadAddress(vars: Record<string, unknown>): string {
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

const LEAD_TYPE_LINE = /^lead type\s*:/i;
const ADDRESS_LINE = /^address\s*:/i;
const STAR_LINE = /^\*{8,}\s*$/;

export function applyStandardLeadHeader(
  body: string,
  vars: Record<string, unknown>,
  opts?: { extraFields?: readonly string[] }
): string {
  const lines = body === "" ? [] : body.split("\n");
  const desiredType = readCanonicalLeadType(vars);
  const desiredAddress = readLeadAddress(vars);
  const desiredStreet = desiredAddress !== "" && !isCoarsePostalAddress(desiredAddress);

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
  if (!seenType) missing.push(`Lead type: ${desiredType}`);
  if (!seenAddress && desiredAddress) missing.push(`Address: ${desiredAddress}`);

  const requested = new Set(opts?.extraFields ?? []);
  for (const field of EXTRA_ORDER) {
    if (!requested.has(field)) continue;
    const spec = EXTRA_FIELDS[field];
    if (kept.some((line) => spec.already.test(line.trim()))) continue;
    const value = readString(vars, spec.keys);
    if (!value) continue;
    missing.push(`${spec.label}: ${value}`);
  }

  const insertAt = kept.length > 0 && STAR_LINE.test(kept[0].trim()) ? 1 : 0;
  kept.splice(insertAt, 0, ...missing);
  return kept.join("\n");
}
