import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  appendSpokenTurn,
  appendToolOffer,
  eventsWithHistory,
  loadChannelSlotEvents,
  saveChannelSlotEvents
} from "@/lib/calendar-tools/booking-slot-conversation";
import type { SlotReplayEvent } from "@/lib/calendar-tools/booking-slot-choice";
import type { SmsSlotStore } from "@/lib/calendar-tools/booking-slot-sms";

const NOW = new Date("2026-11-15T12:00:00.000Z");
const TEN = "2026-11-16T10:00:00.000Z";
const ONE = "2026-11-16T13:00:00.000Z";

describe("conversation slot log", () => {
  it("appends a spoken turn once, and a new menu from find-slots or a failed book", () => {
    const first = appendSpokenTurn([], "caller", "  ten works  ", NOW);
    expect(first).toEqual([
      { kind: "caller", order: NOW.getTime(), at: NOW.toISOString(), text: "ten works" }
    ]);
    expect(appendSpokenTurn(first, "caller", "ten works", NOW)).toBe(first);
    expect(appendSpokenTurn(first, "caller", "   ", NOW)).toBe(first);
    const many: SlotReplayEvent[] = Array.from({ length: 40 }, (_, index) => ({
      kind: "caller" as const,
      order: index,
      at: NOW.toISOString(),
      text: `turn ${index}`
    }));
    expect(appendSpokenTurn(many, "assistant", "one more", NOW)).toHaveLength(40);

    const found = appendToolOffer(
      first,
      "webchat_calendar_find_slots",
      { ok: true, data: { timezone: " UTC ", slots: [{ startIso: TEN, endIso: "2026-11-16T10:30:00.000Z" }] } },
      NOW
    );
    expect(found[1]).toMatchObject({ kind: "offer", slots: [{ id: "s1", startIso: TEN }] });
    expect(appendToolOffer(found, "webchat_calendar_find_slots", { ok: true, detail: "setmore_link_only" }, NOW)).toBe(found);
    expect(appendToolOffer(found, "calendar_find_slots", { ok: true, data: { slots: [] } }, NOW)).toBe(found);
    expect(appendToolOffer(found, "nope", null, NOW)).toBe(found);

    const alternatives = appendToolOffer(
      found,
      "calendar_book_appointment",
      { ok: false, detail: "slot_unavailable", data: { slots: [{ startIso: ONE, endIso: "2026-11-16T13:30:00.000Z" }] } },
      new Date(NOW.getTime() + 1000)
    );
    expect(alternatives[alternatives.length - 1]).toMatchObject({
      kind: "offer",
      slots: [{ id: "s2", startIso: ONE }]
    });
  });

  it("merges saved offers with the thread and skips rows that are not speech", () => {
    const stored: SlotReplayEvent[] = [
      {
        kind: "offer",
        order: 2,
        at: "2026-11-15T12:00:01.000Z",
        slots: [{ id: "s1", startIso: TEN, endIso: "2026-11-16T10:30:00.000Z" }]
      },
      { kind: "caller", order: 9, at: "t", text: "ignored, history wins" }
    ];
    const merged = eventsWithHistory(stored, [
      { role: "owner", content: "internal", created_at: "2026-11-15T11:00:00.000Z" },
      { role: "user", content: "  ", created_at: "2026-11-15T11:01:00.000Z" },
      { role: "user", content: "Friday", created_at: "not-a-date" },
      { role: "assistant", content: "So 10:00 UTC tomorrow. Does that work?", created_at: "2026-11-15T12:00:02.000Z" },
      { role: "user", content: "yes", created_at: "2026-11-15T12:00:03.000Z" }
    ]);
    expect(merged.map((event) => event.kind)).toEqual(["offer", "assistant", "caller"]);
    const same = "2026-11-15T12:00:00.000Z";
    const tied = eventsWithHistory(
      [{ kind: "offer", order: Date.parse(same), at: same, slots: [{ id: "s1", startIso: TEN, endIso: ONE }] }],
      [{ role: "user", content: "yes", created_at: same }]
    );
    expect(tied.map((event) => event.kind)).toEqual(["offer", "caller"]);
    const bothSpoken = eventsWithHistory([], [
      { role: "user", content: "yes", created_at: same },
      { role: "assistant", content: "ok", created_at: same }
    ]);
    expect(bothSpoken).toHaveLength(2);
    const blankZone = appendToolOffer(
      [],
      "calendar_find_slots",
      { ok: true, data: { timezone: "   ", slots: [{ startIso: TEN, endIso: "2026-11-16T10:30:00.000Z" }] } },
      NOW
    );
    expect(blankZone[0]).not.toHaveProperty("timezone");
  });

  it("loads and saves through an injected store, and through the service client", async () => {
    const saved: unknown[] = [];
    const store: SmsSlotStore = {
      async listProcessingCustomers() { return []; },
      async listRecentCustomerTexts() { return []; },
      async loadOfferEvents() { return null; },
      async saveOfferEvents(_b, _k, events) {
        saved.push(events);
        return true;
      }
    };
    expect(await loadChannelSlotEvents("b", "webchat", "sess", store)).toEqual([]);
    expect(await saveChannelSlotEvents("b", "messenger", "conv", [], store)).toBe(true);
    expect(saved).toEqual([[]]);

    const builder: Record<string, unknown> = {};
    const chain = () => builder;
    for (const name of ["select", "eq", "limit", "order", "is", "in"]) builder[name] = chain;
    builder.maybeSingle = async () => ({ data: { events: [], updated_at: new Date().toISOString() }, error: null });
    builder.upsert = async () => ({ error: null });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue({ from: () => builder } as never);
    expect(await loadChannelSlotEvents("b", "webchat", "sess")).toEqual([]);
    expect(await saveChannelSlotEvents("b", "webchat", "sess", [])).toBe(true);
  });
});

beforeEach(() => {
  vi.clearAllMocks();
});
