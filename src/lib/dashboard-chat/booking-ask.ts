/**
 * Pure predicate: does the owner's own message ask to book or confirm a
 * slot for a specific person? Only then does an owner reply run the
 * customer availability guard. Kept in its own module (not inline in
 * inline-turn.ts) so the export has a production caller there and the
 * dead-export ratchet (knip --production) does not flag it as test-only.
 */
/**
 * True when the owner's own message asks to book or confirm a slot for a
 * specific person. Only then does an owner reply run the customer
 * availability guard: a clock in a draft description or a flow schedule is
 * a send time, not a slot, and the guard rewrote it as an unverified slot
 * (BA Fitness, Nov 21 2026: Brett asked what a draft sends and when, and
 * got "I can't confirm that time from the calendar right now"). A booking
 * verb plus a clock plus a person reference is the ask; anything else
 * (a flow question, a report, a schedule paste) passes through unguarded.
 */
export function ownerMessageAsksToBookOrConfirmSlot(userMessage: string): boolean {
  const text = userMessage.replace(/^\[(?:Dashboard|SMS|Call|Webchat)\]\s+/, "");
  const hasBookingVerb =
    /\b(?:book|booking|schedule|reschedule|confirm|appointment)\b/i.test(text) ||
    /\bworks\s+for\b/i.test(text) ||
    /\b\d{1,2}(:\d{2})?\s*(?:am|pm)\s+works\b/i.test(text) ||
    /\bthat\s+works\b/i.test(text) ||
    /\b(?:free|available)\b/i.test(text);
  if (!hasBookingVerb) return false;
  const hasClock =
    /\b\d{1,2}(:\d{2})?\s*(?:am|pm)\b/i.test(text) ||
    /\b\d{1,2}:\d{2}\b/.test(text) ||
    /\b(?:noon|midnight)\b/i.test(text);
  if (!hasClock) return false;
  if (/\b(?:him|her|them|his|their)\b/i.test(text)) return true;
  if (/\b(?:client|lead|customer|patient|guest)\b/i.test(text)) return true;
  if (/\b(?:mr|mrs|ms|dr)\.?\s+[A-Z]/i.test(text)) return true;
  const words = text.split(/\s+/);
  const NON_NAME = new Set([
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
    "sunday",
    "january",
    "february",
    "march",
    "april",
    "may",
    "june",
    "july",
    "august",
    "september",
    "october",
    "november",
    "december",
    "i"
  ]);
  // A capitalized name word that is not the first word (the first word is
  // capitalized by convention, so a leading booking verb would look like a
  // name) and not a day or month.
  for (let i = 1; i < words.length; i++) {
    const word = words[i].replace(/[^A-Za-z']/g, "");
    if (/^[A-Z][a-z]{1,}$/.test(word) && !NON_NAME.has(word.toLowerCase())) return true;
  }
  return false;
}
