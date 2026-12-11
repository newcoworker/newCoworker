/**
 * The booking tool may only write a slot that was offered in this
 * conversation and that the caller actually confirmed.
 *
 * Voice nightly 43735803185: the model was offered 10:00Z, 13:00Z, and
 * 15:00Z, the caller confirmed 10:00Z, and calendar_book_appointment
 * wrote 13:00Z. Prompts already forbid that. This module is the server
 * check. A mismatch returns a tool error and the provider is never called.
 *
 * Call state is an ordered event log. An offer replaces the bookable set.
 * A caller turn picks at most one slot from the set that is current when
 * they speak. A turn that arrives before any offer is applied to the next
 * offer, so "book 10:00" followed by find-slots still confirms 10:00.
 * A later offer keeps that confirmation only when the same instant is
 * still in the new set. That is the re-offer path: the failed time drops
 * out, and a new "1pm works" becomes the choice.
 */

import { schedulingTurnIsBlocked } from "../../../supabase/functions/_shared/conversation_guards";

export type OfferedSlot = {
  id: string;
  startIso: string;
  endIso: string;
};

export type SlotReplayEvent =
  | {
      kind: "offer";
      order: number;
      at: string;
      timezone?: string;
      slots: OfferedSlot[];
    }
  | {
      kind: "caller" | "assistant";
      order: number;
      at: string;
      text: string;
    };

export type SlotBookRequest = {
  slotId?: string | null;
  startIso: string;
};

export type SlotChoiceData = {
  confirmedSlotId: string | null;
  confirmedStartIso: string | null;
  offered: Array<{ id: string; startIso: string }>;
};

export type SlotBookDecision =
  | { allow: true; reason: "no_offers" }
  | { allow: true; reason: "confirmed"; slot: OfferedSlot }
  | {
      allow: false;
      detail: "slot_not_confirmed";
      message: string;
      data: SlotChoiceData;
    };

const ZONE_PATTERNS: Array<{ re: RegExp; tz: string }> = [
  { re: /\b(?:pst|pdt|pt|pacific(?:\s+time)?|america\/los_angeles)\b/i, tz: "America/Los_Angeles" },
  { re: /\b(?:est|edt|et|eastern(?:\s+time)?|america\/new_york)\b/i, tz: "America/New_York" },
  { re: /\b(?:cst|cdt|ct|central(?:\s+time)?|america\/chicago)\b/i, tz: "America/Chicago" },
  { re: /\b(?:mst|mdt|mt|mountain(?:\s+time)?|america\/denver)\b/i, tz: "America/Denver" },
  { re: /\bamerica\/phoenix\b/i, tz: "America/Phoenix" },
  { re: /\b(?:hkt|hong\s*kong|asia\/hong_kong)\b/i, tz: "Asia/Hong_Kong" },
  { re: /\b(?:utc|gmt)\b/i, tz: "UTC" }
];

const BARE_ACCEPT_RE =
  /^(?:yes|yeah|yep|yup|si|sí|sure|ok|okay|perfect|great|absolutely|definitely|that works|that one|sounds good|book it|please book it|lets book it|let's book it|go ahead|do it)(?:[.!])?$/i;

const BARE_ACCEPT_YES_RE =
  /^(?:yes|yeah|yep|yup|sure|ok|okay)(?:[, ]+(?:please|book it|that works|that one|do it|go ahead))+[.!]?$/i;

const ORDINAL_RULES: Array<{ re: RegExp; index: number | "last" }> = [
  { re: /\b(?:first|1st|primero|primera)\b|\b(?:option|number|slot|choice)\s*#?\s*1\b/i, index: 0 },
  { re: /\b(?:second|2nd|segundo|segunda)\b|\b(?:option|number|slot|choice)\s*#?\s*2\b/i, index: 1 },
  { re: /\b(?:third|3rd|tercero|tercera)\b|\b(?:option|number|slot|choice)\s*#?\s*3\b/i, index: 2 },
  { re: /\b(?:fourth|4th)\b|\b(?:option|number|slot|choice)\s*#?\s*4\b/i, index: 3 },
  {
    re: /\b(?:the\s+)?(?:last|últim[oa]|ultim[oa])(?:\s+one)?\b(?!\s+(?:week|time|night|month|year|call|minute|hour|day|place))/i,
    index: "last"
  }
];

const NEGATIVE_BEFORE_RE =
  /\b(?:not|no|isn'?t|is not|doesn'?t|does not|won'?t|will not|can'?t|cannot)\b/i;

const NEGATIVE_AFTER_RE =
  /\b(?:doesn'?t|does not|won'?t|will not|isn'?t|is not)\s+(?:work|open|good|available)\b/i;

function sameSlotInstant(a: string, b: string): boolean {
  const left = Date.parse(a);
  const right = Date.parse(b);
  return Number.isFinite(left) && left === right;
}

export function stampOfferedSlots(
  slots: Array<{ startIso: string; endIso: string }>,
  prior: OfferedSlot[] = []
): OfferedSlot[] {
  let next = 1;
  for (const slot of prior) {
    const match = /^s(\d+)$/.exec(slot.id);
    if (match) next = Math.max(next, Number(match[1]) + 1);
  }
  const used = new Set<string>();
  const stamped: OfferedSlot[] = [];
  for (const slot of slots) {
    const prev = prior.find(
      (candidate) => !used.has(candidate.id) && sameSlotInstant(candidate.startIso, slot.startIso)
    );
    if (prev) {
      used.add(prev.id);
      stamped.push({ id: prev.id, startIso: slot.startIso, endIso: slot.endIso });
      continue;
    }
    const id = `s${next++}`;
    used.add(id);
    stamped.push({ id, startIso: slot.startIso, endIso: slot.endIso });
  }
  return stamped;
}

type SlotCarrier = { ok: boolean; data?: unknown };

/** Copy find-slots results and add a stable id on every slot. */
export function attachOfferedSlotIds<T extends SlotCarrier>(result: T, prior: OfferedSlot[] = []): T {
  if (!result.ok || !result.data || typeof result.data !== "object") return result;
  const data = result.data as { slots?: unknown };
  if (!Array.isArray(data.slots)) return result;
  const raw: Array<{ startIso: string; endIso: string; source: Record<string, unknown> }> = [];
  for (const slot of data.slots) {
    if (!slot || typeof slot !== "object") continue;
    const row = slot as { startIso?: unknown; endIso?: unknown };
    if (typeof row.startIso !== "string" || typeof row.endIso !== "string") continue;
    raw.push({ startIso: row.startIso, endIso: row.endIso, source: slot as Record<string, unknown> });
  }
  if (raw.length === 0) return result;
  const stamped = stampOfferedSlots(raw, prior);
  const slots = stamped.map((slot, index) => ({
    ...raw[index].source,
    id: slot.id,
    startIso: slot.startIso,
    endIso: slot.endIso
  }));
  return { ...result, data: { ...(result.data as Record<string, unknown>), slots } };
}

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function zoneFromText(text: string): string | null {
  for (const pattern of ZONE_PATTERNS) {
    if (pattern.re.test(text)) return pattern.tz;
  }
  return null;
}

type Wall = { hour: number; minute: number; weekday: string; day: string; month: string; year: string };

function wallClock(iso: string, timeZone: string): Wall | null {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
    hourCycle: "h23",
    weekday: "long",
    day: "numeric",
    month: "numeric",
    year: "numeric"
  }).formatToParts(date);
  const read = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)!.value;
  return {
    hour: Number(read("hour")),
    minute: Number(read("minute")),
    weekday: read("weekday").toLowerCase(),
    day: read("day"),
    month: read("month"),
    year: read("year")
  };
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function hour12(hour24: number): { hour: number; suffix: "am" | "pm" } {
  const suffix = hour24 >= 12 ? "pm" : "am";
  const hour = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return { hour, suffix };
}

function needlesFor(wall: Wall): string[] {
  const mm = pad2(wall.minute);
  const h24 = String(wall.hour);
  const h24p = pad2(wall.hour);
  const { hour, suffix } = hour12(wall.hour);
  const out = [`${h24}:${mm}`, `${h24p}:${mm}`];
  if (wall.minute === 0) {
    out.push(`${hour} ${suffix}`, `${hour}${suffix}`, `${hour}:00 ${suffix}`, `${hour}:00${suffix}`);
  } else {
    out.push(`${hour}:${mm} ${suffix}`, `${hour}:${mm}${suffix}`);
  }
  return [...new Set(out)];
}

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

type SpokenClock = { hour: number; minute: number; ambiguous: boolean; index: number; length: number };

const WORD_HOUR: Array<[RegExp, number]> = [
  [/\b(?:twelve|doce)\b/gi, 12],
  [/\b(?:eleven|once)\b/gi, 11],
  [/\b(?:ten|diez)\b/gi, 10],
  [/\b(?:nine|nueve)\b/gi, 9],
  [/\b(?:eight|ocho)\b/gi, 8],
  [/\b(?:seven|siete)\b/gi, 7],
  [/\b(?:six|seis)\b/gi, 6],
  [/\b(?:five|cinco)\b/gi, 5],
  [/\b(?:four|cuatro)\b/gi, 4],
  [/\b(?:three|tres)\b/gi, 3],
  [/\b(?:two|dos)\b/gi, 2],
  [/\b(?:one|una|uno)\b/gi, 1]
];

function wordClockCue(text: string, start: number, end: number): boolean {
  const before = text.slice(Math.max(0, start - 16), start);
  const after = text.slice(end, end + 24);
  return (
    /\b(?:a las|las|at)\s*$/i.test(before) ||
    /^\s*(?:works|work|o'clock|oclock|en punto|thirty|treinta|y media|y cuarto|fifteen|quince)\b/i.test(after)
  );
}

function minuteAfterWord(text: string, end: number): number {
  const after = text.slice(end, end + 24);
  if (/^\s+(?:thirty|treinta|y media)\b/i.test(after)) return 30;
  if (/^\s+(?:fifteen|quince|y cuarto)\b/i.test(after)) return 15;
  const digits = /^\s+([0-5]\d)\b/.exec(after);
  if (!digits) return 0;
  return Number(digits[1]);
}

/** Spoken and bare clocks. "10:00" without am/pm is both 10:00 and 22:00. */
function spokenClocks(text: string): SpokenClock[] {
  const out: SpokenClock[] = [];
  const taken: Array<[number, number]> = [];
  const claim = (start: number, end: number) => {
    if (taken.some(([a, b]) => start < b && end > a)) return false;
    taken.push([start, end]);
    return true;
  };
  for (const match of text.matchAll(/\b(\d{1,2}):([0-5]\d)\b/g)) {
    const index = match.index as number;
    if (text[index - 1] === "-") continue;
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (hour > 23) continue;
    const ampm = new RegExp(`^\\s*(a\\.?m\\.?|p\\.?m\\.?)(?!\\w)`, "i").exec(text.slice(index + match[0].length));
    const ambiguous = !ampm && hour >= 1 && hour <= 12;
    const hour24 = ampm ? toHour(hour, ampm[1]) : hour;
    if (hour24 === null) continue;
    claim(index, index + match[0].length);
    out.push({
      hour: ambiguous ? hour : hour24,
      minute,
      ambiguous,
      index,
      length: match[0].length
    });
  }
  for (const match of text.matchAll(/\b(\d{1,2})\s+works\b/gi)) {
    const index = match.index as number;
    const hour = Number(match[1]);
    if (hour < 1 || hour > 12) continue;
    if (!claim(index, index + match[0].length)) continue;
    out.push({ hour, minute: 0, ambiguous: true, index, length: match[0].length });
  }
  for (const [re, hour] of WORD_HOUR) {
    re.lastIndex = 0;
    for (const match of text.matchAll(re)) {
      const index = match.index as number;
      const end = index + match[0].length;
      if (!wordClockCue(text, index, end)) continue;
      claim(index, end);
      out.push({
        hour,
        minute: minuteAfterWord(text, end),
        ambiguous: true,
        index,
        length: match[0].length
      });
    }
  }
  return out;
}

function toHour(hour: number, ampm: string): number | null {
  const mark = ampm.toLowerCase().replace(/\./g, "");
  if (hour < 1 || hour > 12) return null;
  if (mark === "am") return hour === 12 ? 0 : hour;
  return hour === 12 ? 12 : hour + 12;
}

function clockFits(clock: SpokenClock, wall: Wall): boolean {
  if (wall.minute !== clock.minute) return false;
  if (!clock.ambiguous) return wall.hour === clock.hour;
  if (clock.hour === 12) return wall.hour === 0 || wall.hour === 12;
  return wall.hour === clock.hour || wall.hour === clock.hour + 12;
}

function needleIndex(text: string, needle: string): number {
  const re = new RegExp(`(?<![\\d:])${escapeRe(needle)}(?![\\d:])`, "i");
  const match = re.exec(text);
  return match?.index ?? -1;
}

function needleNegated(text: string, index: number, needle: string): boolean {
  // Only the words touching this clock. A comma starts a new choice
  // ("not 10:00, 1 pm works"), so the earlier "not" must not spill over.
  const before = text.slice(Math.max(0, index - 16), index);
  const parts = before.split(/[,.]/);
  const clause = parts[parts.length - 1];
  if (NEGATIVE_BEFORE_RE.test(clause)) return true;
  const after = text.slice(index + needle.length, index + needle.length + 24);
  return NEGATIVE_AFTER_RE.test(after);
}

function normalizeUtterance(text: string): string {
  return text
    .toLowerCase()
    .replace(/a\.m\./g, "am")
    .replace(/p\.m\./g, "pm")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * A question is not a choice. Transcription often drops the question mark,
 * so a turn that opens with a question word ("is 10:00 available") is one
 * too. "do it" stays an acceptance.
 */
function isQuestion(text: string): boolean {
  if (text.endsWith("?")) return true;
  return /^(?:is|are|can|could|would|will|does|did|what|which|when|where|how|why|es|esta|está|hay|puede|pueden|cual|cuál|cuando|cuándo|como|cómo)\b|^(?:do)\s+(?!it\b)/i.test(
    text
  );
}

function bareAccept(text: string): boolean {
  return BARE_ACCEPT_RE.test(text) || BARE_ACCEPT_YES_RE.test(text);
}

function ordinalIndex(text: string, count: number): number | null | "ambiguous" {
  const hits: number[] = [];
  for (const rule of ORDINAL_RULES) {
    if (!rule.re.test(text)) continue;
    const index = rule.index === "last" ? count - 1 : rule.index;
    if (index >= 0 && index < count && !hits.includes(index)) hits.push(index);
  }
  if (hits.length === 0) return null;
  if (hits.length > 1) return "ambiguous";
  return hits[0];
}

function ymdKey(wall: Wall): string {
  return `${wall.year}-${wall.month}-${wall.day}`;
}

function narrowByDay(
  slots: OfferedSlot[],
  text: string,
  timeZone: string,
  now: Date
): OfferedSlot[] {
  const weekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
  const named = weekdays.filter((day) => new RegExp(`\\b${day}\\b`, "i").test(text));
  let pool = slots;
  if (named.length === 1) {
    const byWeekday = pool.filter(
      (slot) => (wallClock(slot.startIso, timeZone) as Wall).weekday === named[0]
    );
    if (byWeekday.length > 0) pool = byWeekday;
  }
  const today = wallClock(now.toISOString(), timeZone) as Wall;
  if (/\btomorrow\b/i.test(text)) {
    const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    const tomorrowKey = wallClock(tomorrow.toISOString(), timeZone) as Wall;
    const byDay = pool.filter((slot) => ymdKey(wallClock(slot.startIso, timeZone) as Wall) === ymdKey(tomorrowKey));
    if (byDay.length > 0) pool = byDay;
  } else if (/\btoday\b/i.test(text)) {
    const byDay = pool.filter((slot) => ymdKey(wallClock(slot.startIso, timeZone) as Wall) === ymdKey(today));
    if (byDay.length > 0) pool = byDay;
  }
  return pool;
}

type TurnMatch =
  | { kind: "one"; slot: OfferedSlot }
  | { kind: "none"; negatedIds: string[] }
  | { kind: "ambiguous" };

function pushId(list: OfferedSlot[], slot: OfferedSlot): void {
  list.push(slot);
}

function matchCallerTurn(
  offers: OfferedSlot[],
  text: string,
  timeZone: string,
  now: Date,
  carriedDayText = ""
): TurnMatch {
  const normalized = normalizeUtterance(text);
  if (isQuestion(normalized)) return { kind: "none", negatedIds: [] };
  // Confused, filler, or non-Latin speech is not a choice, even when a
  // clock word survived the transcript.
  if (schedulingTurnIsBlocked(normalized)) return { kind: "none", negatedIds: [] };
  const zone = zoneFromText(normalized) ?? timeZone;
  const positives: OfferedSlot[] = [];
  const negatedIds: string[] = [];
  let sawClock = false;
  const clocks = spokenClocks(normalized);
  for (const slot of offers) {
    const wall = wallClock(slot.startIso, zone);
    if (!wall) continue;
    let positive = false;
    let negative = false;
    for (const needle of needlesFor(wall)) {
      const index = needleIndex(normalized, needle);
      if (index < 0) continue;
      // "12:00 a.m." is midnight. The bare "12:00" needle must not also
      // count as noon when am or pm is written right after it.
      if (!/(?:am|pm)/.test(needle) && /^\s*(?:a\.?m\.?|p\.?m\.?)(?!\w)/i.test(normalized.slice(index + needle.length))) {
        continue;
      }
      sawClock = true;
      if (needleNegated(normalized, index, needle)) negative = true;
      else positive = true;
    }
    for (const clock of clocks) {
      if (!clockFits(clock, wall)) continue;
      sawClock = true;
      const word = normalized.slice(clock.index, clock.index + clock.length);
      if (needleNegated(normalized, clock.index, word)) negative = true;
      else positive = true;
    }
    if (positive && !negative) pushId(positives, slot);
    else if (negative && !positive) negatedIds.push(slot.id);
  }
  const dayText = /\b(?:today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i.test(
    normalized
  )
    ? normalized
    : `${normalized} ${carriedDayText}`;
  let clockHits = positives;
  if (clockHits.length > 1) {
    clockHits = narrowByDay(clockHits, dayText, zone, now);
  }
  const ordinal = ordinalIndex(normalized, offers.length);
  if (ordinal === "ambiguous") return { kind: "ambiguous" };
  if (clockHits.length > 1) return { kind: "ambiguous" };
  if (clockHits.length === 1) {
    if (ordinal !== null && offers[ordinal]?.id !== clockHits[0].id) return { kind: "ambiguous" };
    return { kind: "one", slot: clockHits[0] };
  }
  if (sawClock) return { kind: "none", negatedIds };
  if (ordinal !== null) return { kind: "one", slot: offers[ordinal] };
  if (offers.length === 1 && bareAccept(normalized)) return { kind: "one", slot: offers[0] };
  return { kind: "none", negatedIds };
}

function choiceData(offers: OfferedSlot[], confirmed: OfferedSlot | null): SlotChoiceData {
  return {
    confirmedSlotId: confirmed?.id ?? null,
    confirmedStartIso: confirmed?.startIso ?? null,
    offered: offers.slice(0, 6).map((slot) => ({ id: slot.id, startIso: slot.startIso }))
  };
}

function deny(message: string, offers: OfferedSlot[], confirmed: OfferedSlot | null): SlotBookDecision {
  return { allow: false, detail: "slot_not_confirmed", message, data: choiceData(offers, confirmed) };
}

function dayWord(text: string): string {
  const match = text.match(
    /\b(today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i
  );
  return match ? match[1].toLowerCase() : "";
}

function readbackSlot(
  assistant: string,
  offers: OfferedSlot[],
  timeZone: string,
  now: Date
): OfferedSlot | null {
  if (!assistant.trim() || offers.length === 0) return null;
  const match = matchCallerTurn(offers, assistant.replace(/\?+\s*$/, "."), timeZone, now);
  return match.kind === "one" ? match.slot : null;
}

function applyTurn(
  offers: OfferedSlot[],
  confirmed: OfferedSlot | null,
  text: string,
  timeZone: string,
  now: Date,
  carriedDay: string,
  assistant: string
): OfferedSlot | null {
  const match = matchCallerTurn(offers, text, timeZone, now, carriedDay);
  if (match.kind === "one") return match.slot;
  if (match.kind === "ambiguous") return confirmed;
  if (
    match.kind === "none" &&
    match.negatedIds.length === 0 &&
    bareAccept(normalizeUtterance(text)) &&
    offers.length > 1
  ) {
    const readback = readbackSlot(assistant, offers, timeZone, now);
    if (readback) return readback;
  }
  if (confirmed && match.negatedIds.includes(confirmed.id)) return null;
  return confirmed;
}

/**
 * Replay the conversation and decide whether this book call is the
 * confirmed slot. `no_offers` means the log has no find-slots result:
 * SMS treats that as "nothing recorded yet" and allows the book, voice
 * treats a present-but-empty log as a refusal. Callers choose.
 */
export function decideBookedSlot(
  events: SlotReplayEvent[],
  request: SlotBookRequest,
  now: Date = new Date()
): SlotBookDecision {
  const rank = (event: SlotReplayEvent) => event.order * 2 + (event.kind === "offer" ? 1 : 0);
  const ordered = [...events].sort((a, b) => rank(a) - rank(b));
  let offers: OfferedSlot[] = [];
  let timeZone = "UTC";
  let confirmed: OfferedSlot | null = null;
  let unmatchedCaller: { text: string; at: Date } | null = null;
  let carriedDay = "";
  let assistant = "";

  for (const event of ordered) {
    if (event.kind === "assistant") {
      if (event.text.trim()) assistant = event.text;
      continue;
    }
    if (event.kind === "offer") {
      if (event.slots.length === 0) continue;
      if (event.timezone && isValidTimeZone(event.timezone)) timeZone = event.timezone;
      offers = event.slots;
      const held: OfferedSlot | null = confirmed;
      let nextConfirmed: OfferedSlot | null = null;
      if (held) {
        for (const slot of offers) {
          if (sameSlotInstant(slot.startIso, held.startIso)) {
            nextConfirmed = slot;
            break;
          }
        }
      }
      confirmed = nextConfirmed;
      if (unmatchedCaller) {
        confirmed = applyTurn(
          offers,
          confirmed,
          unmatchedCaller.text,
          timeZone,
          unmatchedCaller.at,
          carriedDay,
          assistant
        );
        unmatchedCaller = null;
      }
      continue;
    }
    const text = event.text.trim();
    if (!text) continue;
    const day = dayWord(text);
    if (day) carriedDay = day;
    const spokenAt = Date.parse(event.at);
    const turnNow = Number.isFinite(spokenAt) ? new Date(spokenAt) : now;
    if (offers.length === 0) {
      unmatchedCaller = { text, at: turnNow };
      continue;
    }
    confirmed = applyTurn(offers, confirmed, text, timeZone, turnNow, carriedDay, assistant);
    unmatchedCaller = null;
  }

  if (offers.length === 0) return { allow: true, reason: "no_offers" };

  const byId = request.slotId ? offers.find((slot) => slot.id === request.slotId) : undefined;
  const byStart = offers.find((slot) => sameSlotInstant(slot.startIso, request.startIso));
  if (request.slotId && !byId) {
    // The id names no slot in the current offer. Its start is no longer
    // offered, or it was never offered: either way the call does not name
    // a current slot by id, so the offered start alone must not carry it.
    return deny(
      `Slot ${request.slotId} is not offered now, so nothing was booked. ` +
        "A slot id from an earlier search can point at a different time. " +
        "Book only a slotId from the slots just offered, or that slot's exact startIso.",
      offers,
      confirmed
    );
  }
  if (request.slotId && !byStart) {
    return deny(
      "slotId was sent with a start that is not offered now, so nothing was booked. " +
        "A slot id from an earlier search can point at a different time. " +
        "Book a startIso from the slots just offered.",
      offers,
      confirmed
    );
  }
  if (request.slotId && byId && byStart && byId.id !== byStart.id) {
    return deny(
      "slotId and startIso point at two different offered times, so nothing was booked. " +
        "Book only the slot the caller confirmed.",
      offers,
      confirmed
    );
  }
  const requested = byId ?? byStart ?? null;
  if (!requested) {
    const list = offers
      .slice(0, 6)
      .map((slot) => `${slot.id} at ${slot.startIso}`)
      .join(", ");
    return deny(
      "That start was not one of the slots offered in this conversation, so nothing was booked. " +
        `Offered slots: ${list}. Ask the caller to confirm one of those, then call ` +
        "calendar_book_appointment with that slotId or that exact startIso.",
      offers,
      confirmed
    );
  }
  if (!confirmed || !sameSlotInstant(confirmed.startIso, requested.startIso)) {
    if (!confirmed) {
      return deny(
        "No offered time has been confirmed by the caller yet, so nothing was booked. " +
          "Ask which one offered time they want, wait until they name that one time, then book only that slot.",
        offers,
        null
      );
    }
    return deny(
      `The caller confirmed a different time, so nothing was booked. Book slot ${confirmed.id} ` +
        `at ${confirmed.startIso} (pass that slotId or that exact startIso). Do not book a different slot. ` +
        "If they want another time, ask them to confirm that time first.",
      offers,
      confirmed
    );
  }
  return { allow: true, reason: "confirmed", slot: requested };
}

/** Voice sends a log on every book. An empty log is a refusal, not a legacy call. */
export function decideVoiceBookingSlot(
  events: SlotReplayEvent[],
  request: SlotBookRequest,
  now: Date = new Date()
): SlotBookDecision {
  const decision = decideBookedSlot(events, request, now);
  if (decision.allow && decision.reason === "no_offers") {
    return deny(
      "No slots have been offered on this call, so nothing was booked. Call calendar_find_slots, " +
        "offer those times, and book only the one the caller confirms.",
      [],
      null
    );
  }
  return decision;
}

export function parseSlotChoice(
  raw: unknown
): { absent: true } | { absent: false; events: SlotReplayEvent[] } | { invalid: true } {
  if (raw === undefined || raw === null) return { absent: true };
  if (typeof raw !== "object" || Array.isArray(raw)) return { invalid: true };
  const events = (raw as { events?: unknown }).events;
  if (!Array.isArray(events)) return { invalid: true };
  const parsed: SlotReplayEvent[] = [];
  for (const event of events.slice(0, 80)) {
    if (!event || typeof event !== "object") continue;
    const row = event as { kind?: unknown; order?: unknown; at?: unknown; timezone?: unknown; text?: unknown; slots?: unknown };
    if (typeof row.order !== "number" || !Number.isFinite(row.order)) continue;
    if (typeof row.at !== "string") continue;
    if ((row.kind === "caller" || row.kind === "assistant") && typeof row.text === "string") {
      parsed.push({ kind: row.kind, order: row.order, at: row.at, text: row.text });
      continue;
    }
    if (row.kind !== "offer" || !Array.isArray(row.slots)) continue;
    const slots: OfferedSlot[] = [];
    for (const slot of row.slots) {
      if (!slot || typeof slot !== "object") continue;
      const item = slot as { id?: unknown; startIso?: unknown; endIso?: unknown };
      if (typeof item.id !== "string" || typeof item.startIso !== "string" || typeof item.endIso !== "string") {
        continue;
      }
      slots.push({ id: item.id, startIso: item.startIso, endIso: item.endIso });
    }
    parsed.push({
      kind: "offer",
      order: row.order,
      at: row.at,
      ...(typeof row.timezone === "string" ? { timezone: row.timezone } : {}),
      slots
    });
  }
  return { absent: false, events: parsed };
}

function toolBaseName(name: string): string {
  if (name.startsWith("webchat_")) return name.slice("webchat_".length);
  if (name.startsWith("dashboard_")) return name.slice("dashboard_".length);
  return name;
}

/**
 * The new offer menu a tool result just produced, or null when this result
 * is not a menu. A failed booking that returns alternatives replaces the menu.
 */
export function offeredMenuFromTool(
  name: string,
  result: unknown
): Array<{ startIso: string; endIso: string }> | null {
  if (!result || typeof result !== "object") return null;
  const row = result as { ok?: boolean; detail?: string; data?: unknown };
  const base = toolBaseName(name);
  const found = base === "calendar_find_slots" && row.ok === true && row.detail !== "setmore_link_only";
  const alternatives = row.ok !== true && row.detail === "slot_unavailable";
  if (!found && !alternatives) return null;
  if (!row.data || typeof row.data !== "object") return [];
  const slots = (row.data as { slots?: unknown }).slots;
  if (!Array.isArray(slots)) return [];
  const out: Array<{ startIso: string; endIso: string }> = [];
  for (const slot of slots) {
    if (!slot || typeof slot !== "object") continue;
    const item = slot as { startIso?: unknown; endIso?: unknown };
    if (typeof item.startIso === "string" && typeof item.endIso === "string") {
      out.push({ startIso: item.startIso, endIso: item.endIso });
    }
  }
  return out;
}

export function offerEventFromMenu(
  menu: Array<{ startIso: string; endIso: string }>,
  prior: OfferedSlot[],
  now: Date,
  timezone?: string
): SlotReplayEvent {
  const slots = stampOfferedSlots(menu, prior);
  return {
    kind: "offer",
    order: now.getTime(),
    at: now.toISOString(),
    ...(timezone ? { timezone } : {}),
    slots
  };
}
