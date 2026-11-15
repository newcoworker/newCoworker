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
      kind: "caller";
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
  /^(?:yes|yeah|yep|yup|sure|ok|okay|perfect|great|absolutely|definitely|that works|that one|sounds good|book it|please book it|lets book it|let's book it|go ahead|do it)(?:[.!])?$/i;

const BARE_ACCEPT_YES_RE =
  /^(?:yes|yeah|yep|yup|sure|ok|okay)(?:[, ]+(?:please|book it|that works|that one|do it|go ahead))+[.!]?$/i;

const ORDINAL_RULES: Array<{ re: RegExp; index: number | "last" }> = [
  { re: /\b(?:first|1st)\b|\b(?:option|number|slot|choice)\s*#?\s*1\b/i, index: 0 },
  { re: /\b(?:second|2nd)\b|\b(?:option|number|slot|choice)\s*#?\s*2\b/i, index: 1 },
  { re: /\b(?:third|3rd)\b|\b(?:option|number|slot|choice)\s*#?\s*3\b/i, index: 2 },
  { re: /\b(?:fourth|4th)\b|\b(?:option|number|slot|choice)\s*#?\s*4\b/i, index: 3 },
  { re: /\blast(?:\s+one)?\b/i, index: "last" }
];

const NEGATIVE_BEFORE_RE =
  /\b(?:not|no|isn'?t|is not|doesn'?t|does not|won'?t|will not|can'?t|cannot)\b/i;

const NEGATIVE_AFTER_RE =
  /\b(?:doesn'?t|does not|won'?t|will not|isn'?t|is not)\s+(?:work|open|good|available)\b/i;

export function sameSlotInstant(a: string, b: string): boolean {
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

function isQuestion(text: string): boolean {
  return text.endsWith("?");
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

export function matchCallerTurn(
  offers: OfferedSlot[],
  text: string,
  timeZone: string,
  now: Date
): TurnMatch {
  const normalized = normalizeUtterance(text);
  if (!normalized || offers.length === 0) return { kind: "none", negatedIds: [] };
  if (isQuestion(normalized)) return { kind: "none", negatedIds: [] };
  const zone = zoneFromText(normalized) ?? (isValidTimeZone(timeZone) ? timeZone : "UTC");
  const positives: OfferedSlot[] = [];
  const negatedIds: string[] = [];
  let sawClock = false;
  for (const slot of offers) {
    const wall = wallClock(slot.startIso, zone);
    if (!wall) continue;
    let positive = false;
    let negative = false;
    for (const needle of needlesFor(wall)) {
      const index = needleIndex(normalized, needle);
      if (index < 0) continue;
      sawClock = true;
      if (needleNegated(normalized, index, needle)) negative = true;
      else positive = true;
    }
    if (positive && !negative) positives.push(slot);
    else if (negative && !positive) negatedIds.push(slot.id);
  }
  let clockHits = positives;
  if (clockHits.length > 1) {
    clockHits = narrowByDay(clockHits, normalized, zone, now);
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

function applyTurn(
  offers: OfferedSlot[],
  confirmed: OfferedSlot | null,
  text: string,
  timeZone: string,
  now: Date
): OfferedSlot | null {
  const match = matchCallerTurn(offers, text, timeZone, now);
  if (match.kind === "one") return match.slot;
  if (match.kind === "ambiguous") return confirmed;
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
  let unmatchedCaller: string | null = null;

  for (const event of ordered) {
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
        confirmed = applyTurn(offers, confirmed, unmatchedCaller, timeZone, now);
        unmatchedCaller = null;
      }
      continue;
    }
    const text = event.text.trim();
    if (!text) continue;
    if (offers.length === 0) {
      unmatchedCaller = text;
      continue;
    }
    confirmed = applyTurn(offers, confirmed, text, timeZone, now);
    unmatchedCaller = null;
  }

  if (offers.length === 0) return { allow: true, reason: "no_offers" };

  const byId = request.slotId ? offers.find((slot) => slot.id === request.slotId) : undefined;
  const byStart = offers.find((slot) => sameSlotInstant(slot.startIso, request.startIso));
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
    if (row.kind === "caller" && typeof row.text === "string") {
      parsed.push({ kind: "caller", order: row.order, at: row.at, text: row.text });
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
