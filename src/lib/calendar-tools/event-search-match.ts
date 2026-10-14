/**
 * Pure matching for calendar event search.
 *
 * Email is an exact attendee or organizer match. A name is a
 * case-and-whitespace-insensitive substring of the title or an attendee
 * display name. A phone is normalized to E.164 and matched by digits in
 * the title, description, or location. Any one match counts.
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

/** Trimmed, lowercased, internal whitespace collapsed to one space. */
function foldName(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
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
  const name = foldName(query.name ?? "");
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
    name: name.length > 0 ? name : null,
    phones
  };
}

function eventMatches(event: CalendarMatchEvent, parts: MatchParts): boolean {
  if (parts.email && event.attendees.some((person) => person.email?.trim().toLowerCase() === parts.email)) {
    return true;
  }
  const name = parts.name;
  if (name) {
    if (foldName(event.title).includes(name)) return true;
    if (event.attendees.some((person) => person.name !== null && foldName(person.name).includes(name))) {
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
    if (parts.name && person.name && foldName(person.name).includes(parts.name)) return true;
    return false;
  });
}
