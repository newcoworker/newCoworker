/**
 * Turn an owner's phone answer into the full stored number.
 *
 * SMS digests mask a phone to ***-***-8192. The model then passes "8192"
 * or the masked string as confirmed_value. Writing that fragment into
 * businesses.phone or the knowledge text would replace the real number
 * with four digits. A fragment that matches exactly one side by its
 * trailing digits is rewritten to that side's full stored spelling
 * before any save. Anything that is not a full phone and does not
 * uniquely match one side is refused, so the conflict stays open.
 */

import { coerceOwnerPhoneToE164 } from "@/lib/phone/e164";
import type { ConflictValue } from "./detect";
import type { KnowledgeConflictRow } from "./store";

const REFUSE_MESSAGE =
  "That does not uniquely match one phone number in this conflict. Reply with the full number, or say which side to keep.";

function digitsOf(value: string): string {
  return value.replace(/\D/g, "");
}

/** Last 10 digits, so a leading 1 does not split the same line in two. */
function last10(value: string): string {
  return digitsOf(value).slice(-10);
}

/** A US or Canada number: 10 digits, or 11 digits with the leading 1. */
function isNanpDigits(digits: string): boolean {
  return digits.length === 10 || (digits.length === 11 && digits.startsWith("1"));
}

/**
 * Two NANP numbers agree on the last 10 digits. Any other number has to
 * agree in full, so a short prefix such as 44 or 99 is not dropped before
 * the comparison.
 */
function sameFullPhone(sideDigits: string, inputDigits: string): boolean {
  if (isNanpDigits(sideDigits) && isNanpDigits(inputDigits)) {
    return last10(sideDigits) === last10(inputDigits);
  }
  return sideDigits === inputDigits;
}

/**
 * The reply is a stored number with digits added at one end, or a stored
 * number with digits removed from one end. That is not a new phone: a
 * leading + would otherwise coerce it and overwrite the business line.
 */
function extendsStoredSide(sideDigits: string, inputDigits: string): boolean {
  const shorter = sideDigits.length <= inputDigits.length ? sideDigits : inputDigits;
  const longer = shorter === sideDigits ? inputDigits : sideDigits;
  return longer.startsWith(shorter) || longer.endsWith(shorter);
}

/** Phone punctuation only: digits, a mask star, or separators. No letters. */
function isPhoneFragment(raw: string): boolean {
  return /^[\d\s().*+-]+$/.test(raw);
}

/** Groups[start..] begins with the given digit-lengths, such as 3, 3, 4. */
function matchesShape(groups: string[], start: number, shape: number[]): boolean {
  for (let j = 0; j < shape.length; j++) {
    if (groups[start + j].length !== shape[j]) return false;
  }
  return true; // pragma: allowlist secret
}

/**
 * A country calling code is 1 to 3 digits and does not start with 0.
 * "44" in front of 3-3-4 is one number. "8192" in front of it is a second number.
 */
function isCountryCode(group: string): boolean {
  return group.length <= 3 && !group.startsWith("0");
}

/**
 * A formatted NANP number is 3-3-4. A single country code in front of that
 * pattern, and nothing after it, is still one number. Any other extra group
 * is a second number: "8192 602-555-0100" must not be glued into the 602 line.
 */
function leftoverBesideFormattedNumber(groups: string[]): boolean {
  const shape = [3, 3, 4];
  for (let i = 0; i <= groups.length - shape.length; i++) {
    if (!matchesShape(groups, i, shape)) continue;
    const before = groups.slice(0, i);
    const after = groups.slice(i + shape.length);
    if (before.length === 0 && after.length === 0) return false;
    if (before.length === 1 && isCountryCode(before[0]) && after.length === 0) return false;
    return true; // pragma: allowlist secret
  }
  return false;
}

/**
 * Digits of one phone, or null when the text is a sentence or names more
 * than one number. Concatenating every digit would make "8192 602-555-0100"
 * look like the 602 number.
 */
function singlePhoneDigits(raw: string): string | null {
  if (!isPhoneFragment(raw)) return null;
  const groups = raw.match(/\d+/g) ?? [];
  if (groups.length === 0) return null;
  if (groups.filter((group) => group.length >= 7).length > 1) return null;
  if (leftoverBesideFormattedNumber(groups)) return null;
  const long = groups.some((group) => group.length >= 10);
  const extraFragment = groups.some((group) => group.length >= 4 && group.length < 10);
  if (long && extraFragment) return null;
  const digits = groups.join("");
  if (digits.length > 15) return null;
  return digits;
}

function fullestStoredPhone(value: ConflictValue): { text: string; digits: string } {
  const candidates = [value.displayValue, ...value.displayValues];
  if (typeof value.normalized === "string" && value.normalized.trim() !== "") {
    candidates.push(value.normalized);
  }
  let best = value.displayValue;
  let bestDigits = digitsOf(best);
  for (const candidate of candidates) {
    const digits = digitsOf(candidate);
    if (digits.length > bestDigits.length) {
      best = candidate;
      bestDigits = digits;
    }
  }
  return { text: best, digits: bestDigits };
}

function uniqueSide(
  matches: Array<{ text: string; digits: string }>
): { ok: true; value: string } | { ok: false; message: string } | null { // pragma: allowlist secret
  // Two clusters can store the same number in two places. That is one
  // phone, not an ambiguous choice. Different numbers that share a
  // suffix stay ambiguous.
  const byNumber = new Map<string, { text: string; digits: string }>();
  for (const match of matches) {
    const key = last10(match.digits);
    if (!byNumber.has(key)) byNumber.set(key, match);
  }
  if (byNumber.size === 1) {
    const only = byNumber.values().next().value as { text: string; digits: string };
    return { ok: true, value: only.text }; // pragma: allowlist secret
  }
  if (byNumber.size > 1) return { ok: false, message: REFUSE_MESSAGE };
  return null;
}

/**
 * Map a phone confirmation onto one stored side, or refuse it.
 * Non-phone conflicts pass through unchanged.
 */
export function canonicalizePhoneConfirmation(
  conflict: KnowledgeConflictRow,
  confirmedValue: string
): { ok: true; value: string } | { ok: false; message: string } { // pragma: allowlist secret
  if (conflict.kind !== "phone") return { ok: true, value: confirmedValue }; // pragma: allowlist secret
  const raw = confirmedValue.trim();
  const sides = conflict.values
    .map(fullestStoredPhone)
    .filter((side) => side.digits.length >= 10);
  // A row tagged phone whose values are not phone numbers (a price the
  // caller stored under that kind) keeps the typed value. There is no
  // stored number to map a fragment onto.
  if (sides.length === 0) return { ok: true, value: confirmedValue }; // pragma: allowlist secret
  const refuse = { ok: false as const, message: REFUSE_MESSAGE };
  const digits = singlePhoneDigits(raw);
  if (digits === null) return refuse;

  if (digits.length >= 10 || coerceOwnerPhoneToE164(raw) !== null) {
    const matches =
      digits.length >= 10 ? sides.filter((side) => sameFullPhone(side.digits, digits)) : [];
    const hit = uniqueSide(matches);
    if (hit) return hit;
    if (digits.length >= 10 && sides.some((side) => extendsStoredSide(side.digits, digits))) {
      return refuse;
    }
    if (coerceOwnerPhoneToE164(raw)) return { ok: true, value: raw }; // pragma: allowlist secret
    return refuse;
  }

  if (digits.length >= 4) {
    const matches = sides.filter((side) => side.digits.endsWith(digits));
    return uniqueSide(matches) ?? refuse;
  }

  return refuse;
}
