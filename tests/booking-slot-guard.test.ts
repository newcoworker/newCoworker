import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/admin/platform-settings", () => ({
  getAdminPlatformSetting: vi.fn(async () => ({ mode: "log" }))
}));
import { getAdminPlatformSetting } from "@/lib/admin/platform-settings";
import { enforceBookingSlot } from "@/lib/calendar-tools/booking-slot-guard";
import type { SlotReplayEvent } from "@/lib/calendar-tools/booking-slot-choice";

const BIZ = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const NOW = new Date("2026-11-15T12:00:00.000Z");
const TEN = "2026-11-16T10:00:00.000Z";
const ONE = "2026-11-16T13:00:00.000Z";

const events: SlotReplayEvent[] = [
  {
    kind: "offer",
    order: 1,
    at: "2026-11-15T11:00:00.000Z",
    timezone: "UTC",
    slots: [
      { id: "s1", startIso: TEN, endIso: "2026-11-16T10:30:00.000Z" },
      { id: "s2", startIso: ONE, endIso: "2026-11-16T13:30:00.000Z" }
    ]
  },
  { kind: "caller", order: 2, at: "2026-11-15T11:05:00.000Z", text: "10:00 UTC works" }
];

describe("booking slot rollout", () => {
  it("stays log-only unless the row says enforce for this tenant", async () => {
    const book = (raw: unknown) =>
      enforceBookingSlot(
        BIZ,
        { events, startIso: ONE, endIso: "2026-11-16T13:30:00.000Z", now: NOW },
        { readSetting: async () => raw }
      );
    expect((await book(null)).book).toBe(true);
    expect((await book({ mode: "log" })).book).toBe(true);
    expect((await book({ mode: "enforce" })).book).toBe(true);
    expect((await book({ mode: "enforce", business_ids: "nope" })).book).toBe(true);
    expect((await book({ mode: "enforce", business_ids: [OTHER] })).book).toBe(true);
    expect((await book({ mode: "enforce", all_businesses: true })).book).toBe(false);
    expect((await book({ mode: "enforce", business_ids: [BIZ] })).book).toBe(false);
  });
});

describe("enforceBookingSlot", () => {
  it("books the confirmed instant and leaves a log-only mismatch alone", async () => {
    const confirmed = await enforceBookingSlot(BIZ, {
      events,
      startIso: "2026-11-16T10:00:00Z",
      endIso: "2026-11-16T10:30:00Z",
      now: NOW
    });
    expect(confirmed).toEqual({
      book: true,
      startIso: TEN,
      endIso: "2026-11-16T10:30:00.000Z"
    });

    const logged = await enforceBookingSlot(
      BIZ,
      { events, startIso: ONE, endIso: "2026-11-16T13:30:00.000Z", slotId: "s2", now: NOW },
      { readSetting: async () => ({ mode: "log" }) }
    );
    expect(logged).toEqual({ book: true, startIso: ONE, endIso: "2026-11-16T13:30:00.000Z" });
  });

  it("refuses when the tenant is enrolled, and stays log-only if settings cannot be read", async () => {
    const refused = await enforceBookingSlot(
      BIZ,
      { events, startIso: ONE, endIso: "2026-11-16T13:30:00.000Z", now: NOW },
      { readSetting: async (key) => {
        expect(key).toBe("booking_slot_guard");
        return { mode: "enforce", business_ids: [BIZ] };
      } }
    );
    expect(refused.book).toBe(false);
    if (!refused.book) {
      expect(refused.result.detail).toBe("slot_not_confirmed");
      expect(refused.result.data.confirmedSlotId).toBe("s1");
    }

    const open = await enforceBookingSlot(
      BIZ,
      { events, startIso: ONE, endIso: "2026-11-16T13:30:00.000Z", now: NOW },
      { readSetting: async () => { throw new Error("down"); } }
    );
    expect(open).toEqual({ book: true, startIso: ONE, endIso: "2026-11-16T13:30:00.000Z" });

    const openText = await enforceBookingSlot(
      BIZ,
      { events, startIso: ONE, endIso: "2026-11-16T13:30:00.000Z", now: NOW },
      { readSetting: async () => { throw "down"; } }
    );
    expect(openText.book).toBe(true);
  });

  it("does not check settings when nothing was offered, and voice refuses an empty log once enforced", async () => {
    const open = await enforceBookingSlot(BIZ, {
      events: [],
      startIso: ONE,
      endIso: "2026-11-16T13:30:00.000Z"
    });
    expect(open).toEqual({ book: true, startIso: ONE, endIso: "2026-11-16T13:30:00.000Z" });

    const voice = await enforceBookingSlot(
      BIZ,
      { events: [], refuseWithoutOffers: true, startIso: ONE, endIso: "2026-11-16T13:30:00.000Z" },
      { readSetting: async () => ({ mode: "enforce", all_businesses: true }) }
    );
    expect(voice.book).toBe(false);
  });

  it("logs would_refuse through the platform setting reader", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const readSetting = vi.fn(async () => null);
    const result = await enforceBookingSlot(
      BIZ,
      { events, startIso: ONE, endIso: "2026-11-16T13:30:00.000Z", now: NOW },
      { readSetting }
    );
    expect(result.book).toBe(true);
    expect(readSetting).toHaveBeenCalledWith("booking_slot_guard");

    const fromSettings = await enforceBookingSlot(BIZ, {
      events,
      startIso: ONE,
      endIso: "2026-11-16T13:30:00.000Z",
      now: NOW
    });
    expect(fromSettings.book).toBe(true);
    expect(getAdminPlatformSetting).toHaveBeenCalledWith("booking_slot_guard");
  });
});
