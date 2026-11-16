/**
 * Which phone, if any, should become the primary key of an email-keyed contact.
 *
 * alias_e164s also holds short codes and, historically, the number we failed
 * to promote. Only a dialable E.164 number is usable. The first one wins so
 * a re-run picks the same number; the rest stay aliases.
 */

import { isDialableContactKey } from "../../../supabase/functions/_shared/contact_key";

export function usablePhoneAlias(aliases: readonly string[] | null | undefined): string | null {
  for (const alias of aliases ?? []) {
    const phone = alias.trim();
    if (isDialableContactKey(phone)) return phone;
  }
  return null;
}
