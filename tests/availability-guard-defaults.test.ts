import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/calendar-tools/handlers", () => ({
  findCalendarSlots: vi.fn(),
  getWorkspaceBusyBlocks: vi.fn()
}));
vi.mock("@/lib/booking-page/service", () => ({
  listSlotsForBusiness: vi.fn()
}));
vi.mock("@/lib/db/businesses", () => ({
  getBusinessTimezone: vi.fn()
}));
vi.mock("@/lib/calendar-tools/event-search", () => ({
  searchWorkspaceCalendars: vi.fn()
}));
vi.mock("@/lib/voice-tools/connections", () => ({
  resolveCalendarConnection: vi.fn()
}));

import { findCalendarSlots, getWorkspaceBusyBlocks } from "@/lib/calendar-tools/handlers";
import { searchWorkspaceCalendars } from "@/lib/calendar-tools/event-search";
import { resolveCalendarConnection } from "@/lib/voice-tools/connections";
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
    vi.mocked(getWorkspaceBusyBlocks).mockReset();
    vi.mocked(searchWorkspaceCalendars).mockReset();
    vi.mocked(resolveCalendarConnection).mockReset();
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

  it("checks the current owner turn even when history pasted a schedule", async () => {
    // Bugbot thread PRRT_kwDOOKLE_c66JK0k: the worker builds
    // customerText from the whole history, so a paste from an earlier
    // turn suppressed the check on this turn. The detector now runs on
    // the current turn the worker passes separately.
    const findSlots = vi.fn(async () => ({ ok: false, detail: "lookup_failed" }));
    const notifyTeam = vi.fn(async () => undefined);
    const history =
      "Here are the staff schedules:\nMon: Ana 9am-5pm, Ben 10am-6pm\nTue: Ana 9am-5pm";
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: "11111111-1111-4111-8111-111111111111",
        reply: "That time works for Dave, you are booked for 5pm PST.",
        customerText: `${history}\nTell Dave that 5pm works for him`,
        currentTurnText: "Tell Dave that 5pm works for him",
        now: NOW,
        timezone: "America/New_York",
        audience: "owner"
      },
      { findSlots, notifyTeam }
    );
    expect(findSlots).toHaveBeenCalled();
    expect(result.rewritten).toBe(true);
    expect(result.reason).not.toBe("owner_schedule_paste");
    expect(notifyTeam).not.toHaveBeenCalled();
  });

  it("still skips the check when the current owner turn itself pastes schedules", async () => {
    const findSlots = vi.fn(async () => ({ ok: false, detail: "lookup_failed" }));
    const notifyTeam = vi.fn(async () => undefined);
    const paste =
      "Here are the staff schedules:\nMon: Ana 9am-5pm, Ben 10am-6pm\nTue: Ana 9am-5pm\nCan you confirm the team is covered?";
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: "11111111-1111-4111-8111-111111111111",
        reply: "Yes, that time works for the team.",
        customerText: `Tell Dave that 5pm works for him\n${paste}`,
        currentTurnText: paste,
        now: NOW,
        timezone: "America/New_York",
        audience: "owner"
      },
      { findSlots, notifyTeam }
    );
    expect(result.rewritten).toBe(false);
    expect(result.reason).toBe("owner_schedule_paste");
    expect(findSlots).not.toHaveBeenCalled();
    expect(notifyTeam).not.toHaveBeenCalled();
  });

  it("still checks a single window in an owner turn", async () => {
    // Bugbot thread PRRT_kwDOOKLE_c66JK0w: "2-3pm works for Dave" is
    // one specific time, not a schedule paste.
    const findSlots = vi.fn(async () => ({ ok: false, detail: "lookup_failed" }));
    const notifyTeam = vi.fn(async () => undefined);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: "11111111-1111-4111-8111-111111111111",
        reply: "That time works for Dave, you are booked for 5pm PST.",
        customerText: "2-3pm works for Dave",
        now: NOW,
        timezone: "America/New_York",
        audience: "owner"
      },
      { findSlots, notifyTeam }
    );
    expect(findSlots).toHaveBeenCalled();
    expect(result.rewritten).toBe(true);
    expect(result.reason).not.toBe("owner_schedule_paste");
    expect(notifyTeam).not.toHaveBeenCalled();
  });

  it("still checks a day label naming one specific time", async () => {
    // "Monday 5pm works for Dave" names one slot: the day label only
    // gates the single-range case, it never skips a check on its own.
    const findSlots = vi.fn(async () => ({ ok: false, detail: "lookup_failed" }));
    const notifyTeam = vi.fn(async () => undefined);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: "11111111-1111-4111-8111-111111111111",
        reply: "That time works for Dave, you are booked for 5pm PST.",
        customerText: "Monday 5pm works for Dave",
        now: NOW,
        timezone: "America/New_York",
        audience: "owner"
      },
      { findSlots, notifyTeam }
    );
    expect(findSlots).toHaveBeenCalled();
    expect(result.rewritten).toBe(true);
    expect(result.reason).not.toBe("owner_schedule_paste");
  });

  it("still checks a single range next to one day label", async () => {
    // "Monday 2-3pm works for Dave" names one slot: a single range
    // counts as a paste only with more than one day label or more
    // than one line, so one label on one line still runs the check.
    const findSlots = vi.fn(async () => ({ ok: false, detail: "lookup_failed" }));
    const notifyTeam = vi.fn(async () => undefined);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: "11111111-1111-4111-8111-111111111111",
        reply: "That time works for Dave, you are booked for 5pm PST.",
        customerText: "Monday 2-3pm works for Dave",
        now: NOW,
        timezone: "America/New_York",
        audience: "owner"
      },
      { findSlots, notifyTeam }
    );
    expect(findSlots).toHaveBeenCalled();
    expect(result.rewritten).toBe(true);
    expect(result.reason).not.toBe("owner_schedule_paste");
  });

  it.each([
    ["two ranges", "2-3pm and 4-5pm work for Dave"],
    ["a range plus another clock", "Ana 2-3pm, Ben 5pm"],
    ["a range next to two day labels", "Mon and Tue: 2-3pm works for Dave"],
    ["a single range in a multi-line turn", "Here are the hours:\nAna 2-3pm\nCan you confirm?"]
  ])("still skips the check for %s", async (_label, customerText) => {
    const findSlots = vi.fn(async () => ({ ok: false, detail: "lookup_failed" }));
    const notifyTeam = vi.fn(async () => undefined);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: "11111111-1111-4111-8111-111111111111",
        reply: "That time works for Dave, you are booked for 5pm PST.",
        customerText,
        now: NOW,
        timezone: "America/New_York",
        audience: "owner"
      },
      { findSlots, notifyTeam }
    );
    expect(result.rewritten).toBe(false);
    expect(result.reason).toBe("owner_schedule_paste");
    expect(findSlots).not.toHaveBeenCalled();
    expect(notifyTeam).not.toHaveBeenCalled();
  });
});


describe("availability guard default late-join calendar evidence", () => {
  const lateNow = new Date("2026-12-18T15:00:00.000Z");
  const baseArgs = {
    businessId: "11111111-1111-4111-8111-111111111111",
    reply: "No worries, jump on in: https://example.com/meet",
    customerText: "Sorry, is it too late to jump on?",
    customerEmail: "lead@example.com",
    customerPhone: "+15555550101",
    now: lateNow,
    timezone: "America/Phoenix"
  };
  const event = (patch: Record<string, unknown> = {}) => ({
    id: "evt-1",
    title: "Call",
    start: "2026-12-18T14:30:00.000Z",
    end: "2026-12-18T15:30:00.000Z",
    allDay: false,
    attendees: [],
    ...patch
  });
  const search = (events: unknown[], patch: Record<string, unknown> = {}) =>
    vi.mocked(searchWorkspaceCalendars).mockResolvedValue({
      events,
      incomplete: false,
      unreadable: false,
      ...patch
    } as never);
  const run = () =>
    guardOutgoingTimeConfirmation(baseArgs, { notifyTeam: vi.fn(async () => undefined) });

  it("fails closed on incomplete and unreadable searches", async () => {
    search([], { incomplete: true });
    expect((await run()).reason).toBe("late_join_calendar_unreadable");
    search([], { unreadable: true });
    expect((await run()).reason).toBe("late_join_calendar_unreadable");
  });

  it("fails closed when no usable calendar connection exists", async () => {
    search([event()]);
    vi.mocked(resolveCalendarConnection).mockResolvedValue(null as never);
    expect((await run()).reason).toBe("late_join_calendar_unreadable");
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "google",
      needsReauth: true
    } as never);
    expect((await run()).reason).toBe("late_join_calendar_unreadable");
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "caldav"
    } as never);
    expect((await run()).reason).toBe("late_join_calendar_unreadable");
  });

  it("fails closed when busy blocks are missing or incomplete", async () => {
    search([event()]);
    vi.mocked(resolveCalendarConnection).mockResolvedValue({ provider: "microsoft" } as never);
    vi.mocked(getWorkspaceBusyBlocks).mockResolvedValue(null as never);
    expect((await run()).reason).toBe("late_join_calendar_unreadable");
    vi.mocked(getWorkspaceBusyBlocks).mockResolvedValue({
      complete: false,
      busy: []
    } as never);
    expect((await run()).reason).toBe("late_join_calendar_unreadable");
  });

  it("allows an active meeting and ignores unusable events and distant blocks", async () => {
    search([
      event({ allDay: true }),
      event({ start: null }),
      event({ start: "not-a-date" }),
      event({ start: "2026-12-18T16:00:00.000Z" }),
      event({ end: "not-a-date" }),
      event({ end: null })
    ]);
    vi.mocked(resolveCalendarConnection).mockResolvedValue({ provider: "google" } as never);
    vi.mocked(getWorkspaceBusyBlocks).mockResolvedValue({
      complete: true,
      busy: [
        { start: new Date("2026-12-18T14:30:00.000Z"), end: new Date("2026-12-18T15:30:00.000Z") },
        { start: new Date("2026-12-18T15:20:00.000Z"), end: new Date("2026-12-18T16:00:00.000Z") },
        { start: new Date("invalid"), end: new Date("invalid") }
      ]
    } as never);
    const result = await run();
    expect(result.rewritten).toBe(false);
    expect(result.reason).toBe("late_join_meeting_active");
  });

  it("rewrites when another event starts within 15 minutes", async () => {
    search([event()]);
    vi.mocked(resolveCalendarConnection).mockResolvedValue({ provider: "google" } as never);
    vi.mocked(getWorkspaceBusyBlocks).mockResolvedValue({
      complete: true,
      busy: [
        { start: new Date("2026-12-18T15:10:00.000Z"), end: new Date("2026-12-18T16:00:00.000Z") },
        { start: new Date("2026-12-18T15:01:00.000Z"), end: new Date("2026-12-18T15:30:00.000Z") }
      ]
    } as never);
    const result = await run();
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("late_join_next_event_soon");
  });

  it("rewrites when no contact meeting is active", async () => {
    search([event({ end: "2026-12-18T14:45:00.000Z" })]);
    vi.mocked(resolveCalendarConnection).mockResolvedValue({ provider: "google" } as never);
    vi.mocked(getWorkspaceBusyBlocks).mockResolvedValue({ complete: true, busy: [] } as never);
    const result = await run();
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("late_join_meeting_not_active");
  });

  it("availability question uses default calendar, native, and alert dependencies", async () => {
    vi.mocked(getBusinessTimezone).mockResolvedValue("America/Phoenix");
    vi.mocked(findCalendarSlots).mockResolvedValue({
      ok: false,
      detail: "calendar_not_connected"
    });
    vi.mocked(listSlotsForBusiness).mockResolvedValue({
      ok: true,
      timezone: "America/Phoenix",
      durationMinutes: 30,
      slots: []
    });
    const result = await guardOutgoingTimeConfirmation({
      businessId: "11111111-1111-4111-8111-111111111111",
      reply: "James will follow up with you on the schedule.",
      customerText: "You don't have anything available before Christmas?",
      now: new Date("2026-12-23T20:40:00-07:00"),
      customerPhone: "+16025550123",
      leadLabel: "Example Lead"
    });
    expect(findCalendarSlots).toHaveBeenCalled();
    expect(listSlotsForBusiness).toHaveBeenCalled();
    expect(result.availabilityQuestionOutcome).toBe("none");
    expect(result.availabilityQuestionAlertSent).toBe(false);
  });
});
