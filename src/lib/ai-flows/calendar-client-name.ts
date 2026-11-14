/**
 * First name for a calendar reminder.
 *
 * Brett's morning Connect events are often titled "Connect - Jane Smith"
 * with no attendee display name, so {{trigger.guest_name.first}} renders
 * blank. The title is the name source. A real attendee name is the fallback
 * when the title is only the word Connect.
 */
import { isPlaceholderLeadName } from "../../../supabase/functions/_shared/ai_flows/engine";
import { greetingFirstName } from "../../../supabase/functions/_shared/greeting_name";

/** Words that show up in coaching titles and are not a client's name. */
const TITLE_NOISE = new Set([
  "connect",
  "connection",
  "connecting",
  "morning",
  "call",
  "calls",
  "coaching",
  "coach",
  "with",
  "and",
  "the",
  "a",
  "an",
  "to",
  "for",
  "of",
  "on",
  "in",
  "intro",
  "introduction",
  "today",
  "session",
  "appointment",
  "appointments",
  "zoom",
  "meet",
  "google",
  "phone",
  "video",
  "virtual",
  "strategy",
  "discovery",
  "partnership",
  "consult",
  "consultation",
  "book",
  "booking",
  "wellness",
  "fitness",
  "body",
  "ba",
  "t3",
  "brett",
  "douglas",
  "glp",
  "weight",
  "loss",
  "client",
  "new",
  "patient"
]);

/** First words that are not a greeting name ("No Phone", "Guest"). */
const GUEST_NAME_STOP = new Set([
  "no",
  "none",
  "phone",
  "guest",
  "unknown",
  "test",
  "client",
  "patient"
]);

function nameTokens(value: string): string[] {
  return value
    .split(/[^A-Za-z']+/)
    .map((token) => token.replace(/^'+|'+$/g, "").replace(/'s$/i, ""))
    .filter((token) => token.length >= 2);
}

/**
 * First name to greet. Title wins. Guest display name is used only when the
 * title names nobody. Placeholders and filler ("No Phone", "Session") yield "".
 */
export function clientFirstNameFromTitle(title: string, guestName?: string | null): string {
  for (const token of nameTokens(title)) {
    if (TITLE_NOISE.has(token.toLowerCase())) continue;
    const greet = greetingFirstName(token);
    // A business-style word ends the title. Do not greet with a later
    // fragment of the same label ("Top Jane" is not Jane).
    if (!greet) break;
    return greet;
  }
  const guest = (guestName ?? "").trim();
  if (!guest || isPlaceholderLeadName(guest)) return "";
  const first = greetingFirstName(guest);
  if (!first || GUEST_NAME_STOP.has(first.toLowerCase())) return "";
  return first;
}
