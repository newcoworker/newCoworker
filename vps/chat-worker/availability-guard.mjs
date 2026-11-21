/**
 * Box-side predicate for the send-time availability gate.
 *
 * The worker cannot import the TypeScript module, so this is a superset:
 * when it returns true the worker asks /api/internal/availability-confirmation
 * and, if that call fails, replaces the reply with UNVERIFIED_TIME_REPLY,
 * except when the current owner turn pastes a staff schedule: that reply
 * passes through untouched, because the canonical guard would pass it
 * too and denying it during an outage is the JBB Healthcare false
 * denial all over again.
 * tests/availability-confirmation.test.ts pins the sentence
 * and requires every confirming fixture to trip this predicate.
 */

export const UNVERIFIED_TIME_REPLY =
  "I can't confirm that time from the calendar right now. The booking page only shows times that are actually open, so please pick a time there that works for you.";

const AFFIRM_RE =
  /\bthat time works\b|\bthis time works\b|\bthat works\b|\bworks for\b|\byou(?:'re| are) (?:all )?set\b|\bsee you (?:then|at)\b|\b(?:booked|confirmed|scheduled)\b|\blocked in\b|\byou(?:'re| are) booked\b|\b(?:is|it's|it is) (?:open|free|available)\b/i;

const LINK_RE =
  /https?:\/\/\S*(?:calendly\.com|cal\.com|setmore\.com|acuityscheduling\.com|vagaro\.com|newcoworker\.com\/s\/|\/book\/)/i; // pragma: allowlist secret

const CLOCK_RE =
  /\b\d{1,2}(?::[0-5]\d)?\s*(?:a\.m\.|p\.m\.|am|pm)\b|\b(?:at|by)\s+\d{1,2}\b|\b(?:[01]?\d|2[0-3]):[0-5]\d\b/i;

/** A time the sentence itself identifies: "the/that/this/your time". */
const DEFINITE_TIME_RE = /\b(?:the|that|this|your) time\b/i;

/**
 * Invitation wording: asking the lead to pick a time names no specific
 * time, even when the definite article makes DEFINITE_TIME_RE match
 * ("pick the time that works for you"). The verbs cover the handover
 * phrasings, and the bare phrase covers an ask with no invitation verb
 * ("let me know the time that works for you").
 * (cursor/bugbot invitation-copy-still-counts-as-confirmation)
 */
const INVITATION_RE =
  /\b(?:pick|choose|select|grab)\b[^.?!]{0,40}\btime\b|\bthe time that works for you\b/i;

/** A clock with a meridiem marker ("9am", "10:30 PM"). */
const CLOCK_WITH_MERIDIAN_RE = /\b\d{1,2}(?::[0-5]\d)?\s*(?:a\.m\.|p\.m\.|am|pm)\b/gi;
/** A shift range with a meridiem on at least one side ("9am-5pm", "9-5pm"). */
const SHIFT_RANGE_RE =
  /\b\d{1,2}(?::[0-5]\d)?\s*(?:a\.m\.|p\.m\.|am|pm)\s*[-\u2013\u2014]\s*\d{1,2}(?::[0-5]\d)?\s*(?:a\.m\.|p\.m\.|am|pm)?\b|\b\d{1,2}(?::[0-5]\d)?\s*[-\u2013\u2014]\s*\d{1,2}(?::[0-5]\d)?\s*(?:a\.m\.|p\.m\.|am|pm)\b/i;
/** A weekday label ("Mon", "Tuesday"): a schedule listing names days. */
const DAY_LABEL_RE =
  /\b(?:Mon|Monday|Tue|Tues|Tuesday|Wed|Wednesday|Thu|Thur|Thurs|Thursday|Fri|Friday|Sat|Saturday|Sun|Sunday)\b/i;

/**
 * Mirror of the canonical guard's ownerTurnPastesSchedule: true when an
 * owner turn pastes staff schedules instead of naming one slot. Two or
 * more shift ranges, one range plus other clock times, a range in a
 * multi-line message or next to more than one day label, or two or more
 * distinct clocks with no range at all. A single window on one line
 * ("2-3pm works for Dave") is one specific time, not a paste, and so is
 * a single range next to one day label ("Monday 2-3pm works for Dave").
 * The worker uses this only when the platform cannot answer, so a pasted
 * schedule is never denied as an unverified time during an outage; when
 * the platform answers, the canonical guard decides.
 * @param {string} text
 * @returns {boolean}
 */
export function ownerTurnPastesSchedule(text) {
  const source = String(text ?? "");
  const ranges = [...source.matchAll(new RegExp(SHIFT_RANGE_RE.source, "gi"))];
  if (ranges.length >= 2) return true;
  if (ranges.length === 1) {
    const [range] = ranges;
    const rangeText = range[0];
    const rangeIndex = range.index;
    const withoutRange =
      source.slice(0, rangeIndex) + " " + source.slice(rangeIndex + rangeText.length);
    if ((withoutRange.match(CLOCK_WITH_MERIDIAN_RE) ?? []).length > 0) return true;
    if ((source.match(new RegExp(DAY_LABEL_RE.source, "gi")) ?? []).length > 1) return true;
    if (source.split("\n").filter((line) => line.trim().length > 0).length > 1) return true;
    return false;
  }
  const clocks = new Set(
    (source.match(CLOCK_WITH_MERIDIAN_RE) ?? []).map((clock) =>
      clock.toLowerCase().replace(/\s+/g, "")
    )
  );
  return clocks.size > 1;
}

/** Mirrors the canonical guard's reschedule-intent pattern. */
const RESCHEDULE_RE =
  /\breschedule\b|\bre-?book\b|\bmove\s+(?:my|the|our)\s+(?:appointment|booking|meeting|call|session|visit)\b|\bchange\s+(?:my|the)\s+(?:appointment|booking|meeting|time)\b/i;

/** Affirmations that need a clock to name the slot. */
const AFFIRM_CLOCKED_RE =
  /\bthat works\b|\byou(?:'re| are) (?:all )?set\b|\bsee you (?:then|at)\b|\b(?:booked|confirmed|scheduled)\b|\blocked in\b|\byou(?:'re| are) booked\b/i;

/** Affirmations that need a clock or a definite time subject. */
const AFFIRM_TIME_RE =
  /\bworks for\b|\b(?:is|it's|it is) (?:open|free|available)\b/i;

/** @param {string} text */
function sentences(text) {
  return text
    .split(/(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/**
 * @param {string} reply
 * @param {string} customerText
 * @returns {boolean}
 */
export function mightConfirmTime(reply, customerText) {
  if (typeof reply !== "string" || reply.trim().length === 0) return false;
  // Mirror of the canonical guard's scoping: only the CURRENT customer
  // turn can name the slot, except when it is still pursuing an earlier
  // booking ask ("that link will not book"), then a clock from an
  // earlier line names the slot, exactly as replyNeedsAvailabilityCheck
  // does (lupe/correctness/worker-predicate-misses-follow-up). The
  // predicate stays a superset: it may route a reply to the canonical
  // guard that the guard then clears, but it must never skip one the
  // guard would check.
  const lines = String(customerText ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  let current = "";
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^owner\s*:/i.test(lines[i])) continue;
    current = lines[i];
    break;
  }
  if (!current) current = lines[lines.length - 1] ?? "";
  // A reschedule intent is not a follow-up: the lead is abandoning the
  // earlier ask for a new time, so the old clock must not name the slot
  // (Duane, "I will reschedule"). Mirrors the canonical guard.
  const followsUp = /\blink\b|\bbook\b/i.test(current) && !RESCHEDULE_RE.test(current);
  const namedSource = followsUp ? String(customerText ?? "") : current;
  const combined = `${reply}\n${namedSource}`;
  const clockNamed = CLOCK_RE.test(combined);
  // The bare word "time" is not a named clock: "pick a time that works
  // for you" invites the lead to choose, it confirms no specific time.
  // A definite time subject ("The time works for James") still counts.
  const timeNamed = clockNamed || DEFINITE_TIME_RE.test(combined);
  return sentences(reply).some((sentence) => {
    if (sentence.endsWith("?")) return false;
    if (/\bif\b/i.test(sentence) && /\bworks\b/i.test(sentence)) return false;
    // Invitation wording is never a confirmation, even when it names
    // "the time": "pick the time that works for you" invites the lead to
    // choose, it confirms no specific time.
    if (INVITATION_RE.test(sentence)) return false;
    if (/\bthat time works\b|\bthis time works\b/i.test(sentence)) return true;
    if (LINK_RE.test(sentence) && clockNamed) return true;
    if (AFFIRM_CLOCKED_RE.test(sentence) && clockNamed) return true;
    if (AFFIRM_TIME_RE.test(sentence) && timeNamed) return true;
    return false;
  });
}

const SPEAKER_LINE_RE = /^(?:\[(Visitor|Owner)\]:|Texter:)\s*(.*)$/;

/**
 * Current turn plus earlier visitor or owner lines. The widget and the
 * dashboard replay history inside system messages, not as extra user rows.
 * @param {Array<{role?: string, content?: unknown}>|null|undefined} inputMessages
 * @returns {string}
 */
export function customerContextFromMessages(inputMessages) {
  if (!Array.isArray(inputMessages)) return "";
  const lines = [];
  for (const message of inputMessages) {
    if (!message || typeof message.content !== "string") continue;
    if (message.role === "user") {
      const text = message.content.replace(/^\[(?:Dashboard|SMS|Call|Webchat)\]\s+/, "").trim();
      if (text) lines.push(text);
      continue;
    }
    if (message.role !== "system") continue;
    for (const raw of message.content.split("\n")) {
      const match = raw.match(SPEAKER_LINE_RE);
      if (!match) continue;
      const line = match[2].trim();
      if (line.length === 0) continue;
      lines.push(match[1] === "Owner" ? `Owner: ${line}` : line);
    }
  }
  return lines.join("\n");
}
