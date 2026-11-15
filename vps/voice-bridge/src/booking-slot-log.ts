/**
 * Per-call log of slots calendar_find_slots returned and what the caller
 * said. The book request sends this to the app, which refuses a start the
 * caller did not confirm. The model cannot edit this object: it is not a
 * tool argument.
 */

export type LoggedSlot = { id: string; startIso: string; endIso: string };

export type SlotLogEvent =
  | { kind: "offer"; order: number; at: string; timezone?: string; slots: LoggedSlot[] }
  | { kind: "caller"; order: number; at: string; text: string };

type FindResult = { ok?: boolean; data?: unknown };

function slotsFromFind(result: unknown, prior: LoggedSlot[]): LoggedSlot[] | null {
  if (!result || typeof result !== "object") return null;
  const row = result as FindResult;
  if (row.ok !== true || !row.data || typeof row.data !== "object") return null;
  const data = row.data as { slots?: unknown; timezone?: unknown };
  if (!Array.isArray(data.slots) || data.slots.length === 0) return null;
  const raw: Array<{ startIso: string; endIso: string; id?: string }> = [];
  for (const slot of data.slots) {
    if (!slot || typeof slot !== "object") continue;
    const item = slot as { id?: unknown; startIso?: unknown; endIso?: unknown };
    if (typeof item.startIso !== "string" || typeof item.endIso !== "string") continue;
    raw.push({
      startIso: item.startIso,
      endIso: item.endIso,
      ...(typeof item.id === "string" ? { id: item.id } : {})
    });
  }
  if (raw.length === 0) return null;
  let next = 1;
  for (const slot of prior) {
    const match = /^s(\d+)$/.exec(slot.id);
    if (match) next = Math.max(next, Number(match[1]) + 1);
  }
  const used = new Set<string>();
  const stamped: LoggedSlot[] = [];
  for (const slot of raw) {
    const prev = prior.find(
      (candidate) => !used.has(candidate.id) && Date.parse(candidate.startIso) === Date.parse(slot.startIso)
    );
    if (slot.id && !used.has(slot.id)) {
      used.add(slot.id);
      stamped.push({ id: slot.id, startIso: slot.startIso, endIso: slot.endIso });
      continue;
    }
    if (prev) {
      used.add(prev.id);
      stamped.push({ id: prev.id, startIso: slot.startIso, endIso: slot.endIso });
      continue;
    }
    let id = `s${next++}`;
    while (used.has(id)) id = `s${next++}`;
    used.add(id);
    stamped.push({ id, startIso: slot.startIso, endIso: slot.endIso });
  }
  return stamped;
}

function timezoneOf(result: unknown): string | undefined {
  if (!result || typeof result !== "object") return undefined;
  const data = (result as FindResult).data;
  if (!data || typeof data !== "object") return undefined;
  const timezone = (data as { timezone?: unknown }).timezone;
  return typeof timezone === "string" && timezone.trim() ? timezone : undefined;
}

const MAX_EVENTS = 40;

export function createBookingSlotLog(now: () => string = () => new Date().toISOString()) {
  const events: SlotLogEvent[] = [];
  let copied = 0;
  let order = 0;

  function pushCaller(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    const last = events[events.length - 1];
    if (last && last.kind === "caller" && last.text === trimmed) return;
    events.push({ kind: "caller", order: order++, at: now(), text: trimmed });
    if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
  }

  return {
    noteCompleted(completed: string[]): void {
      if (copied > completed.length) copied = completed.length;
      const lastLogged = [...events].reverse().find((event) => event.kind === "caller");
      const lastCompleted = completed[completed.length - 1];
      if (
        completed.length === copied &&
        lastLogged &&
        lastCompleted &&
        lastLogged.text !== lastCompleted
      ) {
        pushCaller(lastCompleted);
        return;
      }
      while (copied < completed.length) {
        pushCaller(completed[copied]);
        copied += 1;
      }
    },
    noteOffer(result: unknown): void {
      const prior = [...events].reverse().find((event) => event.kind === "offer");
      const slots = slotsFromFind(result, prior && prior.kind === "offer" ? prior.slots : []);
      if (!slots) return;
      const timezone = timezoneOf(result);
      events.push({
        kind: "offer",
        order: order++,
        at: now(),
        ...(timezone ? { timezone } : {}),
        slots
      });
      if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
    },
    /** Events so far, plus the in-progress utterance if it is not stored yet. */
    payload(completed: string[], pending: string): { events: SlotLogEvent[] } {
      this.noteCompleted(completed);
      const out = events.slice();
      const trimmed = pending.trim();
      const last = out[out.length - 1];
      if (trimmed && !(last && last.kind === "caller" && last.text === trimmed)) {
        out.push({ kind: "caller", order, at: now(), text: trimmed });
      }
      return { events: out };
    }
  };
}
