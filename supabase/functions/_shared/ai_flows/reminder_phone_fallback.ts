/**
 * Reminder phone fallback (NCPO-134): a calendar event_start reminder
 * whose templated recipient rendered empty/"none" used to skip with
 * no_recipient_phone even when the business already held the invitee's
 * number on a saved contact or a lead record. This module is the pure
 * half: given the rows the worker fetched, decide the one unambiguous
 * phone (or that there is none / more than one).
 *
 * Resolution order, stopping at the first unambiguous hit:
 *   1. the matched contact (vars.__lead_contact_id, or the contact
 *      found by invitee email) when its customer_e164 is a real
 *      dialable E.164, or exactly one alias_e164s entry is;
 *   2. another contact in the same business carrying the invitee
 *      email (contacts.email, or an "email:<addr>" customer_e164 key),
 *      when exactly one distinct dialable phone results;
 *   3. lead_submissions rows in the same business whose email equals
 *      the invitee email OR whose fields.website equals the website
 *      answer in the event text, when all matching rows give exactly
 *      one distinct dialable phone_e164.
 *
 * Name matching is deliberately absent: name collisions exist, and a
 * reminder texted to the wrong person is worse than a skipped one the
 * owner is alerted about. A tier that yields more than one distinct
 * phone is ambiguous and stops resolution (the owner is alerted);
 * later tiers never paper over an ambiguous earlier one.
 */
import { isDialableE164 } from "../do_not_contact.ts";

export type ReminderPhoneSource = "matched_contact" | "same_email_contact" | "lead_record";

export type ReminderPhoneResolution =
  | {
      kind: "resolved";
      phone: string;
      source: ReminderPhoneSource;
      /**
       * Lead-record tier only: the distinct lowercased emails on the
       * matching lead rows. A website-tied lead can belong to a
       * different email than the invitee, and that email's
       * do-not-contact flag must gate the send too.
       */
      leadEmails?: string[];
    }
  | { kind: "not_found" }
  | { kind: "ambiguous" };

export type ReminderFallbackContactRow = {
  id?: string | null;
  customer_e164?: string | null;
  alias_e164s?: unknown;
  email?: string | null;
};

export type ReminderFallbackLeadRow = {
  email?: string | null;
  phone_e164?: string | null;
  fields?: unknown;
};

/**
 * Hosts that say nothing about which lead booked: placeholder answers
 * and shared platforms many unrelated leads list as their "website".
 * A website answer on one of these (or a subdomain of one) never ties
 * a booking to a lead record.
 */
const GENERIC_WEBSITE_HOSTS = [
  "facebook.com",
  "instagram.com",
  "linkedin.com",
  "none.com",
  "na.com",
  "google.com",
  // Shared mailbox providers: an email typed as a website must never
  // tie a booking to every lead who listed the same provider.
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "outlook.com",
  "hotmail.com",
  "icloud.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "live.com",
  "msn.com",
  "me.com",
  "comcast.net",
  "att.net",
  "verizon.net",
  "sbcglobal.net",
  "bellsouth.net",
  "cox.net",
  "charter.net",
  "earthlink.net",
  "mail.com",
  "gmx.com",
  "yandex.com",
  "zoho.com",
  "fastmail.com",
  "tutanota.com",
  "hey.com",
  "qq.com",
  "163.com",
  "naver.com",
  "web.de"
];

/**
 * Normalize a website answer to its host: lowercase, strip scheme,
 * leading www., port, and any path/query/fragment. Null when the value
 * is not a host at all (no dot, placeholder words like "none"/"n/a",
 * whitespace inside), or when it is a generic/shared host.
 */
export function normalizeWebsiteHost(raw: string): string | null {
  let value = raw.trim().toLowerCase();
  if (!value) return null;
  // An email typed as a website is not a website: keeping the part
  // after @ would tie the booking to that mailbox provider's domain,
  // which unrelated leads share. Reject any @ outright (userinfo
  // URLs included; a bare host answer never needs one).
  if (value.includes("@")) return null;
  value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  value = value.split(/[/?#]/)[0];
  value = value.split(":")[0];
  value = value.replace(/\.$/, "").replace(/^www\./, "");
  if (!value.includes(".") || /\s/.test(value)) return null;
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(value)) {
    return null;
  }
  if (GENERIC_WEBSITE_HOSTS.some((host) => value === host || value.endsWith(`.${host}`))) {
    return null;
  }
  return value;
}

/**
 * The website answers in a calendar event's windowText. Calendly-style
 * descriptions carry lines like:
 *   answer "Your Business Website": Megandjohn.com
 * Plain "website: X" / "Your Business Website: X" lines count too.
 * Returns the distinct normalized hosts (generic/placeholder answers
 * dropped by normalizeWebsiteHost).
 *
 * The structured `answer "...website...":` label may sit anywhere,
 * not only at a line start: the calendar trigger flattens the whole
 * description through htmlToText onto one `description:` line, so
 * several Q&A answers share that line, and the quoted question makes
 * it unambiguous that the value is the invitee's own answer. The
 * answer value is the first whitespace-delimited token after the
 * label, which stops exactly at the next flattened label, and the
 * host must still normalize exactly (no substring host matching).
 *
 * A plain "website:" / "your business website:" label is only
 * trusted at the trimmed start of a line, where it reads as a field.
 * Mid-prose the same words usually name someone else's site (the
 * organizer's or company's website in a description blurb), and
 * tying the booking to that host could text a reminder to the wrong
 * lead, so prose mentions are ignored.
 */
export function websiteHostsFromWindowText(windowText: string): string[] {
  const label =
    /(?:(?:^|\s)answer\s+"[^"]*website[^"]*"\s*:\s*(\S+)|^[ \t]*(?:your\s+)?(?:business\s+)?website\s*:\s*(\S+))/gim;
  const hosts: string[] = [];
  for (const match of windowText.matchAll(label)) {
    const host = normalizeWebsiteHost(
      (match[1] ?? match[2]).replace(/^["'(\[]+/, "").replace(/[,;)\]}"']+$/, "")
    );
    if (host !== null && !hosts.includes(host)) hosts.push(host);
  }
  return hosts;
}

/**
 * Labels that can follow a value inside the flattened description
 * line, so a flattened value stops before the next label instead of
 * swallowing the rest of the description.
 */
const FLATTENED_NEXT_LABEL =
  "(?:invitee (?:name|email|phone|timezone(?: label)?|no-show)|reschedule link|cancel link|starts \\(invitee local time\\)|answer\\s+\"[^\"]*\"|title|starts|ends|location|organizer|attendee|description)";

/**
 * One `label: value` field from windowText: the line-anchored form
 * first (the unflattened shape), then the flattened form inside the
 * single `description:` line, stopping at the next known label.
 */
function labeledValueFromWindowText(windowText: string, label: string): string | null {
  const prefix = `${label}:`;
  for (const line of windowText.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.toLowerCase().startsWith(prefix)) {
      // A flattened line can carry the next label after the value
      // ("title: X starts: ..."): stop there, like the fallback.
      const rest = trimmed.slice(prefix.length);
      const nextLabel = new RegExp(`\\s+${FLATTENED_NEXT_LABEL}\\s*:`, "i").exec(rest);
      const value = (nextLabel ? rest.slice(0, nextLabel.index) : rest).trim();
      if (value) return value;
    }
  }
  const flattened = new RegExp(
    `(?:^|\\s)${label}:[ \\t]*(?!${FLATTENED_NEXT_LABEL}\\s*:)([^\\s\\n][^\\n]*?)(?=\\s+${FLATTENED_NEXT_LABEL}\\s*:|\\n|$)`,
    "i"
  ).exec(windowText);
  const value = flattened?.[1]?.trim() ?? "";
  return value ? value : null;
}

/** The invitee name a windowText "invitee name:" label carries, if any. */
export function inviteeNameFromWindowText(windowText: string): string | null {
  return labeledValueFromWindowText(windowText, "invitee name");
}

/** The event title a windowText "title:" label carries, if any. */
export function eventTitleFromWindowText(windowText: string): string | null {
  return labeledValueFromWindowText(windowText, "title");
}

/**
 * Distinct dialable phones a contact row carries: its customer_e164
 * when that is a real E.164 (not an "email:" key), plus every dialable
 * alias_e164s entry.
 */
export function dialablePhonesFromContact(row: ReminderFallbackContactRow): string[] {
  const phones: string[] = [];
  const add = (value: unknown): void => {
    if (typeof value !== "string") return;
    const phone = value.trim();
    if (isDialableE164(phone) && !phones.includes(phone)) phones.push(phone);
  };
  add(row.customer_e164);
  if (Array.isArray(row.alias_e164s)) {
    for (const alias of row.alias_e164s) add(alias);
  }
  return phones;
}

function contactCarriesEmail(row: ReminderFallbackContactRow, email: string): boolean {
  const wanted = email.trim().toLowerCase();
  if (typeof row.email === "string" && row.email.trim().toLowerCase() === wanted) return true;
  return (
    typeof row.customer_e164 === "string" &&
    row.customer_e164.trim().toLowerCase() === `email:${wanted}`
  );
}

function leadWebsiteHost(row: ReminderFallbackLeadRow): string | null {
  const fields = row.fields;
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) return null;
  const website = (fields as Record<string, unknown>).website;
  return typeof website === "string" ? normalizeWebsiteHost(website) : null;
}

type TierOutcome =
  | { kind: "hit"; phone: string }
  | { kind: "miss" }
  | { kind: "ambiguous" };

function tierFromPhones(phones: string[]): TierOutcome {
  const distinct = [...new Set(phones)];
  if (distinct.length === 0) return { kind: "miss" };
  if (distinct.length === 1) return { kind: "hit", phone: distinct[0] };
  return { kind: "ambiguous" };
}

export type ReminderPhoneFallbackInput = {
  /** The matched contact row, when one was identified. */
  matchedContact: ReminderFallbackContactRow | null;
  /** Contacts in the business carrying the invitee email (any of them). */
  sameEmailContacts: ReminderFallbackContactRow[];
  /** Lead rows fetched by invitee email and/or website host. */
  leadRows: ReminderFallbackLeadRow[];
  inviteeEmail: string | null;
  /** Normalized website hosts from the event text. */
  websiteHosts: string[];
  /**
   * A fetch hit its row cap, so an unseen row could carry another
   * phone: a would-be hit is downgraded to ambiguous rather than
   * risk texting the wrong number.
   */
  truncated?: boolean;
};

/**
 * Decide the fallback phone from fetched rows. Pure: the worker owns
 * the queries and re-checks every send protection on the result.
 */
export function resolveReminderPhoneFallback(
  input: ReminderPhoneFallbackInput
): ReminderPhoneResolution {
  const finish = (
    outcome: Exclude<TierOutcome, { kind: "miss" }>,
    source: ReminderPhoneSource
  ): ReminderPhoneResolution => {
    if (outcome.kind === "ambiguous") return { kind: "ambiguous" };
    return input.truncated
      ? { kind: "ambiguous" }
      : { kind: "resolved", phone: outcome.phone, source };
  };

  // Tier 1: the matched contact. Its primary number wins over aliases
  // (aliases are merged-away numbers for the same person); with no
  // primary, exactly one dialable alias is unambiguous.
  if (input.matchedContact) {
    const primary =
      typeof input.matchedContact.customer_e164 === "string"
        ? input.matchedContact.customer_e164.trim()
        : "";
    if (isDialableE164(primary)) {
      return finish({ kind: "hit", phone: primary }, "matched_contact");
    }
    const aliases = dialablePhonesFromContact({
      customer_e164: null,
      alias_e164s: input.matchedContact.alias_e164s
    });
    const outcome = tierFromPhones(aliases);
    if (outcome.kind !== "miss") return finish(outcome, "matched_contact");
  }

  // Tier 2: another contact carrying the invitee email. The matched
  // contact itself is excluded: tier 1 already judged its numbers.
  const email = input.inviteeEmail?.trim().toLowerCase() ?? "";
  if (email.includes("@")) {
    const matchedId = input.matchedContact?.id ?? null;
    const phones = input.sameEmailContacts
      .filter((row) => matchedId === null || row.id !== matchedId)
      .filter((row) => contactCarriesEmail(row, email))
      .flatMap((row) => dialablePhonesFromContact(row));
    const outcome = tierFromPhones(phones);
    if (outcome.kind !== "miss") return finish(outcome, "same_email_contact");
  }

  // Tier 3: lead records tied by invitee email OR by the website
  // answer. All matching rows together must give one distinct phone:
  // an email row and a website row naming different numbers is
  // ambiguous, never a coin flip.
  const hosts = new Set(input.websiteHosts);
  const leadPhones: string[] = [];
  const leadEmails: string[] = [];
  for (const row of input.leadRows) {
    const byEmail =
      email.includes("@") &&
      typeof row.email === "string" &&
      row.email.trim().toLowerCase() === email;
    const host = leadWebsiteHost(row);
    const byWebsite = host !== null && hosts.has(host);
    if (!byEmail && !byWebsite) continue;
    // Every matching row's email rides along for the do-not-contact
    // gate: a website-tied lead may belong to a different person
    // than the invitee, and their flag must still block the text.
    if (typeof row.email === "string") {
      const rowEmail = row.email.trim().toLowerCase();
      if (rowEmail.includes("@") && !leadEmails.includes(rowEmail)) {
        leadEmails.push(rowEmail);
      }
    }
    if (typeof row.phone_e164 === "string" && isDialableE164(row.phone_e164.trim())) {
      leadPhones.push(row.phone_e164.trim());
    }
  }
  const outcome = tierFromPhones(leadPhones);
  if (outcome.kind === "hit" && !input.truncated) {
    return { kind: "resolved", phone: outcome.phone, source: "lead_record", leadEmails };
  }
  if (outcome.kind !== "miss") return finish(outcome, "lead_record");

  return { kind: "not_found" };
}

/**
 * A human label for the event start in the invitee/business timezone
 * when one is known ("Dec 23, 2026, 8:00 AM America/Phoenix"), else
 * the raw ISO string. Null when there is no usable start.
 */
export function formatReminderEventTime(
  startsAtIso: string | null,
  timeZone: string | null
): string | null {
  if (!startsAtIso) return null;
  const ms = Date.parse(startsAtIso);
  if (Number.isNaN(ms)) return startsAtIso;
  if (!timeZone) return startsAtIso;
  try {
    const formatted = new Intl.DateTimeFormat("en-US", {
      timeZone,
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit"
    }).format(new Date(ms));
    return `${formatted} ${timeZone}`;
  } catch {
    return startsAtIso;
  }
}

/**
 * The owner alert for a reminder that could not be sent for lack of a
 * phone. Plain wording, no em dashes, names the invitee so the owner
 * can text them directly.
 */
export function reminderNoPhoneOwnerMessage(args: {
  inviteeName: string | null;
  inviteeEmail: string | null;
  eventTitle: string | null;
  eventTimeLabel: string | null;
  ambiguous: boolean;
}): string {
  const who = args.inviteeName?.trim() || "the invitee";
  const emailPart = args.inviteeEmail?.trim() ? ` (${args.inviteeEmail.trim()})` : "";
  const eventPart = args.eventTitle?.trim() ? ` for ${args.eventTitle.trim()}` : "";
  const timePart = args.eventTimeLabel?.trim() ? ` at ${args.eventTimeLabel.trim()}` : "";
  const problem = args.ambiguous
    ? `I found more than one possible number for ${who}${emailPart}`
    : `I couldn't find a phone number for ${who}${emailPart}`;
  return (
    `Reminder not sent: ${problem}${eventPart}${timePart}. ` +
    "Please text them yourself if they should get a reminder."
  );
}
