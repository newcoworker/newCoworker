/**
 * Standard owner-alert header: lead type and property address.
 *
 * Every owner alert (new lead, high-dollar, claimed, unclaimed, reminders,
 * call summaries) prints these two lines when the run knows them. A template
 * that already prints a real value keeps that line, so the owner never sees
 * the same fact twice. City and ZIP are the fallback when no street exists.
 *
 * The voice bridge cannot import this module (its image only contains
 * vps/voice-bridge). vps/voice-bridge/src/lead-alert-header.ts is a lockstep
 * copy of applyStandardLeadHeader. tests/lead-alert-header-lockstep.test.ts
 * fails if the two outputs diverge.
 */

import { HOMELIGHT_CLAIM_CONFIRMED } from "./homelight_claim.ts";
import {
  canonicalLeadSourceName,
  overridesFromVars
} from "../leads/public_lead_source.ts";
import { isCoarsePostalAddress } from "./referral_identity.ts";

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
  "in the area",
  // NCPO fix brief 16 (Dec 2): more filler phrasings for the same gap,
  // all generic location words the model uses when it has no city.
  "nearby",
  "around your neighborhood",
  "your area",
  "around here",
  "your neighborhood",
  "the neighborhood",
  "this area",
  "that area"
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

export type LeadTypeLabel = "Buyer" | "Seller" | "Both" | "Unknown";

export type ExtraAlertField = "price" | "phone" | "email" | "source";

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

/**
 * A captured or extracted value that means "unknown": the model's filler
 * ("the area") alongside the existing sentinels. Shared by the template
 * renderer so a sentinel location drops its prepositional phrase instead
 * of printing the placeholder ("your move", not "your move in the area").
 */
export function isSentinel(value: string): boolean {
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

/** Buyer, Seller, Both, or Unknown. "buying" and "selling" count. */
export function canonicalLeadType(raw: string | null | undefined): LeadTypeLabel {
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

export function readCanonicalLeadType(vars: Record<string, unknown>): LeadTypeLabel {
  return canonicalLeadType(readString(vars, LEAD_TYPE_KEYS));
}

/**
 * Full street when any address field has one, else the coarse address field,
 * else "City, ST ZIP". Empty when nothing is known.
 */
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
export function hasLeadContext(vars: Record<string, unknown>): boolean {
  if (readCanonicalLeadType(vars) !== "Unknown") return true;
  if (readLeadAddress(vars) !== "") return true;
  const keys = [
    ...LEAD_CONTACT_KEYS,
    ...EXTRA_ORDER.flatMap((field) => EXTRA_FIELDS[field].keys)
  ];
  return readString(vars, keys) !== "";
}

const LEAD_TYPE_LINE = /^lead type\s*:/i;
const ADDRESS_LINE = /^address\s*:/i;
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

/** Remember that an owner alert went out, and which address it showed. */
export function stampOwnerAlert(vars: Record<string, unknown>, body: string): void {
  vars.__owner_alert_sent = "yes";
  const match = body.match(/^Address:\s*(.+)$/m);
  if (match) vars.__owner_alert_address = match[1].trim();
}

/**
 * Undo a follow-up stamp when the send did not succeed. The decorator writes
 * `__owner_alert_address` before Telnyx accepts, so a thrown send would
 * otherwise look like the owner already saw the street and the follow-up
 * would never retry.
 */
export function restoreShownOwnerAddress(vars: Record<string, unknown>, shownBefore: unknown): void {
  if (typeof shownBefore === "string") vars.__owner_alert_address = shownBefore;
  else delete vars.__owner_alert_address;
}

function claimIsConfirmed(vars: Record<string, unknown>): boolean {
  const agent = typeof vars.claimed_agent === "string" ? vars.claimed_agent.trim() : "";
  if (agent && !isSentinel(agent)) return true;
  const state = typeof vars.claim_state === "string" ? vars.claim_state.trim().toLowerCase() : "";
  return state === HOMELIGHT_CLAIM_CONFIRMED;
}

/**
 * HomeLight reads the street after the first owner alert, which often only
 * had a city. Send one follow-up once the claim is confirmed and a street
 * is on the run that the earlier alert did not already show.
 */
export function shouldSendStreetAddressFollowUp(vars: Record<string, unknown>): boolean {
  if (String(vars.__owner_alert_sent ?? "").trim().toLowerCase() !== "yes") return false;
  if (!claimIsConfirmed(vars)) return false;
  const street = readLeadAddress(vars);
  if (!street || isCoarsePostalAddress(street)) return false;
  const shown = typeof vars.__owner_alert_address === "string" ? vars.__owner_alert_address.trim() : "";
  if (shown && !isCoarsePostalAddress(shown) && shown === street) return false;
  const already =
    typeof vars.__owner_street_followup_sent === "string"
      ? vars.__owner_street_followup_sent.trim()
      : "";
  if (already === street) return false;
  return true;
}

export function streetAddressFollowUpText(vars: Record<string, unknown>): string {
  const header = applyStandardLeadHeader("", vars);
  return `The claim is confirmed and the full property address is available.\n${header}`;
}

/** Telnyx Idempotency-Key allows only [A-Za-z0-9_-]. A later street gets a new key. */
export function streetFollowUpIdempotencyKey(runId: string, street: string): string {
  let hash = 5381;
  for (let i = 0; i < street.length; i++) {
    hash = ((hash << 5) + hash + street.charCodeAt(i)) >>> 0;
  }
  const safeRun = runId.replace(/[^A-Za-z0-9_-]/g, "");
  return `aiflow-street-address-${safeRun}-${hash.toString(16)}`;
}
