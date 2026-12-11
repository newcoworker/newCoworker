import { describe, expect, it } from "vitest";
import {
  attachOfferedSlotIds,
  decideBookedSlot,
  decideVoiceBookingSlot,
  offeredMenuFromTool,
  parseSlotChoice,
  stampOfferedSlots,
  type OfferedSlot,
  type SlotReplayEvent
} from "@/lib/calendar-tools/booking-slot-choice";

const NOW = new Date("2026-11-15T08:00:00.000Z");

function slot(id: string, hourUtc: number, day = "2026-11-16"): OfferedSlot {
  const startIso = `${day}T${String(hourUtc).padStart(2, "0")}:00:00.000Z`;
  const end = new Date(Date.parse(startIso) + 30 * 60_000).toISOString();
  return { id, startIso, endIso: end };
}

const TEN = slot("s1", 10);
const ONE = slot("s2", 13);
const THREE = slot("s3", 15);

function offer(slots: OfferedSlot[], order: number, timezone = "UTC"): SlotReplayEvent {
  return { kind: "offer", order, at: `t${order}`, timezone, slots };
}

function caller(text: string, order: number): SlotReplayEvent {
  return { kind: "caller", order, at: `t${order}`, text };
}

function assistant(text: string, order: number): SlotReplayEvent {
  return { kind: "assistant", order, at: `t${order}`, text };
}

describe("offeredMenuFromTool", () => {
  it("reads a find-slots menu, alternatives, and ignores anything else", () => {
    expect(
      offeredMenuFromTool("dashboard_calendar_find_slots", {
        ok: true,
        data: {
          slots: [
            { startIso: TEN.startIso, endIso: TEN.endIso },
            null,
            { startIso: 1 },
            "nope"
          ]
        }
      })
    ).toEqual([{ startIso: TEN.startIso, endIso: TEN.endIso }]);
    expect(offeredMenuFromTool("webchat_calendar_find_slots", { ok: true, data: null })).toEqual([]);
    expect(offeredMenuFromTool("calendar_find_slots", { ok: true, data: { slots: "nope" } })).toEqual([]);
    expect(offeredMenuFromTool("calendar_find_slots", { ok: true, detail: "setmore_link_only", data: { slots: [] } })).toBeNull();
    expect(offeredMenuFromTool("calendar_book_appointment", { ok: false, detail: "slot_unavailable", data: { slots: [] } })).toEqual([]);
    expect(offeredMenuFromTool("calendar_book_appointment", { ok: false, detail: "calendar_book_failed" })).toBeNull();
    expect(offeredMenuFromTool("calendar_find_slots", null)).toBeNull();
  });
});

describe("stampOfferedSlots", () => {
  it("reuses an id when the same instant is offered again", () => {
    const first = stampOfferedSlots([
      { startIso: TEN.startIso, endIso: TEN.endIso },
      { startIso: ONE.startIso, endIso: ONE.endIso }
    ]);
    expect(first.map((item) => item.id)).toEqual(["s1", "s2"]);
    const again = stampOfferedSlots(
      [
        { startIso: ONE.startIso, endIso: ONE.endIso },
        { startIso: "2026-11-16T18:00:00.000Z", endIso: "2026-11-16T18:30:00.000Z" }
      ],
      first
    );
    expect(again.map((item) => item.id)).toEqual(["s2", "s3"]);
    const custom = stampOfferedSlots(
      [{ startIso: TEN.startIso, endIso: TEN.endIso }],
      [{ id: "custom", startIso: ONE.startIso, endIso: ONE.endIso }]
    );
    expect(custom[0].id).toBe("s1");
  });
});

describe("attachOfferedSlotIds", () => {
  it("adds ids and keeps the other slot fields", () => {
    const result = attachOfferedSlotIds({
      ok: true,
      data: { timezone: "UTC", slots: [{ startIso: TEN.startIso, endIso: TEN.endIso, label: "ten" }, "skip", { startIso: 1 }] }
    });
    expect(result.data).toEqual({
      timezone: "UTC",
      slots: [{ startIso: TEN.startIso, endIso: TEN.endIso, label: "ten", id: "s1" }]
    });
  });

  it("leaves a result alone when there is nothing to stamp", () => {
    expect(attachOfferedSlotIds({ ok: false, data: { slots: [TEN] } })).toEqual({
      ok: false,
      data: { slots: [TEN] }
    });
    expect(attachOfferedSlotIds({ ok: true })).toEqual({ ok: true });
    expect(attachOfferedSlotIds({ ok: true, data: { slots: "nope" } })).toEqual({
      ok: true,
      data: { slots: "nope" }
    });
    expect(attachOfferedSlotIds({ ok: true, data: { slots: [{ startIso: "x" }] } })).toEqual({
      ok: true,
      data: { slots: [{ startIso: "x" }] }
    });
  });
});

describe("decideBookedSlot", () => {
  it("rejects the other offered slot and accepts the one the caller confirmed", () => {
    const events = [offer([TEN, ONE, THREE], 1), caller("10:00 UTC works, please book it.", 2)];
    const wrong = decideBookedSlot(events, { startIso: ONE.startIso }, NOW);
    expect(wrong.allow).toBe(false);
    if (!wrong.allow) {
      expect(wrong.detail).toBe("slot_not_confirmed");
      expect(wrong.message).toContain(TEN.startIso);
      expect(wrong.message).toContain("nothing was booked");
      expect(wrong.data.confirmedSlotId).toBe("s1");
    }
    const right = decideBookedSlot(events, { startIso: "2026-11-16T10:00:00Z" }, NOW);
    expect(right).toEqual({ allow: true, reason: "confirmed", slot: TEN });
    const byId = decideBookedSlot(events, { slotId: "s1", startIso: TEN.startIso }, NOW);
    expect(byId).toEqual({ allow: true, reason: "confirmed", slot: TEN });
  });

  it("follows a re-offer: the dropped time is no longer bookable, the new confirmation is", () => {
    const again = stampOfferedSlots(
      [
        { startIso: ONE.startIso, endIso: ONE.endIso },
        { startIso: THREE.startIso, endIso: THREE.endIso }
      ],
      [TEN, ONE, THREE]
    );
    const events: SlotReplayEvent[] = [
      offer([TEN, ONE, THREE], 1),
      caller("10:00 UTC works, please book it.", 2),
      offer(again, 3),
      caller("1pm works", 4)
    ];
    expect(decideBookedSlot(events, { startIso: TEN.startIso }, NOW).allow).toBe(false);
    const booked = decideBookedSlot(events, { startIso: ONE.startIso }, NOW);
    expect(booked).toMatchObject({ allow: true, reason: "confirmed", slot: { id: "s2", startIso: ONE.startIso } });
    const tooSoon = decideBookedSlot(events.slice(0, 3), { startIso: ONE.startIso }, NOW);
    expect(tooSoon.allow).toBe(false);
    if (!tooSoon.allow) expect(tooSoon.message).toContain("has been confirmed");
    const stillThere = decideBookedSlot(
      [offer([TEN, ONE], 1), caller("10:00 UTC works", 2), offer([ONE, TEN], 3)],
      { startIso: TEN.startIso },
      NOW
    );
    expect(stillThere).toMatchObject({ allow: true, slot: { id: "s1" } });
  });

  it("applies a caller turn that arrived before find-slots", () => {
    const events = [caller("Please book 10:00 UTC.", 1), offer([TEN, ONE], 2)];
    expect(decideBookedSlot(events, { startIso: TEN.startIso }, NOW)).toMatchObject({
      allow: true,
      slot: { id: "s1" }
    });
    expect(decideBookedSlot(events, { startIso: ONE.startIso }, NOW).allow).toBe(false);
  });

  it("does not treat an unclear or non-English reply as a booking choice", () => {
    expect(
      decideBookedSlot([offer([TEN], 1), caller("uh", 2)], { startIso: TEN.startIso }, NOW).allow
    ).toBe(false);
    expect(
      decideBookedSlot([offer([TEN], 1), caller("什么", 2)], { startIso: TEN.startIso }, NOW).allow
    ).toBe(false);
    expect(
      decideBookedSlot(
        [offer([TEN], 1), caller("I don't understand, 3pm", 2)],
        { startIso: TEN.startIso },
        NOW
      ).allow
    ).toBe(false);
  });

  it("accepts a bare yes only when one slot was offered", () => {
    expect(
      decideBookedSlot([offer([TEN], 1), caller("yes please", 2)], { startIso: TEN.startIso }, NOW)
    ).toMatchObject({ allow: true, slot: { id: "s1" } });
    const many = decideBookedSlot(
      [offer([TEN, ONE, THREE], 1), caller("yes", 2)],
      { startIso: TEN.startIso },
      NOW
    );
    expect(many.allow).toBe(false);
    if (!many.allow) expect(many.data.confirmedSlotId).toBeNull();
  });

  it("treats a question as not a confirmation", () => {
    const decision = decideBookedSlot(
      [offer([TEN], 1), caller("is 10:00 UTC open?", 2)],
      { startIso: TEN.startIso },
      NOW
    );
    expect(decision.allow).toBe(false);
    const unmarked = decideBookedSlot(
      [offer([TEN, ONE], 1), caller("is 10:00 available", 2)],
      { startIso: TEN.startIso },
      NOW
    );
    expect(unmarked.allow).toBe(false);
    const spanish = decideBookedSlot(
      [offer([TEN], 1), caller("esta libre a las diez", 2)],
      { startIso: TEN.startIso },
      NOW
    );
    expect(spanish.allow).toBe(false);
    const accepted = decideBookedSlot(
      [offer([TEN], 1), caller("do it", 2)],
      { startIso: TEN.startIso },
      NOW
    );
    expect(accepted).toMatchObject({ allow: true, slot: { id: "s1" } });
  });

  it("picks an ordinal, and refuses when the ordinal and the clock disagree", () => {
    const second = decideBookedSlot(
      [offer([TEN, ONE, THREE], 1), caller("the second one", 2)],
      { slotId: "s2", startIso: ONE.startIso },
      NOW
    );
    expect(second).toMatchObject({ allow: true, slot: { id: "s2" } });
    const last = decideBookedSlot(
      [offer([TEN, ONE, THREE], 1), caller("the last one", 2)],
      { startIso: THREE.startIso },
      NOW
    );
    expect(last).toMatchObject({ allow: true, slot: { id: "s3" } });
    const lastWeek = decideBookedSlot(
      [offer([TEN, ONE, THREE], 1), caller("I called last week", 2)],
      { startIso: THREE.startIso },
      NOW
    );
    expect(lastWeek.allow).toBe(false);
    const lastTime = decideBookedSlot(
      [offer([TEN, ONE], 1), caller("same as last time", 2)],
      { startIso: ONE.startIso },
      NOW
    );
    expect(lastTime.allow).toBe(false);
    const clash = decideBookedSlot(
      [offer([TEN, ONE], 1), caller("the second one, 10:00 UTC", 2)],
      { startIso: TEN.startIso },
      NOW
    );
    expect(clash.allow).toBe(false);
    const both = decideBookedSlot(
      [offer([TEN, ONE, THREE], 1), caller("the first or the second", 2)],
      { startIso: TEN.startIso },
      NOW
    );
    expect(both.allow).toBe(false);
  });

  it("lets a later clock replace the confirmation, including a negated earlier time", () => {
    const events = [
      offer([TEN, ONE], 1),
      caller("10:00 UTC works", 2),
      caller("not 10:00, 1 pm works", 3)
    ];
    expect(decideBookedSlot(events, { startIso: ONE.startIso }, NOW)).toMatchObject({
      allow: true,
      slot: { id: "s2" }
    });
    const cleared = decideBookedSlot(
      [offer([TEN, ONE], 1), caller("10:00 works", 2), caller("10:00 doesn't work", 3)],
      { startIso: TEN.startIso },
      NOW
    );
    expect(cleared.allow).toBe(false);
  });

  it("uses the day word when two slots share a clock", () => {
    const today = slot("s1", 10, "2026-11-15");
    const tomorrow = slot("s2", 10, "2026-11-16");
    const events = [offer([today, tomorrow], 1)];
    expect(
      decideBookedSlot([...events, caller("10:00 tomorrow works", 2)], { startIso: tomorrow.startIso }, NOW)
    ).toMatchObject({ allow: true, slot: { id: "s2" } });
    expect(
      decideBookedSlot([...events, caller("10:00 today works", 2)], { startIso: today.startIso }, NOW)
    ).toMatchObject({ allow: true, slot: { id: "s1" } });
    expect(
      decideBookedSlot([...events, caller("10:00 monday works", 2)], { startIso: tomorrow.startIso }, NOW)
    ).toMatchObject({ allow: true, slot: { id: "s2" } });
    expect(
      decideBookedSlot([...events, caller("10:00 friday works", 2)], { startIso: today.startIso }, NOW).allow
    ).toBe(false);
    expect(
      decideBookedSlot([...events, caller("10:00 works", 2)], { startIso: today.startIso }, NOW).allow
    ).toBe(false);
    const later = slot("s3", 10, "2026-11-17");
    expect(
      decideBookedSlot(
        [offer([today, later], 1), caller("10:00 tomorrow works", 2)],
        { startIso: today.startIso },
        NOW
      ).allow
    ).toBe(false);
    expect(
      decideBookedSlot(
        [offer([tomorrow, later], 1), caller("10:00 today works", 2)],
        { startIso: tomorrow.startIso },
        NOW
      ).allow
    ).toBe(false);
  });

  it("reads a zone the caller named", () => {
    const phoenix = "2026-11-16T17:00:00.000Z";
    const offered: OfferedSlot = { id: "s1", startIso: phoenix, endIso: "2026-11-16T17:30:00.000Z" };
    const events = [offer([offered], 1, "America/Phoenix")];
    expect(
      decideBookedSlot([...events, caller("10:00 mst works", 2)], { startIso: phoenix }, NOW)
    ).toMatchObject({ allow: true });
    expect(
      decideBookedSlot(
        [offer([offered], 1), caller("10:00 america/phoenix works", 2)],
        { startIso: phoenix },
        NOW
      ).allow
    ).toBe(true);
  });

  it("refuses a start that was never offered, and a slot id that disagrees with the start", () => {
    const events = [offer([TEN, ONE], 1), caller("10:00 UTC works", 2)];
    const missing = decideBookedSlot(events, { startIso: THREE.startIso }, NOW);
    expect(missing.allow).toBe(false);
    if (!missing.allow) expect(missing.message).toContain("was not one of the slots offered");
    const clash = decideBookedSlot(events, { slotId: "s2", startIso: TEN.startIso }, NOW);
    expect(clash.allow).toBe(false);
    if (!clash.allow) expect(clash.message).toContain("two different offered times");
  });

  it("allows a book when nothing has been offered yet", () => {
    expect(decideBookedSlot([caller("10:00 works", 1)], { startIso: TEN.startIso }, NOW)).toEqual({
      allow: true,
      reason: "no_offers"
    });
  });

  it("ignores an empty offer, a blank caller turn, and a bad timezone", () => {
    const half: OfferedSlot = {
      id: "s4",
      startIso: "2026-11-16T09:30:00.000Z",
      endIso: "2026-11-16T10:00:00.000Z"
    };
    const events: SlotReplayEvent[] = [
      { kind: "offer", order: 1, at: "t", timezone: "Not/AZone", slots: [] },
      caller("   ", 2),
      offer([TEN, half], 3, "Not/AZone"),
      caller("book 9:30 am", 4)
    ];
    expect(decideBookedSlot(events, { startIso: half.startIso }, NOW)).toMatchObject({
      allow: true,
      slot: { id: "s4" }
    });
    expect(
      decideBookedSlot([offer([TEN], 1), caller("the fourth one", 2)], { startIso: TEN.startIso }, NOW).allow
    ).toBe(false);
    const nine = slot("s9", 9);
    expect(
      decideBookedSlot([offer([nine], 1), caller("9:00 UTC works", 2)], { startIso: nine.startIso }, NOW)
    ).toMatchObject({ allow: true });
    const midnight = slot("s0", 0);
    expect(
      decideBookedSlot(
        [offer([midnight], 1), caller("12 am works", 2)],
        { startIso: midnight.startIso },
        NOW
      )
    ).toMatchObject({ allow: true, slot: { id: "s0" } });
  });

  it("ignores clocks that are not a real time and still reads the one that is", () => {
    const nine = slot("s3", 9);
    const ten = slot("s1", 10);
    const quarter = {
      id: "s4",
      startIso: "2026-11-16T14:15:00.000Z",
      endIso: "2026-11-16T14:45:00.000Z"
    };
    const fortyFive = {
      id: "s5",
      startIso: "2026-11-16T14:45:00.000Z",
      endIso: "2026-11-16T15:15:00.000Z"
    };
    const half = {
      id: "s6",
      startIso: "2026-11-16T14:30:00.000Z",
      endIso: "2026-11-16T15:00:00.000Z"
    };
    const said = (text: string, slots: OfferedSlot[], startIso: string) =>
      decideBookedSlot([offer(slots, 1), caller(text, 2)], { startIso }, NOW);
    expect(said("two fifteen works", [ten, quarter], quarter.startIso).allow).toBe(true);
    expect(said("at two 45 works", [ten, fortyFive], fortyFive.startIso).allow).toBe(true);
    expect(said("10:05 works", [ten, quarter], quarter.startIso).allow).toBe(false);
    expect(said("ready -10:00 pm, but 9:00 am works", [nine, ten], nine.startIso).allow).toBe(true);
    const noon = slot("s7", 12);
    const midnight = slot("s8", 0);
    expect(said("12 works", [noon, midnight], noon.startIso).allow).toBe(false);
    expect(said("25:00 or 0 works, but 9:15 am works", [nine], nine.startIso).allow).toBe(false);
    expect(said("   ", [ten], ten.startIso).allow).toBe(false);
    expect(said("10:00?", [ten], ten.startIso).allow).toBe(false);
    const yes = decideBookedSlot(
      [offer([ten, nine], 1), assistant("   ", 2), assistant("which time.", 3), caller("yes", 4)],
      { startIso: ten.startIso },
      NOW
    );
    expect(yes.allow).toBe(false);
    expect(said("two thirty works", [ten, half], half.startIso).allow).toBe(true);
  });

  it("reads noon and midnight from am and pm", () => {
    const noon = slot("s1", 12);
    const midnight = slot("s2", 0);
    const saidNoon = decideBookedSlot(
      [offer([noon, midnight], 1), caller("12:00 pm works", 2)],
      { startIso: noon.startIso },
      NOW
    );
    expect(saidNoon.allow && saidNoon.reason === "confirmed" && saidNoon.slot.id).toBe("s1");
    const saidMidnight = decideBookedSlot(
      [offer([noon, midnight], 1), caller("12:00 a.m. works", 2)],
      { startIso: midnight.startIso },
      NOW
    );
    expect(saidMidnight.allow && saidMidnight.reason === "confirmed" && saidMidnight.slot.id).toBe("s2");
    const saidNine = decideBookedSlot(
      [offer([slot("s3", 9)], 1), caller("9:00 am works", 2)],
      { startIso: slot("s3", 9).startIso },
      NOW
    );
    expect(saidNine.allow && saidNine.reason === "confirmed" && saidNine.slot.id).toBe("s3");
    const saidThirteen = decideBookedSlot(
      [offer([noon], 1), caller("13:00 pm works", 2)],
      { startIso: noon.startIso },
      NOW
    );
    expect(saidThirteen.allow).toBe(false);
    expect(
      decideBookedSlot([offer([ONE], 1), caller("1:00 pm works", 2)], { startIso: ONE.startIso }, NOW)
    ).toMatchObject({ allow: true, slot: { id: "s2" } });
  });

  it("resolves tomorrow from when the person said it", () => {
    const bookNow = new Date("2026-11-16T08:00:00.000Z");
    const monday = slot("s1", 10, "2026-11-16");
    const tuesday = slot("s2", 10, "2026-11-17");
    const said = decideBookedSlot(
      [
        offer([monday, tuesday], 1),
        { kind: "caller", order: 2, at: "2026-11-15T22:00:00.000Z", text: "10:00 tomorrow works" }
      ],
      { startIso: monday.startIso },
      bookNow
    );
    expect(said).toMatchObject({ allow: true, slot: { id: "s1" } });
    const saidBefore = decideBookedSlot(
      [
        { kind: "caller", order: 1, at: "2026-11-15T22:00:00.000Z", text: "10:00 tomorrow works" },
        offer([monday, tuesday], 2)
      ],
      { startIso: monday.startIso },
      bookNow
    );
    expect(saidBefore).toMatchObject({ allow: true, slot: { id: "s1" } });
  });

  it("treats a bare clock as the one offered side of the day", () => {
    const morning = slot("s1", 10);
    const evening = slot("s2", 22);
    expect(
      decideBookedSlot([offer([evening], 1), caller("10:00 works", 2)], { startIso: evening.startIso }, NOW)
    ).toMatchObject({ allow: true, slot: { id: "s2" } });
    expect(
      decideBookedSlot(
        [offer([morning, evening], 1), caller("10:00 works", 2)],
        { startIso: morning.startIso },
        NOW
      ).allow
    ).toBe(false);
    expect(
      decideBookedSlot([offer([morning], 1), caller("10 works", 2)], { startIso: morning.startIso }, NOW)
    ).toMatchObject({ allow: true });
  });

  it("understands spoken clocks, Spanish, and a yes after one time is read back", () => {
    const morning = slot("s1", 10);
    const half = {
      id: "s4",
      startIso: "2026-11-16T02:30:00.000Z",
      endIso: "2026-11-16T03:00:00.000Z"
    };
    expect(
      decideBookedSlot([offer([morning], 1), caller("ten works", 2)], { startIso: morning.startIso }, NOW)
    ).toMatchObject({ allow: true, slot: { id: "s1" } });
    expect(
      decideBookedSlot([offer([half], 1), caller("two thirty works", 2)], { startIso: half.startIso }, NOW)
    ).toMatchObject({ allow: true });
    expect(
      decideBookedSlot([offer([morning], 1), caller("a las diez", 2)], { startIso: morning.startIso }, NOW)
    ).toMatchObject({ allow: true });
    expect(
      decideBookedSlot(
        [offer([morning, ONE, THREE], 1), caller("el primero", 2)],
        { startIso: morning.startIso },
        NOW
      )
    ).toMatchObject({ allow: true, slot: { id: "s1" } });
    expect(
      decideBookedSlot(
        [
          offer([morning, ONE, THREE], 1),
          assistant("So 10:00 UTC tomorrow. Does that work?", 2),
          caller("yes", 3)
        ],
        { startIso: morning.startIso },
        NOW
      )
    ).toMatchObject({ allow: true, slot: { id: "s1" } });
  });

  it("keeps a day named on an earlier turn", () => {
    const friday = slot("s1", 10, "2026-11-20");
    const monday = slot("s2", 10, "2026-11-16");
    expect(
      decideBookedSlot(
        [offer([friday, monday], 1), caller("Friday", 2), caller("10:00 works", 3)],
        { startIso: friday.startIso },
        NOW
      )
    ).toMatchObject({ allow: true, slot: { id: "s1" } });
  });

  it("refuses a slot id whose start is no longer offered", () => {
    const events = [offer([ONE], 1), caller("1 pm works", 2)];
    const decision = decideBookedSlot(events, { slotId: "s1", startIso: TEN.startIso }, NOW);
    expect(decision.allow).toBe(false);
    if (!decision.allow) expect(decision.message).toContain("not offered now");
  });

  it("refuses a slot id that names a current slot when the start sent with it was never offered", () => {
    const events = [offer([TEN, ONE], 1), caller("10:00 UTC works", 2)];
    const decision = decideBookedSlot(events, { slotId: "s1", startIso: THREE.startIso }, NOW);
    expect(decision.allow).toBe(false);
    if (!decision.allow) expect(decision.message).toContain("not offered now");
  });

  it("refuses a stale slot id even when the start it is sent with is offered", () => {
    const again = stampOfferedSlots(
      [
        { startIso: ONE.startIso, endIso: ONE.endIso },
        { startIso: THREE.startIso, endIso: THREE.endIso }
      ],
      [TEN, ONE, THREE]
    );
    const events: SlotReplayEvent[] = [
      offer([TEN, ONE, THREE], 1),
      caller("1pm works", 2),
      offer(again, 3)
    ];
    // s1 was 10:00 in the first offer. 10:00 dropped out, so s1 no longer
    // names a current slot, even though the 1pm start sent with it is
    // offered and was confirmed.
    const decision = decideBookedSlot(events, { slotId: "s1", startIso: ONE.startIso }, NOW);
    expect(decision.allow).toBe(false);
    if (!decision.allow) expect(decision.message).toContain("not offered now");
  });

  it("voice refuses a book when the call log has no offers, and accepts the confirmed one", () => {
    const decision = decideVoiceBookingSlot([], { startIso: TEN.startIso }, NOW);
    expect(decision.allow).toBe(false);
    if (!decision.allow) expect(decision.message).toContain("No slots have been offered");
    expect(
      decideVoiceBookingSlot(
        [offer([TEN], 1), caller("10:00 UTC works", 2)],
        { startIso: TEN.startIso },
        NOW
      )
    ).toMatchObject({ allow: true, reason: "confirmed" });
  });

  it("skips a slot whose start is not a time", () => {
    const broken: OfferedSlot = { id: "s9", startIso: "nope", endIso: "also-nope" };
    expect(
      decideBookedSlot(
        [offer([broken, TEN], 1), caller("10:00 UTC works", 2)],
        { startIso: TEN.startIso },
        NOW
      )
    ).toMatchObject({ allow: true, slot: { id: "s1" } });
    expect(
      decideBookedSlot([offer([TEN], 1, "Not/AZone"), caller("10:00 works", 2)], { startIso: TEN.startIso }, NOW)
    ).toMatchObject({ allow: true });
  });
});

describe("parseSlotChoice", () => {
  it("treats a missing log as an old caller and a bad log as invalid", () => {
    expect(parseSlotChoice(undefined)).toEqual({ absent: true });
    expect(parseSlotChoice(null)).toEqual({ absent: true });
    expect(parseSlotChoice("nope")).toEqual({ invalid: true });
    expect(parseSlotChoice({ events: "nope" })).toEqual({ invalid: true });
  });

  it("keeps well formed events and drops junk", () => {
    const parsed = parseSlotChoice({
      events: [
        null,
        { kind: "caller", order: "x", at: "t", text: "hi" },
        { kind: "caller", order: Number.NaN, at: "t", text: "skip" },
        { kind: "caller", order: 9, at: 1, text: "skip" },
        { kind: "caller", order: 1, at: "t1", text: "10:00 works" },
        {
          kind: "offer",
          order: 2,
          at: "t2",
          timezone: "UTC",
          slots: [TEN, { id: 1 }, null]
        },
        { kind: "offer", order: 5, at: "t5", slots: [ONE] },
        { kind: "other", order: 3, at: "t3" }
      ]
    });
    expect(parsed).toEqual({
      absent: false,
      events: [
        { kind: "caller", order: 1, at: "t1", text: "10:00 works" },
        { kind: "offer", order: 2, at: "t2", timezone: "UTC", slots: [TEN] },
        { kind: "offer", order: 5, at: "t5", slots: [ONE] }
      ]
    });
  });
});
