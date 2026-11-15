import { describe, expect, it } from "vitest";
import { createBookingSlotLog } from "../vps/voice-bridge/src/booking-slot-log";

describe("createBookingSlotLog", () => {
  it("records offers and caller turns in order, including the in-progress utterance", () => {
    let tick = 0;
    const log = createBookingSlotLog(() => `t${tick++}`);
    log.noteOffer({ ok: false });
    log.noteOffer({ ok: true, data: { slots: [] } });
    log.noteOffer({
      ok: true,
      data: {
        timezone: "UTC",
        slots: [
          { startIso: "2026-11-16T10:00:00.000Z", endIso: "2026-11-16T10:30:00.000Z", id: "s1" },
          { startIso: "2026-11-16T13:00:00.000Z", endIso: "2026-11-16T13:30:00.000Z" }
        ]
      }
    });
    log.noteCompleted(["10:00 works"]);
    const payload = log.payload(["10:00 works"], "actually 1pm");
    expect(payload.events.map((event) => event.kind)).toEqual(["offer", "caller", "caller"]);
    const offer = payload.events[0];
    expect(offer.kind === "offer" && offer.slots.map((slot) => slot.id)).toEqual(["s1", "s2"]);
    expect(offer.kind === "offer" && offer.timezone).toBe("UTC");
    expect(payload.events[2]).toMatchObject({ kind: "caller", text: "actually 1pm" });
  });

  it("does not record the pending utterance twice, and follows a slid window", () => {
    const log = createBookingSlotLog(() => "t");
    log.noteCompleted(["one", "two"]);
    log.noteCompleted(["one", "two"]);
    const again = log.payload(["one", "two"], "two");
    expect(again.events.filter((event) => event.kind === "caller")).toHaveLength(2);
    log.noteCompleted(["two", "three"]);
    const slid = log.payload(["two", "three"], "");
    expect(slid.events.filter((event) => event.kind === "caller").map((event) => event.kind === "caller" && event.text)).toEqual([
      "one",
      "two",
      "three"
    ]);
  });

  it("keeps a caller turn ahead of an offer that is recorded later", () => {
    const log = createBookingSlotLog(() => "t");
    log.noteOffer({
      ok: true,
      data: {
        slots: [
          { id: "s1", startIso: "2026-11-16T10:00:00.000Z", endIso: "2026-11-16T10:30:00.000Z" },
          { id: "s2", startIso: "2026-11-16T13:00:00.000Z", endIso: "2026-11-16T13:30:00.000Z" }
        ]
      }
    });
    log.noteCompleted(["the first one"]);
    const rewritten = log.noteOffer({
      ok: true,
      data: {
        slots: [
          { id: "s1", startIso: "2026-11-16T15:00:00.000Z", endIso: "2026-11-16T15:30:00.000Z" },
          { id: "s2", startIso: "2026-11-16T10:00:00.000Z", endIso: "2026-11-16T10:30:00.000Z" }
        ]
      }
    }) as { data: { slots: Array<{ id: string; startIso: string }> } };
    expect(rewritten.data.slots.map((slot) => slot.id)).toEqual(["s3", "s1"]);
    expect(log.payload([], "").events.map((event) => event.kind)).toEqual(["offer", "caller", "offer"]);
  });

  it("records a failed booking's alternatives as the new menu", () => {
    const log = createBookingSlotLog(() => "t");
    log.noteAssistantChunk("So 10:00. ");
    log.noteAssistantChunk("Does that work?");
    log.flushAssistant();
    const shown = log.noteOffer({
      ok: false,
      detail: "slot_unavailable",
      data: {
        slots: [{ startIso: "2026-11-16T13:00:00.000Z", endIso: "2026-11-16T13:30:00.000Z" }]
      }
    }) as unknown as { data: { slots: Array<{ id: string }> } };
    expect(shown.data.slots[0].id).toBe("s1");
    const events = log.payload([], "").events;
    expect(events[0]).toMatchObject({ kind: "assistant", text: "So 10:00. Does that work?" });
    expect(events[1]).toMatchObject({ kind: "offer" });
  });

  it("drops the oldest events past the cap", () => {
    const log = createBookingSlotLog(() => "t");
    const turns = Array.from({ length: 45 }, (_, index) => `turn ${index}`);
    log.noteCompleted(turns);
    const payload = log.payload(turns, "");
    expect(payload.events.length).toBeLessThanOrEqual(40);
    const last = payload.events[payload.events.length - 1];
    expect(last).toMatchObject({ kind: "caller", text: "turn 44" });
  });
});
