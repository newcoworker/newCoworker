/**
 * Box-side predicate for the send-time availability gate.
 *
 * The worker cannot import the TypeScript module, so this is a superset:
 * when it returns true the worker asks /api/internal/availability-confirmation
 * and, if that call fails, replaces the reply with UNVERIFIED_TIME_REPLY.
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
  // booking ask ("that link will not book") — then a clock from an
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
  const followsUp = /\blink\b|\bbook\b/i.test(current);
  const namedSource = followsUp ? String(customerText ?? "") : current;
  const named =
    CLOCK_RE.test(`${reply}\n${namedSource}`) || /\btime\b/i.test(`${reply}\n${namedSource}`);
  return sentences(reply).some((sentence) => {
    if (sentence.endsWith("?")) return false;
    if (LINK_RE.test(sentence) && named) return true;
    return AFFIRM_RE.test(sentence) && named;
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
