import { describe, expect, it, vi } from "vitest";
import {
  guardCustomerSmsBooking,
  rememberSmsOfferedSlots,
  smsJobCustomerText,
  smsSlotStoreFromClient,
  supabaseSmsSlotStore,
  type CustomerText,
  type ProcessingCustomer,
  type SmsSlotStore,
  type SmsToolResult
} from "@/lib/calendar-tools/booking-slot-sms";
import type { SlotReplayEvent } from "@/lib/calendar-tools/booking-slot-choice";

const BIZ = "11111111-1111-4111-8111-111111111111";
const PHONE = "+15551230000";
const NOW = new Date("2026-11-15T12:00:00.000Z");
const TEN = "2026-11-16T10:00:00.000Z";
const ONE = "2026-11-16T13:00:00.000Z";

function memoryStore(seed?: {
  customers?: ProcessingCustomer[] | null;
  texts?: CustomerText[] | null;
  events?: SlotReplayEvent[] | null;
  save?: boolean;
}): SmsSlotStore & { saved: SlotReplayEvent[] | null } {
  const box = seed?.events === undefined ? [] : seed.events;
  const live = box ?? [];
  return {
    get saved() {
      return box;
    },
    async listProcessingCustomers() {
      return seed?.customers === undefined ? [{ customerE164: PHONE }] : seed.customers;
    },
    async listRecentCustomerTexts() {
      return seed?.texts === undefined ? [] : seed.texts;
    },
    async loadOfferEvents() {
      return box;
    },
    async saveOfferEvents(_businessId, _phone, events) {
      if (seed?.save === false) return false;
      live.splice(0, live.length, ...events);
      return true;
    }
  };
}

const found = (slots: Array<{ startIso: string; endIso: string }>): SmsToolResult => ({
  ok: true,
  data: { timezone: "UTC", slots }
});

describe("smsJobCustomerText", () => {
  it("reads the burst, the payload, and an RCS suggestion, and skips a folded bubble", () => {
    expect(smsJobCustomerText({ last_error: "coalesced_into:abc", burst_text: "ignored" })).toBeNull();
    expect(smsJobCustomerText({ burst_text: "  10:00 works  " })).toBe("10:00 works");
    expect(smsJobCustomerText({ payload: { data: { payload: { text: " hi " } } } })).toBe("hi");
    expect(smsJobCustomerText({ payload: { data: { payload: { body: " body " } } } })).toBe("body");
    expect(
      smsJobCustomerText({
        payload: { data: { payload: { body: { text: " nested " } } } }
      })
    ).toBe("nested");
    expect(
      smsJobCustomerText({
        payload: { data: { payload: { body: { suggestion_response: { text: " 1pm " } } } } }
      })
    ).toBe("1pm");
    expect(smsJobCustomerText({ payload: { data: { payload: { body: { text: "   " } } } } })).toBeNull();
    expect(smsJobCustomerText({})).toBeNull();
    expect(smsJobCustomerText({ payload: { nope: true } })).toBeNull();
    expect(smsJobCustomerText({ payload: { data: { payload: "x" } } })).toBeNull();
    expect(smsJobCustomerText({ payload: null })).toBeNull();
    expect(smsJobCustomerText({ payload: { data: { payload: { body: "   " } } } })).toBeNull();
    expect(
      smsJobCustomerText({
        payload: { data: { payload: { body: { suggestion_response: { text: "  " } } } } }
      })
    ).toBeNull();
  });
});

describe("guardCustomerSmsBooking", () => {
  const offers: SlotReplayEvent[] = [
    {
      kind: "offer",
      order: 1,
      at: "2026-11-15T11:00:00.000Z",
      timezone: "UTC",
      slots: [
        { id: "s1", startIso: TEN, endIso: "2026-11-16T10:30:00.000Z" },
        { id: "s2", startIso: ONE, endIso: "2026-11-16T13:30:00.000Z" }
      ]
    }
  ];

  it("rejects the slot the texter did not confirm and accepts the one they did", async () => {
    const store = memoryStore({
      events: offers,
      texts: [{ at: "2026-11-15T11:05:00.000Z", text: "10:00 UTC works, please book it." }]
    });
    const wrong = await guardCustomerSmsBooking(store, { businessId: BIZ, startIso: ONE, now: NOW });
    expect(wrong.enforce).toBe(true);
    if (wrong.enforce) {
      expect(wrong.decision.allow).toBe(false);
      if (!wrong.decision.allow) expect(wrong.decision.data.confirmedSlotId).toBe("s1");
    }
    const right = await guardCustomerSmsBooking(store, {
      businessId: BIZ,
      startIso: "2026-11-16T10:00:00Z",
      slotId: "s1",
      now: NOW
    });
    expect(right).toMatchObject({ enforce: true, decision: { allow: true, slot: { id: "s1" } } });
  });

  it("does not enforce when the contact or the offer log is missing", async () => {
    expect(
      (await guardCustomerSmsBooking(memoryStore({ customers: null }), { businessId: BIZ, startIso: TEN })).enforce
    ).toBe(false);
    expect(
      (await guardCustomerSmsBooking(memoryStore({ customers: [] }), { businessId: BIZ, startIso: TEN })).enforce
    ).toBe(false);
    expect(
      (
        await guardCustomerSmsBooking(
          memoryStore({
            customers: [{ customerE164: PHONE }, { customerE164: "+15559990000" }]
          }),
          { businessId: BIZ, startIso: TEN, attendeePhone: "123" }
        )
      ).enforce
    ).toBe(false);
    const matched = memoryStore({
      customers: [{ customerE164: PHONE }, { customerE164: "+15559990000" }, { customerE164: "  " }],
      events: offers,
      texts: [{ at: "2026-11-15T11:05:00.000Z", text: "10:00 UTC works" }]
    });
    const seen: string[] = [];
    const load = matched.loadOfferEvents.bind(matched);
    matched.loadOfferEvents = async (businessId, phone) => {
      seen.push(phone);
      return load(businessId, phone);
    };
    expect(
      (await guardCustomerSmsBooking(matched, { businessId: BIZ, startIso: TEN, attendeePhone: "5551230000", now: NOW }))
        .enforce
    ).toBe(true);
    expect(seen).toEqual([PHONE]);
    expect(
      (await guardCustomerSmsBooking(memoryStore({ events: [] }), { businessId: BIZ, startIso: TEN })).enforce
    ).toBe(false);
    expect(
      (await guardCustomerSmsBooking(memoryStore({ events: null }), { businessId: BIZ, startIso: TEN })).enforce
    ).toBe(false);
    expect(
      (await guardCustomerSmsBooking(memoryStore({ texts: null, events: offers }), { businessId: BIZ, startIso: TEN }))
        .enforce
    ).toBe(false);
  });

  it("fails open when the store throws", async () => {
    const store = memoryStore();
    store.listProcessingCustomers = async () => {
      throw new Error("db down");
    };
    expect((await guardCustomerSmsBooking(store, { businessId: BIZ, startIso: TEN })).enforce).toBe(false);
    store.listProcessingCustomers = async () => {
      throw "db down";
    };
    expect((await guardCustomerSmsBooking(store, { businessId: BIZ, startIso: TEN })).enforce).toBe(false);
  });

  it("ignores a text with a bad timestamp", async () => {
    const store = memoryStore({
      events: offers,
      texts: [
        { at: "not-a-date", text: "13:00 works" },
        { at: "2026-11-15T11:05:00.000Z", text: "   " },
        { at: "2026-11-15T11:06:00.000Z", text: "10:00 UTC works" }
      ]
    });
    const decision = await guardCustomerSmsBooking(store, { businessId: BIZ, startIso: TEN, now: NOW });
    expect(decision).toMatchObject({ enforce: true, decision: { allow: true } });
  });
});

describe("rememberSmsOfferedSlots", () => {
  it("stamps ids, stores the offer, and keeps them stable on the next search", async () => {
    const store = memoryStore({ events: [] });
    const first = await rememberSmsOfferedSlots(
      store,
      BIZ,
      found([
        { startIso: TEN, endIso: "2026-11-16T10:30:00.000Z" },
        { startIso: ONE, endIso: "2026-11-16T13:30:00.000Z" }
      ]),
      NOW
    );
    expect(first.data).toMatchObject({
      slots: [
        { id: "s1", startIso: TEN },
        { id: "s2", startIso: ONE }
      ]
    });
    const second = await rememberSmsOfferedSlots(
      store,
      BIZ,
      found([{ startIso: ONE, endIso: "2026-11-16T13:30:00.000Z" }]),
      new Date("2026-11-15T12:05:00.000Z")
    );
    const slots = (second.data as { slots: Array<{ id: string }> }).slots;
    expect(slots[0].id).toBe("s2");
    expect(store.saved?.filter((event) => event.kind === "offer")).toHaveLength(2);
  });

  it("returns the result unchanged when there are no slots to remember", async () => {
    const plain = { ok: false, detail: "calendar_lookup_failed" };
    expect(await rememberSmsOfferedSlots(memoryStore(), BIZ, plain)).toEqual(plain);
    expect(await rememberSmsOfferedSlots(memoryStore(), BIZ, { ok: true, data: { slots: [] } })).toEqual({
      ok: true,
      data: { slots: [] }
    });
    expect(await rememberSmsOfferedSlots(memoryStore(), BIZ, { ok: true, data: { slots: [null, { startIso: 1 }] } })).toEqual({
      ok: true,
      data: { slots: [null, { startIso: 1 }] }
    });
    expect(await rememberSmsOfferedSlots(memoryStore(), BIZ, { ok: true, data: { slots: "nope" } })).toEqual({
      ok: true,
      data: { slots: "nope" }
    });
    expect(await rememberSmsOfferedSlots(memoryStore(), BIZ, { ok: true })).toEqual({ ok: true });
  });

  it("still returns stamped slots when the log cannot be saved", async () => {
    const many = memoryStore({
      customers: [{ customerE164: PHONE }, { customerE164: "+15559990000" }]
    });
    const stamped = await rememberSmsOfferedSlots(
      many,
      BIZ,
      found([{ startIso: TEN, endIso: "2026-11-16T10:30:00.000Z" }])
    );
    expect(stamped.data).toMatchObject({ slots: [{ id: "s1" }] });
    expect(many.saved).toEqual([]);

    const unsaved = memoryStore({ save: false });
    const result = await rememberSmsOfferedSlots(
      unsaved,
      BIZ,
      found([{ startIso: TEN, endIso: "2026-11-16T10:30:00.000Z" }]),
      NOW
    );
    expect(result.data).toMatchObject({ slots: [{ id: "s1" }] });

    const broken = memoryStore();
    broken.listProcessingCustomers = async () => {
      throw new Error("nope");
    };
    const brokenText = memoryStore();
    brokenText.listProcessingCustomers = async () => {
      throw "nope";
    };
    const unread = memoryStore();
    unread.listProcessingCustomers = async () => null;
    const recovered = await rememberSmsOfferedSlots(
      broken,
      BIZ,
      found([{ startIso: TEN, endIso: "2026-11-16T10:30:00.000Z" }])
    );
    expect(recovered.data).toMatchObject({ slots: [{ id: "s1" }] });
    const recoveredText = await rememberSmsOfferedSlots(
      brokenText,
      BIZ,
      found([{ startIso: TEN, endIso: "2026-11-16T10:30:00.000Z" }])
    );
    expect(recoveredText.data).toMatchObject({ slots: [{ id: "s1" }] });
    const unstamped = await rememberSmsOfferedSlots(
      unread,
      BIZ,
      found([{ startIso: TEN, endIso: "2026-11-16T10:30:00.000Z" }])
    );
    expect(unstamped.data).toMatchObject({ slots: [{ id: "s1" }] });
    const noZone = await rememberSmsOfferedSlots(memoryStore({ events: [] }), BIZ, {
      ok: true,
      data: { timezone: "  ", slots: [{ startIso: TEN, endIso: "2026-11-16T10:30:00.000Z" }] }
    });
    expect((noZone.data as unknown as { slots: Array<{ id: string }> }).slots[0].id).toBe("s1");
  });

  it("drops the oldest offers once the log is full", async () => {
    const prior: SlotReplayEvent[] = Array.from({ length: 40 }, (_, index) => ({
      kind: "offer" as const,
      order: index,
      at: new Date(NOW.getTime() - (40 - index) * 1000).toISOString(),
      slots: [{ id: `s${index}`, startIso: TEN, endIso: "2026-11-16T10:30:00.000Z" }]
    }));
    const store = memoryStore({ events: prior });
    await rememberSmsOfferedSlots(
      store,
      BIZ,
      found([{ startIso: ONE, endIso: "2026-11-16T13:30:00.000Z" }]),
      NOW
    );
    expect(store.saved).toHaveLength(40);
    const last = store.saved?.[39];
    expect(last && last.kind === "offer" && last.slots[0].startIso).toBe(ONE);
  });

  it("stamps without saving when the existing log cannot be read", async () => {
    const store = memoryStore({ events: null });
    const result = await rememberSmsOfferedSlots(
      store,
      BIZ,
      found([{ startIso: TEN, endIso: "2026-11-16T10:30:00.000Z" }])
    );
    expect(result.data).toMatchObject({ slots: [{ id: "s1" }] });
  });
});

describe("supabaseSmsSlotStore", () => {
  function client(result: { data: unknown; error: { message: string } | null }) {
    const calls: string[] = [];
    const builder: Record<string, unknown> = {};
    const self = () => builder;
    for (const name of ["select", "eq", "is", "in", "order", "limit"]) {
      builder[name] = (...args: unknown[]) => {
        calls.push(`${name}:${JSON.stringify(args)}`);
        return builder;
      };
    }
    builder.maybeSingle = () => Promise.resolve(result);
    builder.upsert = () => Promise.resolve(result);
    builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve(result).then(resolve, reject);
    return {
      calls,
      from(table: string) {
        calls.push(`from:${table}`);
        return builder;
      },
      self
    };
  }

  it("reads processing customers and recent texts", async () => {
    const db = client({
      data: [
        { customer_e164: PHONE },
        { customer_e164: "  " },
        null,
        { created_at: "2026-11-15T11:00:00.000Z", burst_text: "10:00 works" },
        { created_at: "2026-11-15T11:01:00.000Z", payload: {} },
        "skip"
      ],
      error: null
    });
    const store = supabaseSmsSlotStore(db as never);
    expect(await store.listProcessingCustomers(BIZ)).toEqual([{ customerE164: PHONE }]);
    expect(db.calls.some((call) => call.startsWith("is:"))).toBe(true);
    const texts = await store.listRecentCustomerTexts(BIZ, PHONE);
    expect(texts).toEqual([{ at: "2026-11-15T11:00:00.000Z", text: "10:00 works" }]);
  });

  it("returns null on a read error and an empty list when the payload is not an array", async () => {
    const failed = supabaseSmsSlotStore(client({ data: null, error: { message: "nope" } }) as never);
    expect(await failed.listProcessingCustomers(BIZ)).toBeNull();
    expect(await failed.listRecentCustomerTexts(BIZ, PHONE)).toBeNull();
    expect(await failed.loadOfferEvents(BIZ, PHONE)).toBeNull();
    expect(await failed.saveOfferEvents(BIZ, PHONE, [])).toBe(false);

    const empty = supabaseSmsSlotStore(client({ data: { events: "nope" }, error: null }) as never);
    expect(await empty.listProcessingCustomers(BIZ)).toEqual([]);
    expect(await empty.listRecentCustomerTexts(BIZ, PHONE)).toEqual([]);
    expect(await empty.loadOfferEvents(BIZ, PHONE)).toEqual([]);
    const missing = supabaseSmsSlotStore(client({ data: null, error: null }) as never);
    expect(await missing.loadOfferEvents(BIZ, PHONE)).toEqual([]);
  });

  it("keeps real offer events and drops junk", async () => {
    const db = client({
      data: {
        events: [
          null,
          { kind: "caller", order: 1, at: "t", text: "hi" },
          { kind: "offer", order: "x", at: "t", slots: [] },
          {
            kind: "offer",
            order: 2,
            at: "t2",
            timezone: "UTC",
            slots: [
              { id: "s1", startIso: TEN, endIso: "2026-11-16T10:30:00.000Z" },
              { id: 1 },
              null
            ]
          },
          {
            kind: "offer",
            order: 3,
            at: "t3",
            slots: [{ id: "s2", startIso: ONE, endIso: "2026-11-16T13:30:00.000Z" }]
          }
        ]
      },
      error: null
    });
    const events = await supabaseSmsSlotStore(db as never).loadOfferEvents(BIZ, PHONE);
    expect(events).toEqual([
      {
        kind: "offer",
        order: 2,
        at: "t2",
        timezone: "UTC",
        slots: [{ id: "s1", startIso: TEN, endIso: "2026-11-16T10:30:00.000Z" }]
      },
      {
        kind: "offer",
        order: 3,
        at: "t3",
        slots: [{ id: "s2", startIso: ONE, endIso: "2026-11-16T13:30:00.000Z" }]
      }
    ]);
  });

  it("wraps the service client", async () => {
    const db = client({ data: [], error: null });
    const store = smsSlotStoreFromClient(db as never);
    expect(await store.listProcessingCustomers(BIZ)).toEqual([]);
  });
});

describe("logger path", () => {
  it("does not throw when remember logs a save failure", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = memoryStore({ save: false });
    await rememberSmsOfferedSlots(store, BIZ, found([{ startIso: TEN, endIso: "2026-11-16T10:30:00.000Z" }]));
    expect(true).toBe(true);
  });
});
