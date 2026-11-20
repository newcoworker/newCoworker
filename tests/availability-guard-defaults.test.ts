import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/calendar-tools/handlers", () => ({
  findCalendarSlots: vi.fn()
}));
vi.mock("@/lib/booking-page/service", () => ({
  listSlotsForBusiness: vi.fn()
}));
vi.mock("@/lib/db/businesses", () => ({
  getBusinessTimezone: vi.fn()
}));

import { findCalendarSlots } from "@/lib/calendar-tools/handlers";
import { listSlotsForBusiness } from "@/lib/booking-page/service";
import { getBusinessTimezone } from "@/lib/db/businesses";
import { guardOutgoingTimeConfirmation } from "@/lib/calendar-tools/availability-guard";

const ASK = "Perhaps 5pm PST?";
const CONFIRM = "That time works for James.";
const NOW = new Date("2026-10-26T15:29:00.000Z");
const OPEN = "2026-10-27T00:00:00.000Z";

describe("availability guard default dependencies", () => {
  beforeEach(() => {
    vi.mocked(findCalendarSlots).mockReset();
    vi.mocked(listSlotsForBusiness).mockReset();
    vi.mocked(getBusinessTimezone).mockReset();
  });

  it("uses the platform calendar lookup and the stored business timezone", async () => {
    vi.mocked(getBusinessTimezone).mockResolvedValue("America/New_York");
    vi.mocked(findCalendarSlots).mockResolvedValue({
      ok: true,
      data: { provider: "google", slots: [{ startIso: OPEN, endIso: OPEN }] }
    });
    const result = await guardOutgoingTimeConfirmation({
      businessId: "11111111-1111-4111-8111-111111111111",
      reply: CONFIRM,
      customerText: ASK,
      now: NOW
    });
    expect(getBusinessTimezone).toHaveBeenCalled();
    expect(findCalendarSlots).toHaveBeenCalled();
    expect(result.rewritten).toBe(false);
  });

  it("uses the native booking page when the default lookup says nothing is connected", async () => {
    vi.mocked(getBusinessTimezone).mockResolvedValue("America/Los_Angeles");
    vi.mocked(findCalendarSlots).mockResolvedValue({ ok: false, detail: "calendar_not_connected" });
    vi.mocked(listSlotsForBusiness).mockResolvedValue({
      ok: true,
      timezone: "America/Los_Angeles",
      durationMinutes: 30,
      slots: [{ startIso: "2026-10-27T13:00:00.000Z", endIso: "2026-10-27T13:30:00.000Z" }]
    });
    const result = await guardOutgoingTimeConfirmation({
      businessId: "11111111-1111-4111-8111-111111111111",
      reply: CONFIRM,
      customerText: ASK,
      now: NOW
    });
    expect(listSlotsForBusiness).toHaveBeenCalled();
    expect(result.rewritten).toBe(true);
    expect(result.reply.toLowerCase()).not.toContain("that time works");
  });

  it("never fires a lead-accepted alert from owner chat, even when the reply is rewritten", async () => {
    // JBB Healthcare, Nov 2026: an owner-chat turn fired "A lead accepted
    // a time" although no lead accepted anything. Owner chat still gets
    // the rewrite for a genuine operational ask, but never the alert.
    const notifyTeam = vi.fn(async () => undefined);
    const rewritten = await guardOutgoingTimeConfirmation(
      {
        businessId: "11111111-1111-4111-8111-111111111111",
        reply: "That time works for Dave, you are booked for 5pm PST.",
        customerText: "Tell Dave that 5pm works for him",
        now: NOW,
        timezone: "America/New_York",
        audience: "owner"
      },
      {
        findSlots: async () => ({ ok: false, detail: "lookup_failed" }),
        notifyTeam
      }
    );
    expect(rewritten.rewritten).toBe(true);
    expect(notifyTeam).not.toHaveBeenCalled();

    const lead = await guardOutgoingTimeConfirmation(
      {
        businessId: "11111111-1111-4111-8111-111111111111",
        reply: "That time works for Dave, you are booked for 5pm PST.",
        customerText: "Tell Dave that 5pm works for him",
        now: NOW,
        timezone: "America/New_York"
      },
      {
        findSlots: async () => ({ ok: false, detail: "lookup_failed" }),
        notifyTeam
      }
    );
    expect(lead.rewritten).toBe(true);
    expect(notifyTeam).toHaveBeenCalledTimes(1);
    expect(notifyTeam).toHaveBeenCalledWith("11111111-1111-4111-8111-111111111111", "lookup_failed");
  });

  it("still checks an owner turn that names no clocks at all", async () => {
    // The paste detector's no-clock fallback: text.match returns null
    // when the turn names no clock, so the check still runs and the
    // rewrite still lands, just never the alert.
    const findSlots = vi.fn(async () => ({ ok: false, detail: "lookup_failed" }));
    const notifyTeam = vi.fn(async () => undefined);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: "11111111-1111-4111-8111-111111111111",
        reply: "That time works for Dave, you are booked for 5pm PST.",
        customerText: "Tell Dave that works for him",
        now: NOW,
        timezone: "America/New_York",
        audience: "owner"
      },
      { findSlots, notifyTeam }
    );
    expect(result.rewritten).toBe(true);
    expect(findSlots).toHaveBeenCalled();
    expect(notifyTeam).not.toHaveBeenCalled();
  });

  it("skips the check entirely when owner chat pastes staff schedules", async () => {
    // JBB Healthcare, Nov 2026: pasting staff schedules ran the slot
    // check on shift bounds and fired a false alert. A paste names many
    // times, never one specific slot.
    const findSlots = vi.fn(async () => ({ ok: false, detail: "lookup_failed" }));
    const notifyTeam = vi.fn(async () => undefined);
    const paste =
      "Here are the staff schedules:\nMon: Ana 9am-5pm, Ben 10am-6pm\nTue: Ana 9am-5pm\nCan you confirm the team is covered?";
    const reply = "Yes, that time works for the team.";
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: "11111111-1111-4111-8111-111111111111",
        reply,
        customerText: paste,
        now: NOW,
        timezone: "America/New_York",
        audience: "owner"
      },
      { findSlots, notifyTeam }
    );
    expect(result.rewritten).toBe(false);
    expect(result.reply).toBe(reply);
    expect(findSlots).not.toHaveBeenCalled();
    expect(notifyTeam).not.toHaveBeenCalled();

    const listed =
      "Staff this week:\nMon: Ana 9am, Ben 10am\nTue: Ana 9am, Ben 10am\nAre we covered?";
    const listedResult = await guardOutgoingTimeConfirmation(
      {
        businessId: "11111111-1111-4111-8111-111111111111",
        reply,
        customerText: listed,
        now: NOW,
        timezone: "America/New_York",
        audience: "owner"
      },
      { findSlots, notifyTeam }
    );
    expect(listedResult.rewritten).toBe(false);
    expect(findSlots).not.toHaveBeenCalled();
    expect(notifyTeam).not.toHaveBeenCalled();
  });
});
