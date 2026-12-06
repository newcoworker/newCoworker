/**
 * Knowledge document (identity_md) wins over memory on conflicts.
 *
 * Memory is an append-only log that can keep a price the owner has already
 * corrected in the knowledge document, or an escalation line that
 * contradicts a handling instruction the tenant already wrote. Prompt
 * assembly, ranked retrieval, and the lead-reply guard all read claims
 * through this module so a stale bullet cannot outvote the document.
 *
 * Precedence, most specific first:
 *   1. The knowledge document, and any specific instruction (soul, or a
 *      line that says how to handle one situation).
 *   2. A generic or conflicting escalation line in memory.
 * Disputes, pricing questions, and an upset or confused client still
 * escalate when the authority says so. A reschedule or cancellation the
 * authority says to handle directly does not.
 *
 * Pure. Both the Next runtime and the Deno SMS worker import it. The
 * voice bridge keeps a byte copy (vps/voice-bridge/src/knowledge-precedence.ts)
 * because that image cannot import this file.
 */

export const KNOWLEDGE_WINS_LINE =
  "When the knowledge document (identity) or a specific instruction says how to handle a situation, the knowledge document wins over a generic or conflicting escalation line in memory. Do not escalate a situation the knowledge document tells you to handle yourself, including a reschedule or a cancellation when it says those are handled directly. Still escalate disputes, pricing questions, and an upset or confused client when the knowledge document or a specific instruction says to. Do not quote a price, a minimum, or a banned phrase from memory that the knowledge document contradicts.";

/** Situations a tenant can take away from a generic escalation line. */
export type DirectSituation = "reschedule" | "cancellation";

export type MoneySlots = {
  /** First figure for the unit. The safe fallback sentence uses this. */
  week?: string;
  day?: string;
  month?: string;
  /** Every distinct figure for the unit, in the order the text states them. */
  all: { week: string[]; day: string[]; month: string[] };
};

export type PolicyClaims = {
  money: MoneySlots;
  /** "none" when the text says there is no minimum. "required" when it states one. */
  metaMinimum: "none" | "required" | null;
  /** Phrases the text tells the coworker never to say. */
  banned: string[];
};

const MONEY_RE =
  /\$\s*(\d+(?:\.\d+)?)(?:\s*-\s*\$?\s*(\d+(?:\.\d+)?))?\s*(?:a|per|\/)\s*(weeks?|days?|months?)/gi;

function normAmount(raw: string): string {
  return String(Number(raw));
}

type MoneyUnit = "week" | "day" | "month";

function slotFor(unit: string): MoneyUnit {
  const lower = unit.toLowerCase();
  if (lower.startsWith("week")) return "week";
  if (lower.startsWith("day")) return "day";
  return "month";
}

export function moneySlots(text: string): MoneySlots {
  const all: MoneySlots["all"] = { week: [], day: [], month: [] };
  const out: MoneySlots = { all };
  for (const match of text.matchAll(MONEY_RE)) {
    // Groups 1 and 3 are required by MONEY_RE. Group 2 is the optional high.
    const unit = match[3] as string;
    const slot = slotFor(unit);
    const low = normAmount(match[1] as string);
    const high = match[2] ? normAmount(match[2]) : "";
    const value = high ? `${low}-${high}` : low;
    if (all[slot].includes(value)) continue;
    all[slot].push(value);
    if (!out[slot]) out[slot] = value;
  }
  return out;
}

export function policyClaims(text: string): PolicyClaims {
  const lower = text.toLowerCase();
  const withoutNever = lower.replace(/never say[^.\n]{0,160}/g, "");
  const saysNone = /\bno minimum\b|\bhas no minimum\b|\bwithout a minimum\b/.test(lower);
  const saysRequired =
    /\bmeta requires\b|\brequires a \$|\bday minimum\b|\bminimum ad spend\b|\bcommit to \$/.test(
      withoutNever
    );
  let metaMinimum: PolicyClaims["metaMinimum"] = null;
  if (saysNone && !saysRequired) metaMinimum = "none";
  else if (saysRequired) metaMinimum = "required";

  const banned: string[] = [];
  const neverBlobs: string[] = [];
  for (const match of lower.matchAll(/never say([^.\n]{0,160})/g)) {
    if (match[1]) neverBlobs.push(match[1]);
  }
  const neverBlob = neverBlobs.join(" ");
  if (neverBlob.includes("meta requires") || saysNone) banned.push("meta requires");
  if (/\bminimum\b/.test(neverBlob) || saysNone) banned.push("minimum");

  return { money: moneySlots(text), metaMinimum, banned };
}

/** A stated figure conflicts only when the document lists figures and this one is not among them. */
function statedPricesOutside(stated: string[], allowed: string[]): boolean {
  if (stated.length === 0 || allowed.length === 0) return false;
  return stated.some((price) => !allowed.includes(price));
}

/**
 * True when `text` asserts a phrase the authority banned, or states a
 * different price or the opposite minimum rule.
 */
export function textConflictsWithAuthority(text: string, authority: string): boolean {
  if (!authority.trim() || !text.trim()) return false;
  const mine = policyClaims(text);
  const auth = policyClaims(authority);
  if (statedPricesOutside(mine.money.all.week, auth.money.all.week)) return true;
  if (statedPricesOutside(mine.money.all.day, auth.money.all.day)) return true;
  if (statedPricesOutside(mine.money.all.month, auth.money.all.month)) return true;
  if (mine.metaMinimum && auth.metaMinimum && mine.metaMinimum !== auth.metaMinimum) return true;
  return assertsBanned(text, auth.banned);
}

/** A line that states a banned phrase, not a line that only forbids one. */
export function assertsBanned(text: string, banned: readonly string[]): boolean {
  const lower = text.toLowerCase();
  if (/never say/.test(lower)) return false;
  if (banned.includes("meta requires") && lower.includes("meta requires")) return true;
  if (
    banned.includes("minimum") &&
    /\bminimum\b/.test(lower) &&
    /(\$|\bmeta\b|ad spend|\/day|\bper day\b|\ba day\b)/.test(lower)
  ) {
    return true;
  }
  return false;
}

/**
 * Drop bullet lines in `md` that contradict `authority`. Non-bullet lines
 * stay. When nothing conflicts, the original string is returned unchanged.
 */
export function stripConflictingBullets(
  md: string,
  authority: string
): { kept: string; removed: string[] } {
  if (!md || !authority.trim()) return { kept: md, removed: [] };
  const removed: string[] = [];
  let changed = false;
  const keptLines: string[] = [];
  for (const line of md.split("\n")) {
    const match = /^\s*[-*•]\s+(.*)$/.exec(line);
    const bullet = match ? (match[1] as string) : "";
    if (match && textConflictsWithAuthority(bullet, authority)) {
      removed.push(bullet.trim());
      changed = true;
      continue;
    }
    keptLines.push(line);
  }
  if (!changed) return { kept: md, removed: [] };
  return { kept: keptLines.join("\n"), removed };
}

/**
 * Situations the authority tells the coworker to handle, instead of
 * escalating. "Handled directly" is the explicit form. A scheduling
 * instruction that says to cancel the booking and answer it yourself is
 * the same claim when the tenant never used those two words (KYP Ads).
 */
export function directHandlingSituations(authority: string): ReadonlySet<DirectSituation> {
  const out = new Set<DirectSituation>();
  if (!authority.trim()) return out;
  // One line at a time. A phrase in identity must not combine with an
  // unrelated phrase in soul, and a cancel instruction must sit on the
  // same line as the situation it handles.
  for (const rawLine of authority.split("\n")) {
    const line = rawLine.toLowerCase().trim();
    if (!line) continue;
    // "not handled directly" is a refusal, not a claim.
    const negatesHandled = /(?:\b(?:not|never|no)\b|n't)\s+handled directly/.test(line);
    // "handled directly by James" is the owner, not the coworker.
    const handledBySomeoneElse = /handled directly by (?!you\b)/.test(line);
    if (
      !negatesHandled &&
      !handledBySomeoneElse &&
      /reschedul\w{0,8}.{0,80}handled directly|handled directly.{0,80}reschedul/.test(line)
    ) {
      out.add("reschedule");
    }
    if (
      !negatesHandled &&
      !handledBySomeoneElse &&
      /cancell?ations?.{0,80}handled directly|handled directly.{0,80}cancell?ations?/.test(line)
    ) {
      out.add("cancellation");
    }
    if (/cancel the existing booking/.test(line) && /reschedul|asks to move it|cannot make a booked/.test(line)) {
      out.add("reschedule");
      out.add("cancellation");
    }
    // "Don't answer it yourself" is a refusal, not a claim.
    const selfServe =
      (/you handle scheduling/.test(line) &&
        !/(?:\b(?:not|never)\b|n't|do not)\s+you handle scheduling/.test(line)) ||
      (/answer it yourself/.test(line) &&
        !/(?:\b(?:not|never)\b|n't|do not)\s+answer it yourself/.test(line));
    if (selfServe) {
      if (
        /reschedul/.test(line) &&
        !/(?:\b(?:not|never|don't|dont)\b|n't|do not)[^.\n]{0,40}reschedul/.test(line)
      ) {
        out.add("reschedule");
      }
      if (
        /\bcancel/.test(line) &&
        !/(?:\b(?:not|never|don't|dont)\b|n't|do not)[^.\n]{0,40}cancel/.test(line)
      ) {
        out.add("cancellation");
      }
    }
    if (/do not escalate.{0,40}reschedul|never escalate.{0,40}reschedul|don't escalate.{0,40}reschedul/.test(line)) {
      out.add("reschedule");
    }
    if (/do not escalate.{0,40}cancel|never escalate.{0,40}cancel|don't escalate.{0,40}cancel/.test(line)) {
      out.add("cancellation");
    }
  }
  return out;
}

/**
 * Remove handled-situation words from one list item. A mixed item such as
 * "reschedules or cancellations" keeps the situation that is still escalated.
 * An item that is only a handled situation is dropped.
 */
function scrubDirectWords(
  item: string,
  direct: ReadonlySet<DirectSituation>
): { text: string | null; changed: boolean } {
  let next = item;
  let changed = false;
  if (direct.has("reschedule") && /\breschedul/i.test(next)) {
    next = next.replace(/\breschedul\w*/gi, "");
    changed = true;
  }
  if (direct.has("cancellation") && /\bcancel/i.test(next)) {
    next = next.replace(/\bcancel\w*/gi, "");
    changed = true;
  }
  if (!changed) return { text: item, changed: false };
  next = next
    .replace(/\s+or\s+or\s+/gi, " or ")
    .replace(/^\s*(?:or|and)\s+/i, "")
    .replace(/\s+(?:or|and)\s*$/i, "")
    .replace(/\s{2,}/g, " ")
    .replace(/^[, ]+|[, ]+$/g, "")
    .trim();
  if (!/[a-z]/i.test(next)) return { text: null, changed: true };
  return { text: next, changed: true };
}

/** Topics that still go to the owner when a booking change is handled directly. */
const OWNER_TOPIC_RE =
  /\bdisputes?\b|\bcomplaints?\b|\bpric(?:e|es|ing)\b|\bupset\b|\bconfused\b|\brefunds?\b|\bpayments?\b|\bdiscounts?\b/i;

/**
 * A line whose only job is to escalate a situation the authority handles.
 * A line that also says to believe the client, that still names an owner
 * topic, or that keeps any other list item after the handled words are
 * removed, is rewritten instead of dropped.
 */
function isEscalationOnlyOfDirect(line: string, direct: ReadonlySet<DirectSituation>): boolean {
  const lower = line.toLowerCase();
  if (!/\bescalat|\bhand off\b|\bhandoff\b/.test(lower)) return false;
  if (/\bbelieve\b|\bapolog|\bfix it\b|\bnever say\b|\bsend\b|\bcancel the\b/.test(lower)) return false;
  if (OWNER_TOPIC_RE.test(lower)) return false;
  const mentionsReschedule = /\breschedul/.test(lower);
  const mentionsCancel = /\bcancel/.test(lower);
  if (!mentionsReschedule && !mentionsCancel) return false;
  // A line that still names an unhandled situation is rewritten, not dropped.
  if (mentionsReschedule && !direct.has("reschedule")) return false;
  if (mentionsCancel && !direct.has("cancellation")) return false;
  // "Escalate legal issues and reschedules" still has legal issues.
  if (topicRemainder(line, direct) !== "") return false;
  return true;
}

/** Words that are not a separate escalation topic. */
const ESCALATION_BOILERPLATE_RE =
  /\b(?:escalat\w*|hands?|offs?|handoffs?|to|on|the|a|an|for|of|and|or|when|in|doubt|triggers?|rather|than|guessing|owner|team|please|also|just|only|about|their|them|clients?|customers?|appointments?|bookings?|calls?|meetings?|slots?|existing|this|that|if|is|are|be|with|from|your|our|my|not|do|never)\b/g;

/** What would remain as a topic after handled-situation words are removed. */
function topicRemainder(text: string, direct: ReadonlySet<DirectSituation>): string {
  let next = text.toLowerCase();
  if (direct.has("reschedule")) next = next.replace(/\breschedul\w*/g, " ");
  if (direct.has("cancellation")) next = next.replace(/\bcancel\w*/g, " ");
  next = next.replace(ESCALATION_BOILERPLATE_RE, " ");
  return next.replace(/[^a-z]+/g, " ").trim();
}

/**
 * Escalation sentences that are not "escalate to X on Y" or "hand off to X: Y".
 * Handled-situation words come out. Another topic on the same sentence stays.
 * A booking-integrity line (believe the client, apologize, fix it) is left alone.
 */
function scrubUnrecognizedEscalation(line: string, direct: ReadonlySet<DirectSituation>): string {
  const lower = line.toLowerCase();
  if (!/\bescalat|\bhand off\b|\bhandoff\b/.test(lower)) return line;
  if (/\bbelieve\b|\bapolog|\bfix it\b|\bnever say\b|\bsend\b|\bcancel the\b/.test(lower)) return line;
  const mentionsHandled =
    (direct.has("reschedule") && /\breschedul/.test(lower)) ||
    (direct.has("cancellation") && /\bcancel/.test(lower));
  if (!mentionsHandled) return line;
  let next = line;
  if (direct.has("reschedule")) next = next.replace(/\breschedul\w*/gi, "");
  if (direct.has("cancellation")) next = next.replace(/\bcancel\w*/gi, "");
  next = next
    .replace(/\s+(?:and|or)\s+(to|the|a|an)\b/gi, " $1")
    .replace(/\s+(?:and|or)\s*(?=[.,]|$)/gi, "")
    .replace(/,(\s*,)+/g, ",")
    .replace(/,\s*(?=[.]|$)/g, "")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([,.])/g, "$1")
    .trim();
  // "Escalate to James Smith" is only a target. A later sentence on the same
  // bullet stays: "Escalate to James. Also confirm the address."
  const bulletMatch = next.match(/^\s*[-*•]\s*/);
  const bullet = bulletMatch === null ? "" : bulletMatch[0];
  const core = next.slice(bullet.length).trim();
  const sentences = core.split(/(?<=\.)\s+/).filter((part) => part.length > 0);
  const first = sentences[0] as string;
  if (first !== undefined && isOnlyHandoffTarget(first)) {
    const rest = sentences.slice(1).join(" ").trim();
    return rest.length > 0 ? `${bullet}${rest}` : "";
  }
  return next;
}

/** True when this one sentence is only "escalate/hand off to <who>". */
function isOnlyHandoffTarget(line: string): boolean {
  const sentence = line.replace(/\.\s*$/, "").trim();
  const match = sentence.match(/^(?:escalat\w*|hand off|handoff)\s+to\s+(.+)$/i);
  if (!match) return false;
  return !/\b(?:if|when|about|for|unless|because|while|who|that)\b/i.test(match[1]);
}

function rewriteListClause(
  list: string,
  direct: ReadonlySet<DirectSituation>
): { text: string | null; changed: boolean } {
  const items = list
    .split(",")
    .map((part) => part.trim().replace(/^or\s+/i, ""))
    .filter((part) => part.length > 0);
  const scrubbed = items.map((item) => scrubDirectWords(item, direct));
  if (scrubbed.every((item) => !item.changed)) return { text: list, changed: false };
  const kept = scrubbed
    .map((item) => item.text)
    .filter((item): item is string => item !== null && item.length > 0);
  if (kept.length === 0) return { text: null, changed: true };
  if (kept.length === 1) return { text: kept[0] as string, changed: true };
  const last = kept[kept.length - 1] as string;
  const head = kept.slice(0, -1).join(", ");
  const joinOr = /\bor\b/i.test(list);
  return { text: joinOr ? `${head}, or ${last}` : `${head}, ${last}`, changed: true };
}

function rewriteEscalationLists(line: string, direct: ReadonlySet<DirectSituation>): string {
  if (!/escalate to |hand off to /i.test(line)) return line;
  let next = line.replace(/escalate to ([^.\n]{1,80}?) on ([^.\n]+)/i, (full, _who: string, list: string) => {
    const filtered = rewriteListClause(list, direct);
    if (!filtered.changed) return full;
    if (!filtered.text) return "";
    const onAt = full.toLowerCase().indexOf(" on ");
    return `${full.slice(0, onAt + 4)}${filtered.text}`;
  });
  next = next.replace(/hand off to ([^:\n]{1,80}): ([^.\n]+)/i, (full, _who: string, list: string) => {
    const filtered = rewriteListClause(list, direct);
    if (!filtered.changed) return full;
    if (!filtered.text) return "";
    const colon = full.indexOf(":");
    return `${full.slice(0, colon + 1)} ${filtered.text}`;
  });
  return next.replace(/[ \t]{2,}/g, " ").replace(/\s+\./g, ".");
}

function rewriteWhenInDoubt(line: string): string {
  if (!/when in doubt/i.test(line)) return line;
  // Style notes ("when in doubt, keep it short") are not escalation lines.
  if (!/\bescalat|\bhand off\b|\bhandoff\b/i.test(line)) return line;
  return line.replace(
    /when in doubt,[^.\n]*\.?/i,
    "When in doubt on something the knowledge document does not already tell you to handle, hand off rather than guessing."
  );
}

/** "fix it or hand off to James" loses the handoff when this line is about a handled situation. */
function stripHandoffAlternative(line: string, direct: ReadonlySet<DirectSituation>): string {
  const lower = line.toLowerCase();
  const mentions =
    (direct.has("reschedule") && /\breschedul/.test(lower)) ||
    (direct.has("cancellation") && /\bcancel/.test(lower));
  if (!mentions) return line;
  return line.replace(/\s+or hand off to [^.\n]+/i, "");
}

function isBlankInstruction(line: string): boolean {
  const core = line
    .replace(/^\s*[-*•]\s*/, "")
    .replace(/escalation triggers:\s*/i, "")
    .trim();
  return core.length === 0 || /^[:.\s]+$/.test(core);
}

/**
 * One memory line with handled situations removed from its escalation
 * list. Null means the line should not enter the prompt. The original
 * string is returned when nothing conflicts.
 */
export function reconcileEscalationLine(
  line: string,
  direct: ReadonlySet<DirectSituation>
): string | null {
  if (direct.size === 0) return line;
  if (isEscalationOnlyOfDirect(line, direct)) return null;
  let next = rewriteEscalationLists(line, direct);
  if (next === line) next = scrubUnrecognizedEscalation(line, direct);
  next = rewriteWhenInDoubt(next);
  next = stripHandoffAlternative(next, direct);
  if (isBlankInstruction(next)) return null;
  return next;
}

/**
 * Memory text with escalation lines reconciled against the authority.
 * The stored document is not modified here.
 */
export function reconcileEscalationMemory(memoryMd: string, authority: string): string {
  const direct = directHandlingSituations(authority);
  if (direct.size === 0 || !memoryMd) return memoryMd;
  const kept: string[] = [];
  let changed = false;
  for (const line of memoryMd.split("\n")) {
    const next = reconcileEscalationLine(line, direct);
    if (next === null) {
      changed = true;
      continue;
    }
    if (next !== line) changed = true;
    kept.push(next);
  }
  if (!changed) return memoryMd;
  return kept.join("\n");
}

/**
 * Per-turn instruction for a customer who may ask to move a booking.
 * Null when the authority does not handle reschedules or cancellations.
 * The booking's own reschedule link wins. Otherwise the model uses the
 * scheduling link the knowledge document names.
 */
export function directHandlingTurnLine(args: {
  identityMd: string;
  specificInstruction?: string;
  rescheduleUrl?: string | null;
  /** When set, the line names only situations this text actually asks about. */
  inboundText?: string;
}): string | null {
  const authority = [args.identityMd, args.specificInstruction ?? ""]
    .filter((part) => part.trim())
    .join("\n\n");
  const direct = directHandlingSituations(authority);
  const asked = args.inboundText === undefined ? null : situationsAsked(args.inboundText);
  const applicable = new Set(
    [...direct].filter((situation) => asked === null || asked.has(situation))
  );
  if (!applicable.has("reschedule") && !applicable.has("cancellation")) return null;
  const named = [
    applicable.has("reschedule") ? "reschedules" : "",
    applicable.has("cancellation") ? "cancellations" : ""
  ]
    .filter((part) => part.length > 0)
    .join(" and ");
  const url = (args.rescheduleUrl ?? "").trim();
  const hasBookingLink = applicable.has("reschedule") && /^https?:\/\//i.test(url);
  const linkSentence = hasBookingLink
    ? `This booking's reschedule link is ${url}. Send that exact link in the same reply. A reschedule link lets them pick the new time and updates this booking.`
    : "No per-booking reschedule link is listed. Send the scheduling link the knowledge document names for this situation, in the same reply. That scheduling link starts a new booking. It does not by itself move an existing one.";
  // A reschedule that is also a dispute, a price question, or an upset
  // client still gets the link, and the owner still gets told.
  const mixedEscalation =
    typeof args.inboundText === "string" && inboundAlsoNeedsEscalation(args.inboundText);
  const handoffSentence = mixedEscalation
    ? `This message also raises a dispute, a pricing question, or an upset or confused client. Handle ${named} in this same reply, and also call notify_team for that other part. Do not wait for them to name a new time before sending the link. The reasoning handoff flag is true.`
    : `Do not call notify_team for ${named}. Do not say you will ask the owner or the team. Do not wait for them to name a new time before sending the link. This turn is fully handled, so the reasoning handoff flag is false.`;
  return [
    `Handling precedence: the knowledge document or a specific instruction handles ${named} directly. That wins over any memory line that says to escalate ${named}, including a generic when-in-doubt handoff.`,
    `If this person asks about ${named}, reply in one message: a friendly acknowledgement that uses their first name, a thanks for letting you know, and one link. Use the first name on this reply even when other rules say most texts need no name.`,
    linkSentence,
    handoffSentence,
    "Still escalate disputes, pricing questions, and an upset or confused client."
  ].join(" ");
}

/** True when the same text also needs an owner, even if a booking change is handled. */
function inboundAlsoNeedsEscalation(text: string): boolean {
  const lower = text.toLowerCase();
  if (OWNER_TOPIC_RE.test(lower)) return true;
  // A request to reach a person, or a legal threat, is not fully handled.
  return /\b(?:speak|talk) to\b|\bsue\b|\blawsuit\b|\blawyer\b|\blegal action\b/.test(lower);
}

// "reschedule" and "rescheduling" are requests. "rescheduled" is past tense.
const LIVE_RESCHEDULE_RE = /\breschedule\b|\brescheduling\b/;
// One booking adjective is allowed ("a booked call"). Arbitrary words are
// not, so "cannot make the payment for my appointment" stays a payment issue.
const BOOKING_ADJECTIVE = "booked|scheduled|existing|upcoming|current|confirmed";
const MOVE_BOOKING_RE = new RegExp(
  `\\bmove it\\b|\\bmove (?:my|the|our|this|a|an) (?:(?:${BOOKING_ADJECTIVE}) )?(?:appointment|booking|call|meeting)\\b`
);
const CANNOT_MAKE_RE = new RegExp(
  `\\b(?:can(?:not|'t)|won'?t|not going to) make (?:it(?!\\s+(?:work|happen|up|out|through|right|count|official|big)\\b)|(?:(?:the|my|our|this|a|an) )?(?:(?:${BOOKING_ADJECTIVE}) )?(?:appointment|booking|call|meeting))\\b`
);
const CANCEL_BOOKING_RE = new RegExp(
  `\\bcancel\\w*\\s+(?:(?:my|the|our|this|a|an|tomorrow'?s)\\s+)?(?:(?:${BOOKING_ADJECTIVE})\\s+)?(?:appointment|booking|call|meeting)\\b`
);
const ASK_TO_CANCEL_RE = /\b(?:need to|want to|have to|please|can you|could you|i'd like to) cancel\b/;
const CANCEL_SERVICE_RE =
  /\bcancel\w*\s+(?:the |my |our )?(?:service|account|subscription|plan|membership)\b/;

/** True when this inbound text is asking to move or drop a booking. */
function situationsAsked(text: string): Set<DirectSituation> {
  const lower = text.toLowerCase();
  const asked = new Set<DirectSituation>();
  // Past tense ("I already rescheduled") is not a new reschedule ask.
  if (LIVE_RESCHEDULE_RE.test(lower) || MOVE_BOOKING_RE.test(lower) || CANNOT_MAKE_RE.test(lower)) {
    asked.add("reschedule");
  }
  if (CANCEL_BOOKING_RE.test(lower) || (ASK_TO_CANCEL_RE.test(lower) && !CANCEL_SERVICE_RE.test(lower))) {
    asked.add("cancellation");
  }
  return asked;
}

export function inboundAsksToChangeBooking(text: string): boolean {
  const lower = text.toLowerCase();
  if (/\b(?:reschedule|cancellation) policy\b/.test(lower)) return false;
  const asksAgain =
    /\b(?:need to|want to|have to|please|can we|can i|could we|could i|i'd like|let me|let's|lets)\b/.test(
      lower
    );
  // Status questions only. A later "can we reschedule" still counts.
  if (
    /\b(?:did|was) (?:my|the) (?:reschedule|cancellation|cancel)\b/.test(lower) ||
    (/\bgo through\b/.test(lower) && /\b(?:reschedul|cancel)/.test(lower) && !asksAgain) ||
    (/\balready (?:rescheduled|canceled|cancelled)\b/.test(lower) && !asksAgain)
  ) {
    return false;
  }
  if (LIVE_RESCHEDULE_RE.test(lower)) return true;
  if (MOVE_BOOKING_RE.test(lower)) return true;
  if (CANNOT_MAKE_RE.test(lower)) return true;
  if (CANCEL_BOOKING_RE.test(lower)) return true;
  if (ASK_TO_CANCEL_RE.test(lower)) return !CANCEL_SERVICE_RE.test(lower);
  return false;
}

/**
 * The knowledge document forbids swapping a booking URL for a short link.
 * The SMS worker then leaves calendly.com intact on that reply.
 */
export function schedulingLinksStayRaw(authority: string): boolean {
  const text = authority.toLowerCase();
  return (
    /never send a [^.\n]{0,60}short link/.test(text) ||
    /always send the full calendly\.com/.test(text) ||
    /links must be the real calendly/.test(text)
  );
}

/**
 * Memory text safe to put in a prompt next to the knowledge document.
 * Conflicting escalation lines are reconciled first, then conflicting
 * price bullets and prose lines are omitted. `specificInstruction` is
 * soul.md or any other tenant instruction that says how to handle one
 * situation. The stored document is not modified here.
 */
export function memoryForPrompt(
  identityMd: string,
  memoryMd: string,
  specificInstruction = ""
): string {
  const authority = [identityMd, specificInstruction].filter((part) => part.trim()).join("\n\n");
  const reconciled = authority.trim() ? reconcileEscalationMemory(memoryMd, authority) : memoryMd;
  if (!identityMd.trim()) return reconciled;
  const stripped = stripConflictingBullets(reconciled, identityMd).kept;
  const lines = stripped.split("\n").filter((line) => {
    if (!line.trim()) return true;
    if (/^\s*[-*•]\s+/.test(line) || /^\s*#{1,6}\s+/.test(line) || /^---\s*$/.test(line.trim())) {
      return true;
    }
    return !textConflictsWithAuthority(line, identityMd);
  });
  return lines.join("\n");
}

function alignPrices(sentence: string, identity: string): string {
  const auth = moneySlots(identity);
  return sentence.replace(MONEY_RE, (full, low: string, high: string | undefined, unit: string) => {
    const slot = slotFor(unit);
    const mine = high ? `${normAmount(low)}-${normAmount(high)}` : normAmount(low);
    const allowed = auth.all[slot];
    // Several allowed figures: a second real price (an add-on, a tier) must
    // stay. A figure in none of them is left for the conflict check, which
    // replaces the sentence instead of guessing which allowed price was meant.
    if (allowed.length !== 1 || allowed[0] === mine) return full;
    const word = slot === "week" ? "week" : slot === "day" ? "day" : "month";
    return `$${allowed[0]} a ${word}`;
  });
}

function sentenceBreaksBan(sentence: string, claims: PolicyClaims): boolean {
  if (assertsBanned(sentence, claims.banned)) return true;
  if (claims.metaMinimum === "none" && policyClaims(sentence).metaMinimum === "required") return true;
  return false;
}

/** One safe sentence drawn only from the knowledge document. */
export function safePricingSentence(identityMd: string): string {
  const claims = policyClaims(identityMd);
  const parts: string[] = [];
  if (claims.money.week) parts.push(`Management is $${claims.money.week} a week.`);
  if (claims.metaMinimum === "none") {
    const day = claims.money.day
      ? ` About $${claims.money.day} a day is a recommendation, not a rule.`
      : "";
    parts.push(`Meta has no minimum.${day}`);
  } else if (claims.money.day) {
    parts.push(`A sensible daily budget is about $${claims.money.day}.`);
  }
  if (parts.length === 0) return "I'll stay with the pricing in the knowledge document.";
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

/**
 * Rewrite a lead reply that states a price or a banned phrase the knowledge
 * document contradicts. Returns the original string when nothing conflicts.
 */
export function guardLeadPricingReply(reply: string, identityMd: string): string {
  const identity = identityMd.trim();
  const original = reply.trim();
  if (!identity || !original) return reply;
  const claims = policyClaims(identity);
  if (
    !claims.money.week &&
    !claims.money.day &&
    !claims.money.month &&
    !claims.metaMinimum &&
    claims.banned.length === 0
  ) {
    return reply;
  }
  const safe = safePricingSentence(identity);
  let safeUsed = false;
  const parts: string[] = [];
  for (const sentence of original.split(/(?<=[.!?])\s+/)) {
    const trimmed = sentence.trim();
    const priced = alignPrices(trimmed, identity);
    if (sentenceBreaksBan(priced, claims) || textConflictsWithAuthority(priced, identity)) {
      if (!safeUsed) {
        parts.push(safe);
        safeUsed = true;
      }
      continue;
    }
    parts.push(priced);
  }
  const next = parts.join(" ").trim();
  return next === original ? reply : next;
}
