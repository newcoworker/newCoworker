/**
 * Alert and digest recipient lists.
 *
 * Each of alert_email, digest_email_daily, and digest_email_weekly is a
 * list. A legacy single address (a string still handed in by an older
 * client, or a row read before the column became text[]) is the one-element
 * list. Empty means "unset", which keeps the fallback chain
 * (alert list, then owner email, then the operator address).
 *
 * Writes reject a bad address and anything past the cap. Reads drop a bad
 * entry instead of failing the send, and collapse case-duplicates so one
 * mailbox is never mailed twice.
 */

import { isPlausibleEmail } from "./email_shape.ts";

export const MAX_NOTIFICATION_EMAILS = 10;

type NotificationEmailParse =
  | { ok: true; emails: string[] | null }
  | { ok: false; code: "invalid_email" | "too_many" };

function normalizedAddress(raw: string): { key: string; address: string } | null {
  const address = raw.trim().toLowerCase();
  if (!address || !isPlausibleEmail(address)) return null;
  return { key: address, address };
}

/**
 * Lenient read of a stored value. Accepts a list, a legacy single string,
 * or null. A non-string entry, an invalid address, and a case-duplicate
 * are dropped. Never throws, so one bad entry cannot suppress the rest.
 */
export function notificationEmailsFromStored(value: unknown): string[] {
  if (typeof value !== "string" && !Array.isArray(value)) return [];
  const raw = typeof value === "string" ? [value] : value;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const parsed = normalizedAddress(item);
    if (!parsed || seen.has(parsed.key)) continue;
    seen.add(parsed.key);
    out.push(parsed.address);
  }
  return out;
}

/**
 * Strict write. Blank entries are ignored (an empty extra row). A non-blank
 * entry that is not an email, or a non-string entry, fails the whole field.
 * Duplicates collapse. More than the cap fails the whole field. Null, "",
 * and an all-blank list mean unset.
 */
export function parseNotificationEmailInput(value: unknown): NotificationEmailParse {
  if (value == null) return { ok: true, emails: null };
  if (typeof value !== "string" && !Array.isArray(value)) {
    return { ok: false, code: "invalid_email" };
  }
  const raw = typeof value === "string" ? [value] : value;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") return { ok: false, code: "invalid_email" };
    if (item.trim() === "") continue;
    const parsed = normalizedAddress(item);
    if (!parsed) return { ok: false, code: "invalid_email" };
    if (seen.has(parsed.key)) continue;
    seen.add(parsed.key);
    out.push(parsed.address);
    if (out.length > MAX_NOTIFICATION_EMAILS) return { ok: false, code: "too_many" };
  }
  return { ok: true, emails: out.length > 0 ? out : null };
}

/** Message for a refused write. Does not name the cap. */
export function notificationEmailInputError(code: "invalid_email" | "too_many"): string {
  if (code === "invalid_email") return "Enter a valid email address.";
  return "Could not save those email addresses.";
}

/** Form rows: at least one visible input, blank when nothing is stored. */
export function emailRowsFromStored(value: unknown): string[] {
  const list = notificationEmailsFromStored(value);
  return list.length > 0 ? list : [""];
}

export function canAddEmailRow(rows: string[]): boolean {
  return rows.length < MAX_NOTIFICATION_EMAILS;
}

export function addEmailRow(rows: string[]): string[] {
  if (!canAddEmailRow(rows)) return rows;
  return [...rows, ""];
}

/** Extra rows only. Index 0 is the original field and stays. */
export function removeEmailRow(rows: string[], index: number): string[] {
  if (index <= 0 || index >= rows.length) return rows;
  return rows.filter((_, i) => i !== index);
}

function trimmedFallback(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Urgent-alert recipients before contact-owner redirection.
 * A stored list wins. Otherwise the business owner, then the operator fallback.
 */
export function resolveOwnerAlertEmails(input: {
  alertEmail: unknown;
  ownerEmail: string | null;
  fallbackEmail: string | null;
}): string[] {
  const listed = notificationEmailsFromStored(input.alertEmail);
  if (listed.length > 0) return listed;
  const owner = trimmedFallback(input.ownerEmail);
  if (owner) return [owner];
  const fallback = trimmedFallback(input.fallbackEmail);
  return fallback ? [fallback] : [];
}

/**
 * When the alert is about a lead a teammate owns, and that roster row has
 * an address, the page goes there instead of the owner list. A missing
 * address stays with the owner so the alert still has an email path.
 */
export function alertDeliveryEmails(
  ownerEmails: string[],
  routing: { emailTarget?: string; email?: string | null } | null
): string[] {
  if (routing?.emailTarget === "contact_owner" && routing.email) {
    return [routing.email];
  }
  return ownerEmails;
}

/**
 * Daily or weekly digest recipients.
 * The window's own list wins when it has any address. Otherwise the same
 * chain as an urgent alert: alert list, owner email, operator fallback.
 */
export function resolveDigestRecipientEmails(input: {
  window: "daily" | "weekly";
  digestDaily: unknown;
  digestWeekly: unknown;
  alertEmail: unknown;
  ownerEmail: string | null;
  adminEmail: string | null;
}): string[] {
  const override = input.window === "weekly" ? input.digestWeekly : input.digestDaily;
  const listed = notificationEmailsFromStored(override);
  if (listed.length > 0) return listed;
  return resolveOwnerAlertEmails({
    alertEmail: input.alertEmail,
    ownerEmail: input.ownerEmail,
    fallbackEmail: input.adminEmail
  });
}
