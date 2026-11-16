/**
 * Per-call log of slots calendar_find_slots returned and what the caller
 * said. The book request sends this to the app, which refuses a start the
 * caller did not confirm. The model cannot edit this object: it is not a
 * tool argument.
 */

export type LoggedSlot = { id: string; startIso: string; endIso: string };

export type SlotLogEvent =
  | { kind: "offer"; order: number; at: string; timezone?: string; slots: LoggedSlot[] }
  | { kind: "caller"; order: number; at: string; text: string }
  | { kind: "assistant"; order: number; at: string; text: string };

type FindResult = { ok?: boolean; detail?: string; data?: unknown };

function slotsFromFind(result: unknown, prior: LoggedSlot[]): LoggedSlot[] | null {
  if (!result || typeof result !== "object") return null;
  const row = result as FindResult;
  const found = row.ok === true;
  const alternatives = row.ok !== true && row.detail === "slot_unavailable";
  if ((!found && !alternatives) || !row.data || typeof row.data !== "object") return null;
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
  const priorIds = new Set(prior.map((slot) => slot.id));
  const stamped: LoggedSlot[] = [];
  for (const slot of raw) {
    const prev = prior.find(
      (candidate) => !used.has(candidate.id) && Date.parse(candidate.startIso) === Date.parse(slot.startIso)
    );
    // The same instant keeps the id from the earlier search. The find-slots
    // route numbers every response from s1, so trusting that id would let an
    // old s1 point at a different time.
    if (prev) {
      used.add(prev.id);
      stamped.push({ id: prev.id, startIso: slot.startIso, endIso: slot.endIso });
      continue;
    }
    if (slot.id && !used.has(slot.id) && !priorIds.has(slot.id)) {
      used.add(slot.id);
      stamped.push({ id: slot.id, startIso: slot.startIso, endIso: slot.endIso });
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
  let assistantBuf = "";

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
    noteAssistantChunk(text: string): void {
      if (text) assistantBuf += text;
    },
    flushAssistant(): void {
      const text = assistantBuf.trim();
      assistantBuf = "";
      if (!text) return;
      const last = events[events.length - 1];
      if (last && last.kind === "assistant" && last.text === text) return;
      events.push({ kind: "assistant", order: order++, at: now(), text });
      if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
    },
    /**
     * Record the menu and return the result the model should see, with slot
     * ids rewritten to the stable ones. A result that is not a menu comes
     * back unchanged. The return type follows the input: the rewritten copy
     * has the same shape as the result it was given.
     */
    noteOffer<T>(result: T): T {
      const prior = [...events].reverse().find((event) => event.kind === "offer");
      const slots = slotsFromFind(result, prior && prior.kind === "offer" ? prior.slots : []);
      if (!slots) return result;
      const timezone = timezoneOf(result);
      events.push({
        kind: "offer",
        order: order++,
        at: now(),
        ...(timezone ? { timezone } : {}),
        slots
      });
      if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
      if (!result || typeof result !== "object") return result;
      const row = result as FindResult;
      if (!row.data || typeof row.data !== "object") return result;
      const data = row.data as { slots?: unknown };
      if (!Array.isArray(data.slots)) return result;
      return {
        ...row,
        data: {
          ...data,
          slots: data.slots.map((slot) => {
            if (!slot || typeof slot !== "object") return slot;
            const start = (slot as { startIso?: unknown }).startIso;
            const stamped = typeof start === "string" ? slots.find((item) => item.startIso === start) : undefined;
            if (!stamped) return slot;
            return { ...slot, id: stamped.id };
          })
        }
      } as T;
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
      const spoken = assistantBuf.trim();
      const lastOut = out[out.length - 1];
      if (spoken && !(lastOut && lastOut.kind === "assistant" && lastOut.text === spoken)) {
        out.push({ kind: "assistant", order, at: now(), text: spoken });
      }
      return { events: out };
    }
  };
}
