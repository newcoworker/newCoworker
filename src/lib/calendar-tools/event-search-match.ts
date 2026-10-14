/**
 * Pure matching for calendar event search.
 *
 * Email is an exact attendee or organizer match. A name matches whole
 * words in the title or an attendee display name, so "Ann" does not match
 * "Annual" and "a" does not match every title. A phone is normalized to
 * E.164 and matched by digits in the title, description, or location. Any
 * one match counts.
 */
import { coerceDialableE164 } from "../../../supabase/functions/_shared/ai_flows/engine";

export type CalendarMatchAttendee = { name: string | null; email: string | null };

export type CalendarMatchQuery = {
  email?: string | null;
  name?: string | null;
  /** One phone, or several. Any match counts. */
  phone?: string | readonly string[] | null;
};

export type CalendarMatchEvent = {
  title: string;
  description?: string | null;
  location?: string | null;
  attendees: CalendarMatchAttendee[];
};

type MatchParts = { email: string | null; name: string | null; phones: string[] };

/**
 * Trimmed, lowercased, internal whitespace collapsed to one space.
 * Accents fold away (José and Jose match). Letters from other scripts stay.
 */
function foldName(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

/**
 * Whole words of a name. Hyphens split (Mary-Ann is Mary and Ann).
 * A possessive at the end of a word is removed first, so "Ann's consult"
 * still matches Ann and "Jane Doe's visit" still matches Jane Doe.
 * An apostrophe inside a name stays glued (O'Brien is obrien, and
 * O'Sullivan is osullivan, because that s is not at the end of the word).
 * Unicode letters stay, so 李伟 is still 李伟.
 */
function nameTokens(value: string): string[] {
  const folded = foldName(value)
    .replace(/['\u2019\u2018\u02BC]s\b/g, "")
    .replace(/[-/]+/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!folded) return [];
  return folded.split(" ");
}

/**
 * One-word names a customer must not search. "the" or "and" as a whole
 * word would still list most of the calendar.
 */
const CUSTOMER_NAME_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "but",
  "with",
  "from",
  "that",
  "this",
  "your",
  "our",
  "their",
  "not",
  "you",
  "are",
  "was",
  "has",
  "have"
]);

/**
 * Name a customer channel may search, or null. `tooShort` is true when
 * they passed a one-letter word, a Latin name under 3 letters, or only a
 * common English word. A two-character name in another script, such as
 * 李伟, is a real name and is kept. The owner channel does not use this.
 */
export function customerSearchName(raw: string): { name: string | null; tooShort: boolean } {
  const tokens = nameTokens(raw);
  if (tokens.length === 0) return { name: null, tooShort: false };
  const latinOnly = tokens.every((token) => /^[a-z0-9]+$/.test(token));
  const tooShort =
    tokens.some((token) => token.length < 2) ||
    (latinOnly && tokens.join("").length < 3) ||
    tokens.every((token) => CUSTOMER_NAME_STOPWORDS.has(token));
  if (tooShort) return { name: null, tooShort: true };
  return { name: tokens.join(" "), tooShort: false };
}

/** True when `text` contains `name` as contiguous whole words. */
function textHasName(text: string, name: string): boolean {
  const needles = nameTokens(name);
  const hay = nameTokens(text);
  if (hay.length < needles.length) return false;
  for (let i = 0; i <= hay.length - needles.length; i++) {
    let same = true;
    for (let j = 0; j < needles.length; j++) {
      if (hay[i + j] !== needles[j]) {
        same = false;
        break;
      }
    }
    if (same) return true;
  }
  return false;
}

function digitsOnly(value: string): string {
  return value.replace(/\D/g, "");
}

/**
 * Digit strings that count as this E.164 number. A NANP value also matches
 * the 10-digit national form, which is how calendars usually store a US
 * number (`(480) 555-0100` rather than `+14805550100`).
 */
function phoneNeedles(e164: string): string[] {
  const digits = digitsOnly(e164);
  const needles = [digits];
  if (digits.length === 11 && digits.startsWith("1")) needles.push(digits.slice(1));
  return needles;
}

function textHasPhone(text: string, needles: readonly string[]): boolean {
  const hay = digitsOnly(text);
  if (!hay) return false;
  return needles.some((needle) => hay.includes(needle));
}

/** Email, folded name, and E.164 phones. Empty pieces are dropped. */
export function searchQueryParts(query: CalendarMatchQuery): MatchParts {
  const email = query.email?.trim().toLowerCase() ?? "";
  const nameTokensJoined = nameTokens(query.name ?? "").join(" ");
  const rawPhones = Array.isArray(query.phone) ? query.phone : query.phone ? [query.phone] : [];
  const phones: string[] = [];
  for (const raw of rawPhones) {
    if (typeof raw !== "string") continue;
    const e164 = coerceDialableE164(raw);
    if (!e164 || phones.includes(e164)) continue;
    phones.push(e164);
  }
  return {
    email: email.includes("@") ? email : null,
    name: nameTokensJoined.length > 0 ? nameTokensJoined : null,
    phones
  };
}

function eventMatches(event: CalendarMatchEvent, parts: MatchParts): boolean {
  if (parts.email && event.attendees.some((person) => person.email?.trim().toLowerCase() === parts.email)) {
    return true;
  }
  const name = parts.name;
  if (name) {
    if (textHasName(event.title, name)) return true;
    if (event.attendees.some((person) => person.name !== null && textHasName(person.name, name))) {
      return true;
    }
  }
  if (parts.phones.length === 0) return false;
  const needles = parts.phones.flatMap(phoneNeedles);
  const text = `${event.title}\n${event.description ?? ""}\n${event.location ?? ""}`;
  return textHasPhone(text, needles);
}

/** True when the event is about this email, name, or phone. */
export function eventMatchesQuery(event: CalendarMatchEvent, query: CalendarMatchQuery): boolean {
  return eventMatches(event, searchQueryParts(query));
}

/**
 * Attendees a customer channel may see, or null when the event is not
 * about the person they named. Phone and title matches keep the event
 * and return no attendees, because those fields do not name a guest row.
 */
export function customerAttendees(
  event: CalendarMatchEvent,
  query: CalendarMatchQuery
): CalendarMatchAttendee[] | null {
  const parts = searchQueryParts(query);
  if (!eventMatches(event, parts)) return null;
  return event.attendees.filter((person) => {
    const email = person.email?.trim().toLowerCase() ?? "";
    if (parts.email && email === parts.email) return true;
    if (parts.name && person.name && textHasName(person.name, parts.name)) return true;
    return false;
  });
}
