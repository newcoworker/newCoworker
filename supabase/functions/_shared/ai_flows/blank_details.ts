/**
 * Blank-parse guard for browse_extract / browse_action (`failWhenBlank`).
 *
 * Clever moved its referral pages to a new portal in Dec 2026. After the claim
 * the invitation page no longer carries the contact card, the extraction came
 * back with an empty name, phone, email and address, and the flow went on to
 * text "NOBODY claimed the unreachable Clever lead" with every field empty:
 * an alert that looked like a real lead. This is the check that turns an
 * all-blank read into a loud failure instead.
 */

/** A value that says "nothing here", however the extraction spelled it. */
const BLANK_WORDS = new Set(["", "none", "n/a", "na", "unknown", "null", "undefined", "-", "--"]);

export function isBlankDetail(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  const text = typeof value === "string" ? value : String(value);
  return BLANK_WORDS.has(text.trim().toLowerCase());
}

/**
 * Owner-facing reason when EVERY named var is blank, else null. Written for
 * ownerFacingFailureDetail (<= 120 chars after the step prefix, no selectors,
 * no em dash) because it is quoted in the text the owner and team receive.
 */
export const BLANK_DETAILS_REASON =
  "the page showed no name, phone, email or address, so nothing was sent. Get their contact from the portal.";

export function blankDetailsFailure(
  names: readonly string[] | undefined,
  vars: Record<string, unknown> | null | undefined,
  stepType: "browse_extract" | "browse_action",
): string | null {
  if (!names || names.length === 0) return null;
  for (const name of names) {
    if (!isBlankDetail(vars?.[name])) return null;
  }
  return `${stepType}: ${BLANK_DETAILS_REASON}`;
}

/** True for a failure raised by blankDetailsFailure. */
export function isBlankDetailsFailure(error: string | null | undefined): boolean {
  return typeof error === "string" && error.includes(BLANK_DETAILS_REASON);
}
