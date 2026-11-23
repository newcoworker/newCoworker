import { describe, expect, it, vi } from "vitest";
import {
  pruneBookingSlotChoice,
  rememberSmsOfferedSlots,
  smsSlotEventsForBooking,
  smsSlotStoreFromClient,
  type SmsSlotStore,
  type SmsToolResult
} from "@/lib/calendar-tools/booking-slot-sms";

type ProcessingCustomer = { customerE164: string; startedAt?: string | null };
type CustomerText = { at: string; text: string };
import { decideBookedSlot, type SlotReplayEvent } from "@/lib/calendar-tools/booking-slot-choice";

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
      return seed?.customers === undefined
        ? [{ customerE164: PHONE, startedAt: NOW.toISOString() }]
        : seed.customers;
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

function textClient(rows: unknown[]) {
  const builder: Record<string, unknown> = {};
  const chain = () => builder;
  for (const name of ["select", "eq", "is", "in", "order", "limit"]) builder[name] = chain;
  builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
    Promise.resolve({ data: rows, error: null }).then(resolve, reject);
  return { from: () => builder };
}

async function guardCustomerSmsBooking(
  store: SmsSlotStore,
  args: { businessId: string; attendeePhone?: string | null; slotId?: string | null; startIso: string; now?: Date }
) {
  const events = await smsSlotEventsForBooking(store, args);
  if (!events) return { enforce: false as const };
  return {
    enforce: true as const,
    decision: decideBookedSlot(events, { slotId: args.slotId, startIso: args.startIso }, args.now)
  };
}

describe("customer text through the store", () => {
  it("reads the burst, the payload, and an RCS suggestion, and skips a folded bubble", async () => {
    const rows = [
      { created_at: "2026-11-15T11:00:00.000Z", last_error: "coalesced_into:abc", burst_text: "ignored" },
      { created_at: "2026-11-15T11:01:00.000Z", burst_text: "  10:00 works  " },
      { created_at: "2026-11-15T11:02:00.000Z", payload: { data: { payload: { text: " hi " } } } },
      { created_at: "2026-11-15T11:03:00.000Z", payload: { data: { payload: { body: " body " } } } },
      { created_at: "2026-11-15T11:04:00.000Z", payload: { data: { payload: { body: { text: " nested " } } } } },
      {
        created_at: "2026-11-15T11:05:00.000Z",
        payload: { data: { payload: { body: { suggestion_response: { text: " 1pm " } } } } }
      },
      { created_at: "2026-11-15T11:06:00.000Z", payload: { data: { payload: { body: { text: "   " } } } } },
      { created_at: "2026-11-15T11:07:00.000Z" },
      { created_at: "2026-11-15T11:08:00.000Z", payload: { nope: true } },
      { created_at: "2026-11-15T11:09:00.000Z", payload: { data: { payload: "x" } } },
      { created_at: "2026-11-15T11:10:00.000Z", payload: null },
      { created_at: "2026-11-15T11:11:00.000Z", payload: { data: { payload: { body: "   " } } } },
      {
        created_at: "2026-11-15T11:12:00.000Z",
        payload: { data: { payload: { body: { suggestion_response: { text: "  " } } } } }
      },
      { burst_text: "no stamp" }
    ];
    const texts = await smsSlotStoreFromClient(textClient(rows) as never).listRecentCustomerTexts(BIZ, PHONE);
    expect(texts?.map((row) => row.text)).toEqual(["1pm", "nested", "body", "hi", "10:00 works"]);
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
            customers: [
              { customerE164: PHONE, startedAt: NOW.toISOString() },
              { customerE164: "+15559990000", startedAt: NOW.toISOString() }
            ]
          }),
          { businessId: BIZ, startIso: TEN, attendeePhone: "123", now: NOW }
        )
      ).enforce
    ).toBe(false);
    const matched = memoryStore({
      customers: [
        { customerE164: PHONE, startedAt: NOW.toISOString() },
        { customerE164: "+15559990000", startedAt: NOW.toISOString() },
        { customerE164: "  ", startedAt: NOW.toISOString() }
      ],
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
      (await guardCustomerSmsBooking(memoryStore({ events: null }), { businessId: BIZ, startIso: TEN, now: NOW })).enforce
    ).toBe(false);
    expect(
      (
        await guardCustomerSmsBooking(memoryStore({ texts: null, events: offers }), {
          businessId: BIZ,
          startIso: TEN,
          now: NOW
        })
      ).enforce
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
      customers: [
        { customerE164: PHONE, startedAt: NOW.toISOString() },
        { customerE164: "+15559990000", startedAt: NOW.toISOString() }
      ]
    });
    const stamped = await rememberSmsOfferedSlots(
      many,
      BIZ,
      found([{ startIso: TEN, endIso: "2026-11-16T10:30:00.000Z" }]),
      NOW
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
        { customer_e164: PHONE, processing_started_at: "2026-11-15T11:00:00.000Z" },
        { customer_e164: "+15550001111", processing_started_at: 4 },
        { customer_e164: "  " },
        null,
        { created_at: "2026-11-15T11:00:00.000Z", burst_text: "10:00 works" },
        { created_at: "2026-11-15T11:01:00.000Z", payload: {} },
        "skip"
      ],
      error: null
    });
    const store = smsSlotStoreFromClient(db as never);
    expect(await store.listProcessingCustomers(BIZ)).toEqual([
      { customerE164: PHONE, startedAt: "2026-11-15T11:00:00.000Z" },
      { customerE164: "+15550001111", startedAt: null }
    ]);
    expect(db.calls.some((call) => call.startsWith("is:"))).toBe(true);
    const texts = await store.listRecentCustomerTexts(BIZ, PHONE);
    expect(texts).toEqual([{ at: "2026-11-15T11:00:00.000Z", text: "10:00 works" }]);
  });

  it("returns null on a read error and an empty list when the payload is not an array", async () => {
    const failed = smsSlotStoreFromClient(client({ data: null, error: { message: "nope" } }) as never);
    expect(await failed.listProcessingCustomers(BIZ)).toBeNull();
    expect(await failed.listRecentCustomerTexts(BIZ, PHONE)).toBeNull();
    expect(await failed.loadOfferEvents(BIZ, PHONE)).toBeNull();
    expect(await failed.saveOfferEvents(BIZ, PHONE, [])).toBe(false);

    const empty = smsSlotStoreFromClient(client({ data: { events: "nope" }, error: null }) as never);
    expect(await empty.listProcessingCustomers(BIZ)).toEqual([]);
    expect(await empty.listRecentCustomerTexts(BIZ, PHONE)).toEqual([]);
    expect(await empty.loadOfferEvents(BIZ, PHONE)).toEqual([]);
    const missing = smsSlotStoreFromClient(client({ data: null, error: null }) as never);
    expect(await missing.loadOfferEvents(BIZ, PHONE)).toEqual([]);
  });

  it("keeps real offer events and drops junk", async () => {
    const db = client({
      data: {
        events: [
          null,
          { kind: "caller", order: 1, at: "t", text: "hi" },
          { kind: "assistant", order: 4, at: "t4", text: "So 10:00. Does that work?" },
          { kind: "assistant", order: 5, at: "t5", text: "   " },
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
    const events = await smsSlotStoreFromClient(db as never).loadOfferEvents(BIZ, PHONE);
    expect(events).toEqual([
      { kind: "caller", order: 1, at: "t", text: "hi" },
      { kind: "assistant", order: 4, at: "t4", text: "So 10:00. Does that work?" },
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

describe("fresh customers and retention", () => {
  it("ignores a stale processing job when no phone was given", async () => {
    const stale = new Date(NOW.getTime() - 6 * 60 * 1000).toISOString();
    const offers: SlotReplayEvent[] = [
      {
        kind: "offer",
        order: 1,
        at: "t",
        slots: [{ id: "s1", startIso: TEN, endIso: "2026-11-16T10:30:00.000Z" }]
      }
    ];
    const texts = [{ at: "2026-11-15T11:00:00.000Z", text: "10:00 UTC works" }];
    const future = memoryStore({
      customers: [{ customerE164: PHONE, startedAt: new Date(NOW.getTime() + 60_000).toISOString() }],
      events: offers,
      texts
    });
    // A stamp 60s in the future is cross-host skew, not a job that has
    // not started: processing_started_at is only ever SQL now() at claim.
    const futureEvents = await smsSlotEventsForBooking(future, { businessId: BIZ, now: NOW });
    expect(futureEvents?.some((event) => event.kind === "caller")).toBe(true);
    const mixed = memoryStore({
      customers: [
        { customerE164: PHONE, startedAt: stale },
        { customerE164: "+15559990000", startedAt: NOW.toISOString() }
      ],
      events: offers,
      texts
    });
    const events = await smsSlotEventsForBooking(mixed, { businessId: BIZ, now: NOW });
    expect(events?.some((event) => event.kind === "caller")).toBe(true);
    const store = memoryStore({
      customers: [{ customerE164: PHONE, startedAt: stale }],
      events: [
        {
          kind: "offer",
          order: 1,
          at: "t",
          slots: [{ id: "s1", startIso: TEN, endIso: "2026-11-16T10:30:00.000Z" }]
        }
      ],
      texts: [{ at: "2026-11-15T11:00:00.000Z", text: "nope" }]
    });
    expect(await smsSlotEventsForBooking(store, { businessId: BIZ, now: NOW })).toBeNull();
    const emptyMenu = memoryStore({
      customers: [{ customerE164: PHONE, startedAt: NOW.toISOString() }],
      events: [{ kind: "offer", order: 1, at: "t", slots: [] }],
      texts: [{ at: "2026-11-15T11:00:00.000Z", text: "10:00 works" }]
    });
    expect(await smsSlotEventsForBooking(emptyMenu, { businessId: BIZ, now: NOW })).toBeNull();
  });

  it("saves the offer when the processing job started a millisecond after now (clock skew)", async () => {
    // Reproducer for the tests/api-rowboat-tool-call-route.test.ts:806 flake:
    // the fake DB stamps processing_started_at when the query resolves,
    // after the route captured its own now. If the clock ticks between
    // the two, the stamp lands 1ms in the future. A future stamp is
    // cross-host skew, not a job that has not started yet, so the offer
    // must still be saved.
    const store = memoryStore({
      customers: [{ customerE164: PHONE, startedAt: new Date(NOW.getTime() + 1).toISOString() }],
      events: []
    });
    const result = await rememberSmsOfferedSlots(
      store,
      BIZ,
      {
        ok: false,
        detail: "slot_unavailable",
        data: { slots: [{ startIso: ONE, endIso: "2026-11-16T13:30:00.000Z" }] }
      },
      NOW,
      PHONE
    );
    expect(result.detail).toBe("slot_unavailable");
    expect(store.saved?.[0]).toMatchObject({ kind: "offer", slots: [{ id: "s1", startIso: ONE }] });
  });

  it("ignores a processing job with no start time when no phone was given", async () => {
    const offers: SlotReplayEvent[] = [
      {
        kind: "offer",
        order: 1,
        at: "t",
        slots: [{ id: "s1", startIso: TEN, endIso: "2026-11-16T10:30:00.000Z" }]
      }
    ];
    const texts = [{ at: "2026-11-15T11:00:00.000Z", text: "10:00 UTC works" }];
    const missing = memoryStore({
      customers: [{ customerE164: PHONE }, { customerE164: "+15559990000", startedAt: null }],
      events: offers,
      texts
    });
    expect(await smsSlotEventsForBooking(missing, { businessId: BIZ, now: NOW })).toBeNull();
  });

  it("treats a failed booking's alternatives as the new offer", async () => {
    const store = memoryStore({ events: [] });
    const result = await rememberSmsOfferedSlots(
      store,
      BIZ,
      {
        ok: false,
        detail: "slot_unavailable",
        data: { slots: [{ startIso: ONE, endIso: "2026-11-16T13:30:00.000Z" }] }
      },
      NOW
    );
    expect(result.detail).toBe("slot_unavailable");
    expect(store.saved?.[0]).toMatchObject({ kind: "offer", slots: [{ id: "s1", startIso: ONE }] });
  });

  it("saves a failed book's alternatives to the attendee's log when two conversations are processing", async () => {
    const OTHER = "+15559990000";
    const logs = new Map<string, SlotReplayEvent[]>([
      [PHONE, []],
      [OTHER, []]
    ]);
    const savedFor: string[] = [];
    const store: SmsSlotStore = {
      async listProcessingCustomers() {
        return [
          { customerE164: PHONE, startedAt: NOW.toISOString() },
          { customerE164: OTHER, startedAt: NOW.toISOString() }
        ];
      },
      async listRecentCustomerTexts() {
        return [{ at: "2026-11-15T11:05:00.000Z", text: "1pm works, please book it." }];
      },
      async loadOfferEvents(_businessId, phone) {
        return logs.get(phone) ?? [];
      },
      async saveOfferEvents(_businessId, phone, events) {
        savedFor.push(phone);
        logs.set(phone, [...events]);
        return true;
      }
    };
    const failedBook = {
      ok: false,
      detail: "slot_unavailable",
      data: { timezone: "UTC", slots: [{ startIso: ONE, endIso: "2026-11-16T13:30:00.000Z" }] }
    };
    // Without the attendee phone, two fresh jobs mean no single texter and
    // the alternatives are stamped but never saved. (A failed book's
    // returned slots carry no ids; only the saved log is stamped.)
    const unsaved = await rememberSmsOfferedSlots(store, BIZ, failedBook, NOW);
    expect(unsaved.detail).toBe("slot_unavailable");
    expect(unsaved.data).toMatchObject({ slots: [{ startIso: ONE }] });
    expect(savedFor).toEqual([]);

    const result = await rememberSmsOfferedSlots(store, BIZ, failedBook, NOW, PHONE);
    expect(result.detail).toBe("slot_unavailable");
    expect(result.data).toMatchObject({ slots: [{ startIso: ONE }] });
    expect(savedFor).toEqual([PHONE]);
    expect(logs.get(PHONE)).toMatchObject([{ kind: "offer", slots: [{ id: "s1", startIso: ONE }] }]);
    expect(logs.get(OTHER)).toEqual([]);

    // The guard now knows the new offer for this texter, so booking the
    // 1pm alternative they were just offered is allowed.
    const decision = await guardCustomerSmsBooking(store, {
      businessId: BIZ,
      attendeePhone: PHONE,
      startIso: ONE,
      now: NOW
    });
    expect(decision).toMatchObject({ enforce: true, decision: { allow: true, slot: { id: "s1" } } });
  });

  it("drops a log older than seven days and prunes the table", async () => {
    const old = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000 - 1000).toISOString();
    const builder: Record<string, unknown> = {};
    const chain = () => builder;
    for (const name of ["select", "eq", "is", "in", "order", "limit"]) builder[name] = chain;
    builder.maybeSingle = () =>
      Promise.resolve({
        data: {
          updated_at: old,
          events: [{ kind: "offer", order: 1, at: "t", slots: [{ id: "s1", startIso: TEN, endIso: ONE }] }]
        },
        error: null
      });
    const store = smsSlotStoreFromClient({ from: () => builder } as never);
    expect(await store.loadOfferEvents(BIZ, PHONE)).toEqual([]);

    const deleted: string[] = [];
    const pruneBuilder = {
      delete: () => ({
        lt: (column: string, value: string) => {
          deleted.push(`${column}:${value}`);
          return {
            select: async () => ({ data: [{ business_id: BIZ }, { business_id: BIZ }], error: null })
          };
        }
      })
    };
    const count = await pruneBookingSlotChoice({ from: () => pruneBuilder }, NOW);
    expect(count).toBe(2);
    expect(
      await pruneBookingSlotChoice({
        from: () => ({
          delete: () => ({
            lt: () => ({ select: async () => ({ data: { nope: true }, error: null }) })
          })
        })
      })
    ).toBe(0);
    expect(deleted[0].startsWith("updated_at:")).toBe(true);
    await expect(
      pruneBookingSlotChoice(
        {
          from: () => ({
            delete: () => ({
              lt: () => ({ select: async () => ({ data: null, error: { message: "locked" } }) })
            })
          })
        },
        NOW
      )
    ).rejects.toThrow("pruneBookingSlotChoice: locked");
  });
});

describe("logger path", () => {
  it("does not throw when remember logs a save failure", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = memoryStore({ save: false });
    await rememberSmsOfferedSlots(
      store,
      BIZ,
      found([{ startIso: TEN, endIso: "2026-11-16T10:30:00.000Z" }]),
      NOW
    );
    expect(true).toBe(true);
  });
});
