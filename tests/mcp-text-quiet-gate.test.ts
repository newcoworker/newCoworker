/**
 * MCP text quiet toggle, gate tests.
 *
 * The gate is the pure decision (send, hold to 9:00 AM lead local, or skip
 * as a reminder duplicate). These tests pin the brief's scenarios: the
 * 6:10 AM Eastern hand-sent text, the noon send, the duplicate of a
 * confirmation the reminder flow already sends, and the OFF default that
 * must change nothing.
 */
import { describe, it, expect, vi } from "vitest";
import {
  decideMcpTextQuiet,
  queueHeldMcpText,
  nextQuietOpenMs,
  zonedWallTimeUtc,
  looksLikeBookingConfirmation,
  isValidIanaZone,
  formatLocalLabel,
  leadLocalParts,
  type McpTextQuietDeps
} from "@/lib/mcp/text-quiet-gate";
import type { UpcomingAttendeeBooking } from "@/lib/calendar-tools/attendee-bookings";

const BUSINESS_ID = "11111111-2222-3333-4444-555555555555";
const TO = "+15551234567";

/** Mon Nov 23, 2026, 6:10 AM Eastern, the brief's hand-sent text time. */
const SIX_TEN_EASTERN = Date.parse("2026-11-23T06:10:00-05:00");
/** The same morning at noon Eastern, inside the window. */
const NOON_EASTERN = Date.parse("2026-11-23T12:10:00-05:00");

const booking = (startIso: string): UpcomingAttendeeBooking => ({
  provider: "ledger",
  source: "platform",
  eventId: "evt-1",
  startIso,
  name: "Strategy call",
  rescheduled: false
});

/**
 * A chainable Supabase-ish builder. `maybeSingle` answers the contact
 * read; `insert` records the queued row for the hold tests.
 */
function makeDb(
  contactRow: { timezone?: string | null; email?: string | null } | null,
  inserted: unknown[] = [],
  readError: unknown = null
) {
  const builder: Record<string, unknown> = {};
  builder.select = vi.fn(() => builder);
  builder.eq = vi.fn(() => builder);
  builder.or = vi.fn(() => builder);
  builder.maybeSingle = vi.fn(async () => ({ data: contactRow, error: readError }));
  builder.insert = vi.fn((row: unknown) => {
    inserted.push(row);
    return builder;
  });
  builder.single = vi.fn(async () => ({ data: { id: "sched-1" }, error: null }));
  return { from: vi.fn(() => builder), rpc: vi.fn() };
}

function baseDeps(overrides: Partial<McpTextQuietDeps> = {}): McpTextQuietDeps {
  return {
    isQuietEnabled: vi.fn(async () => true),
    getBusinessTz: vi.fn(async () => "America/Phoenix"),
    reminderLeadMinutes: vi.fn(async () => 60),
    findBookings: vi.fn(async () => []),
    checkOptOut: vi.fn(async () => ({ ok: true as const, optedOut: false })),
    nowMs: NOON_EASTERN,
    ...overrides
  };
}

function decide(args: {
  text: string;
  deps?: McpTextQuietDeps;
  contactRow?: { timezone?: string | null; email?: string | null } | null;
}) {
  const db = makeDb(args.contactRow ?? { timezone: "America/New_York", email: "jia@example.com" });
  return decideMcpTextQuiet({
    businessId: BUSINESS_ID,
    to: TO,
    text: args.text,
    db: db as never,
    deps: args.deps
  });
}

describe("decideMcpTextQuiet", () => {
  it("toggle OFF means identical behavior: send, with no booking lookup", async () => {
    const findBookings = vi.fn(async () => []);
    const out = await decide({
      text: "Confirming your appointment today at 10:30 AM",
      deps: baseDeps({ isQuietEnabled: vi.fn(async () => false), findBookings })
    });
    expect(out).toEqual({ action: "send" });
    expect(findBookings).not.toHaveBeenCalled();
  });

  it("a toggle read that throws fails closed to OFF, so the text still sends", async () => {
    const out = await decide({
      text: "Confirming your appointment today at 10:30 AM",
      deps: baseDeps({ isQuietEnabled: vi.fn(async () => { throw new Error("db down"); }) })
    });
    expect(out).toEqual({ action: "send" });
  });

  it("toggle ON at noon lead local sends", async () => {
    const out = await decide({ text: "Hi, confirming our call", deps: baseDeps() });
    expect(out).toEqual({ action: "send" });
  });

  it("toggle ON at 6:10 AM Eastern lead holds to 9:00 AM Eastern the same day", async () => {
    const out = await decide({
      text: "Hi, quick note before our call",
      deps: baseDeps({ nowMs: SIX_TEN_EASTERN })
    });
    expect(out.action).toBe("schedule");
    if (out.action !== "schedule") return;
    expect(out.sendAtIso).toBe("2026-11-23T14:00:00.000Z");
    expect(out.sendAtLocal).toContain("9:00 AM");
    expect(out.timeZone).toBe("America/New_York");
  });

  it("toggle ON at 9:30 PM Eastern lead holds to 9:00 AM Eastern the next day", async () => {
    const out = await decide({
      text: "Hi, quick note before our call",
      deps: baseDeps({ nowMs: Date.parse("2026-11-23T21:30:00-05:00") })
    });
    expect(out.action).toBe("schedule");
    if (out.action !== "schedule") return;
    expect(out.sendAtIso).toBe("2026-11-24T14:00:00.000Z");
  });

  it("a lead with no contact zone falls back to the business zone", async () => {
    const out = await decide({
      text: "Hi, quick note before our call",
      contactRow: { timezone: null, email: null },
      deps: baseDeps({
        getBusinessTz: vi.fn(async () => "America/Phoenix"),
        nowMs: Date.parse("2026-11-23T06:10:00-07:00")
      })
    });
    expect(out.action).toBe("schedule");
    if (out.action !== "schedule") return;
    expect(out.sendAtIso).toBe("2026-11-23T16:00:00.000Z");
    expect(out.timeZone).toBe("America/Phoenix");
  });

  it("a duplicate of a confirmation the reminder flow sends is skipped, never queued", async () => {
    const out = await decide({
      text: "Confirming your appointment today at 10:30 AM",
      deps: baseDeps({
        nowMs: SIX_TEN_EASTERN,
        reminderLeadMinutes: vi.fn(async () => 60),
        findBookings: vi.fn(async () => [booking("2026-11-23T15:30:00.000Z")])
      })
    });
    expect(out.action).toBe("skip");
    if (out.action !== "skip") return;
    expect(out.reason).toBe("reminder_duplicate");
    expect(out.bookingStartIso).toBe("2026-11-23T15:30:00.000Z");
    expect(out.leadMinutes).toBe(60);
    expect(out.detail).toContain("60 minutes");
  });

  it("a non-confirmation text is not a duplicate, even with a booking and a flow", async () => {
    const findBookings = vi.fn(async () => [booking("2026-11-23T15:30:00.000Z")]);
    const out = await decide({
      text: "Running 10 min late, be there soon",
      deps: baseDeps({ nowMs: SIX_TEN_EASTERN, findBookings })
    });
    expect(out.action).toBe("schedule");
    // The gate short-circuits: a text that cannot be a confirmation never
    // spends a booking lookup, it just holds to 9:00 AM.
    expect(findBookings).not.toHaveBeenCalled();
  });

  it("a confirmation text with no upcoming booking sends", async () => {
    const out = await decide({
      text: "Confirming your appointment today at 10:30 AM",
      deps: baseDeps({ findBookings: vi.fn(async () => []) })
    });
    expect(out).toEqual({ action: "send" });
  });

  it("a confirmation text with a booking but no reminder flow sends", async () => {
    const out = await decide({
      text: "Confirming your appointment today at 10:30 AM",
      deps: baseDeps({
        reminderLeadMinutes: vi.fn(async () => null),
        findBookings: vi.fn(async () => [booking("2026-11-23T20:00:00.000Z")])
      })
    });
    expect(out).toEqual({ action: "send" });
  });

  it("a booking lookup that fails cannot prove a duplicate, so the text sends", async () => {
    const out = await decide({
      text: "Confirming your appointment today at 10:30 AM",
      deps: baseDeps({
        findBookings: vi.fn(async () => { throw new Error("lookup down"); })
      })
    });
    expect(out).toEqual({ action: "send" });
  });

  it("toggle ON at 8:59:59 AM Eastern lead holds to 9:00:59 AM Eastern today, not tomorrow", async () => {
    const out = await decide({
      text: "Hi, quick note before our call",
      deps: baseDeps({ nowMs: Date.parse("2026-11-23T08:59:59-05:00") })
    });
    expect(out.action).toBe("schedule");
    if (out.action !== "schedule") return;
    expect(out.sendAtIso).toBe("2026-11-23T14:00:59.000Z");
    expect(out.sendAtLocal).toContain("9:00 AM");
    expect(out.timeZone).toBe("America/New_York");
  });

  it("a rescheduled confirmation is held, never skipped as a duplicate", async () => {
    const findBookings = vi.fn(async () => [booking("2026-11-23T15:30:00.000Z")]);
    const out = await decide({
      text: "Your appointment has been rescheduled to 2 PM",
      deps: baseDeps({
        nowMs: SIX_TEN_EASTERN,
        reminderLeadMinutes: vi.fn(async () => 60),
        findBookings
      })
    });
    expect(out.action).toBe("schedule");
    if (out.action !== "schedule") return;
    expect(out.sendAtIso).toBe("2026-11-23T14:00:00.000Z");
    // The gate short-circuits: a reschedule is not a confirmation, so it
    // never spends a booking lookup.
    expect(findBookings).not.toHaveBeenCalled();
  });

  it("a question offering a new booking is held, never skipped as a duplicate", async () => {
    // NCPO's hand case: the lead has a booking within 48 hours and an
    // unsent reminder, so the old code skipped "Want to book another
    // appointment?" as a reminder duplicate. A question offering a new
    // booking is not a confirmation of the existing one, so it holds to
    // 9:00 AM like any other text.
    const findBookings = vi.fn(async () => [booking("2026-11-23T15:30:00.000Z")]);
    const out = await decide({
      text: "Want to book another appointment?",
      deps: baseDeps({
        nowMs: SIX_TEN_EASTERN,
        reminderLeadMinutes: vi.fn(async () => 60),
        findBookings
      })
    });
    expect(out.action).toBe("schedule");
    if (out.action !== "schedule") return;
    expect(out.sendAtIso).toBe("2026-11-23T14:00:00.000Z");
    // The gate short-circuits: a question is not a confirmation, so it
    // never spends a booking lookup.
    expect(findBookings).not.toHaveBeenCalled();
  });

  it("a confirmation whose reminder already went out is not skipped", async () => {
    // Booking at 7:00 AM Eastern, 60-minute lead: the reminder went out at
    // 6:00 AM Eastern, before now (6:10 AM), so the MCP text is the only
    // reminder left and it must go out, held to 9:00 AM like any other text.
    const out = await decide({
      text: "Confirming your appointment today at 7:00 AM",
      deps: baseDeps({
        nowMs: SIX_TEN_EASTERN,
        reminderLeadMinutes: vi.fn(async () => 60),
        findBookings: vi.fn(async () => [booking("2026-11-23T12:00:00.000Z")])
      })
    });
    expect(out.action).toBe("schedule");
    if (out.action !== "schedule") return;
    expect(out.sendAtIso).toBe("2026-11-23T14:00:00.000Z");
  });

  it("a confirmation whose reminder goes out right now is not skipped", async () => {
    // Booking at 7:10 AM Eastern, 60-minute lead: the reminder goes out at
    // 6:10 AM Eastern, exactly now, so it is not still coming.
    const out = await decide({
      text: "Confirming your appointment today at 7:10 AM",
      deps: baseDeps({
        nowMs: SIX_TEN_EASTERN,
        reminderLeadMinutes: vi.fn(async () => 60),
        findBookings: vi.fn(async () => [booking("2026-11-23T12:10:00.000Z")])
      })
    });
    expect(out.action).toBe("schedule");
    if (out.action !== "schedule") return;
    expect(out.sendAtIso).toBe("2026-11-23T14:00:00.000Z");
  });

  it("a later booking whose reminder is still coming is still skipped", async () => {
    // The soonest booking's reminder already went out, but a later booking's
    // reminder is still coming, so the confirmation is still a duplicate.
    const out = await decide({
      text: "Confirming your appointment today at 10:30 AM",
      deps: baseDeps({
        nowMs: SIX_TEN_EASTERN,
        reminderLeadMinutes: vi.fn(async () => 60),
        findBookings: vi.fn(async () => [
          booking("2026-11-23T12:00:00.000Z"),
          booking("2026-11-23T15:30:00.000Z")
        ])
      })
    });
    expect(out.action).toBe("skip");
    if (out.action !== "skip") return;
    expect(out.bookingStartIso).toBe("2026-11-23T15:30:00.000Z");
    expect(out.leadMinutes).toBe(60);
  });
});

describe("looksLikeBookingConfirmation", () => {
  it("matches confirmation and reminder language", () => {
    expect(looksLikeBookingConfirmation("Confirming your appointment today at 10:30 AM")).toBe(true);
    expect(looksLikeBookingConfirmation("Reminder: your session is tomorrow")).toBe(true);
    expect(looksLikeBookingConfirmation("Just a reminder about your booking")).toBe(true);
  });

  it("matches a time plus a call or visit word", () => {
    expect(looksLikeBookingConfirmation("Your call is at 10:30 AM")).toBe(true);
  });

  it("does not match a plain note or a bare time", () => {
    expect(looksLikeBookingConfirmation("Running 10 min late, be there soon")).toBe(false);
    expect(looksLikeBookingConfirmation("Hi, quick note before our call")).toBe(false);
    expect(looksLikeBookingConfirmation("See you at 10:30 AM")).toBe(true);
  });

  it("reschedule, change, or cancel wording is never a reminder duplicate", () => {
    expect(looksLikeBookingConfirmation("Your appointment has been rescheduled to 2 PM")).toBe(
      false
    );
    expect(looksLikeBookingConfirmation("We moved your appointment to Thursday")).toBe(false);
    expect(looksLikeBookingConfirmation("Your appointment time has changed")).toBe(false);
    expect(looksLikeBookingConfirmation("Your appointment was cancelled")).toBe(false);
    expect(looksLikeBookingConfirmation("Your appointment was canceled")).toBe(false);
    expect(looksLikeBookingConfirmation("Your new time is 2 PM tomorrow")).toBe(false);
    // Even with confirmation language, a reschedule carries a new time the
    // reminder flow does not know about, so it must send.
    expect(looksLikeBookingConfirmation("Confirming your appointment was rescheduled to 2 PM")).toBe(
      false
    );
    expect(looksLikeBookingConfirmation("Reminder: we moved your call to 10:30 AM")).toBe(false);
  });

  it("a question or an offer of a new booking is never a reminder duplicate", () => {
    // NCPO's hand case: with the toggle on and a lead who has a booking
    // within 48 hours and an unsent reminder, "Want to book another
    // appointment?" was skipped as a reminder duplicate because
    // CONFIRMATION_WORDS matches the bare word "appointment". A question
    // asks for a booking the reminder flow does not know about, and an
    // offer of a new booking is not a confirmation of the existing one.
    expect(looksLikeBookingConfirmation("Want to book another appointment?")).toBe(false);
    expect(looksLikeBookingConfirmation("Would you like to book a session?")).toBe(false);
    expect(looksLikeBookingConfirmation("Want to schedule another visit?")).toBe(false);
    expect(looksLikeBookingConfirmation("Interested in a new appointment?")).toBe(false);
    expect(looksLikeBookingConfirmation("Want to reschedule?")).toBe(false);
    // The same offers without a question mark are not duplicates either.
    expect(looksLikeBookingConfirmation("Book another appointment with us")).toBe(false);
    expect(looksLikeBookingConfirmation("You can book a new session anytime")).toBe(false);
    expect(looksLikeBookingConfirmation("Schedule another visit when you're ready")).toBe(false);
    expect(looksLikeBookingConfirmation("We have a new appointment slot open")).toBe(false);
    expect(looksLikeBookingConfirmation("Reschedule your appointment here")).toBe(false);
    // And the three positives stay duplicates.
    expect(looksLikeBookingConfirmation("your call is at 10:30 AM")).toBe(true);
    expect(looksLikeBookingConfirmation("Confirming your call tomorrow at 3pm")).toBe(true);
    expect(looksLikeBookingConfirmation("Reminder: your appointment is tomorrow at 2 PM")).toBe(
      true
    );
  });
});

describe("nextQuietOpenMs", () => {
  it("before 9:00 AM local is today at 9:00 AM", () => {
    expect(nextQuietOpenMs("America/New_York", SIX_TEN_EASTERN)).toBe(
      Date.parse("2026-11-23T14:00:00Z")
    );
  });

  it("after 8:00 PM local is tomorrow at 9:00 AM", () => {
    expect(nextQuietOpenMs("America/New_York", Date.parse("2026-11-23T21:30:00-05:00"))).toBe(
      Date.parse("2026-11-24T14:00:00Z")
    );
  });

  it("near the 9:00 AM open the hold lands today at 9:00 AM or now plus the one-minute queue lead", () => {
    // 8:58 AM: 9:00 AM is more than the lead away, so today at 9:00 AM.
    expect(nextQuietOpenMs("America/New_York", Date.parse("2026-11-23T08:58:00-05:00"))).toBe(
      Date.parse("2026-11-23T14:00:00Z")
    );
    // 8:59:00 AM: 9:00 AM is exactly the lead away, so today at 9:00 AM.
    expect(nextQuietOpenMs("America/New_York", Date.parse("2026-11-23T08:59:00-05:00"))).toBe(
      Date.parse("2026-11-23T14:00:00Z")
    );
    // 8:59:30 AM: 9:00 AM is inside the lead, so today at now plus the lead.
    expect(nextQuietOpenMs("America/New_York", Date.parse("2026-11-23T08:59:30-05:00"))).toBe(
      Date.parse("2026-11-23T14:00:30Z")
    );
    // 8:59:59 AM: today at now plus the lead, not tomorrow 9:00 AM.
    expect(nextQuietOpenMs("America/New_York", Date.parse("2026-11-23T08:59:59-05:00"))).toBe(
      Date.parse("2026-11-23T14:00:59Z")
    );
  });
});

describe("zonedWallTimeUtc", () => {
  it("resolves 9:00 AM Eastern to 14:00 UTC in November", () => {
    expect(zonedWallTimeUtc("2026-11-23", "09:00:00", "America/New_York").toISOString()).toBe(
      "2026-11-23T14:00:00.000Z"
    );
  });
});

describe("queueHeldMcpText", () => {
  it("queues the held text as created_by mcp for 9:00 AM lead local", async () => {
    const inserted: unknown[] = [];
    const db = makeDb(null, inserted);
    const out = await queueHeldMcpText({
      businessId: BUSINESS_ID,
      to: TO,
      text: "Hi, quick note",
      sendAtIso: "2026-11-23T14:00:00.000Z",
      db: db as never,
      deps: { checkOptOut: vi.fn(async () => ({ ok: true as const, optedOut: false })) }
    });
    expect(out).toEqual({ id: "sched-1" });
    expect(inserted).toEqual([
      {
        business_id: BUSINESS_ID,
        to_e164: TO,
        body: "Hi, quick note",
        send_at: "2026-11-23T14:00:00.000Z",
        created_by: "mcp"
      }
    ]);
  });

  it("refuses the queue for an opted-out number", async () => {
    const db = makeDb(null);
    await expect(
      queueHeldMcpText({
        businessId: BUSINESS_ID,
        to: TO,
        text: "Hi",
        sendAtIso: "2026-11-23T14:00:00.000Z",
        db: db as never,
        deps: { checkOptOut: vi.fn(async () => ({ ok: true as const, optedOut: true })) }
      })
    ).rejects.toThrow(/opted out/);
  });

  it("refuses the queue when the opt-out list cannot be read", async () => {
    const db = makeDb(null);
    await expect(
      queueHeldMcpText({
        businessId: BUSINESS_ID,
        to: TO,
        text: "Hi",
        sendAtIso: "2026-11-23T14:00:00.000Z",
        db: db as never,
        deps: { checkOptOut: vi.fn(async () => ({ ok: false as const, error: "db down" })) }
      })
    ).rejects.toThrow(/do-not-text list could not be checked/);
  });
});

describe("zone and time helpers", () => {
  it("isValidIanaZone accepts real zones and rejects junk", () => {
    expect(isValidIanaZone("America/New_York")).toBe(true);
    expect(isValidIanaZone("Bogus/Zone")).toBe(false);
    expect(isValidIanaZone("")).toBe(false);
  });

  it("leadLocalParts reports hour 0 at midnight", () => {
    const parts = leadLocalParts("America/New_York", Date.parse("2026-11-23T05:00:00.000Z"));
    expect(parts.date).toBe("2026-11-23");
    expect(parts.hour).toBe(0);
    expect(parts.minute).toBe(0);
  });

  it("leadLocalParts reports minute 0 on the hour", () => {
    const parts = leadLocalParts("America/New_York", Date.parse("2026-11-23T17:00:00.000Z"));
    expect(parts.hour).toBe(12);
    expect(parts.minute).toBe(0);
  });

  it("zonedWallTimeUtc returns an invalid Date for an invalid date", () => {
    expect(zonedWallTimeUtc("not-a-date", "00:00", "America/New_York").getTime()).toBeNaN();
  });

  it("formatLocalLabel returns the input unchanged for an invalid ISO", () => {
    expect(formatLocalLabel("not-a-date", "America/New_York")).toBe("not-a-date");
  });
});

describe("decideMcpTextQuiet coverage", () => {
  it("falls through to UTC when both the contact and business zones are invalid", async () => {
    const db = makeDb({ timezone: "Bogus/Zone", email: null });
    const result = await decideMcpTextQuiet({
      businessId: BUSINESS_ID,
      to: TO,
      text: "Hi",
      db: db as never,
      deps: {
        isQuietEnabled: async () => true,
        getBusinessTz: async () => "Also/Bogus",
        reminderLeadMinutes: async () => 60,
        findBookings: async () => [],
        nowMs: Date.parse("2026-11-23T06:10:00.000Z")
      }
    });
    expect(result).toEqual({
      action: "schedule",
      timeZone: "UTC",
      sendAtIso: "2026-11-23T09:00:00.000Z",
      sendAtLocal: "Monday, November 23, 2026 at 9:00 AM UTC"
    });
  });

  it("falls back to the business zone when the contact row cannot be read", async () => {    const db = makeDb(null, undefined, new Error("db down"));
    const result = await decideMcpTextQuiet({
      businessId: BUSINESS_ID,
      to: TO,
      text: "Hi",
      db: db as never,
      deps: {
        isQuietEnabled: async () => true,
        getBusinessTz: async () => "America/Los_Angeles",
        reminderLeadMinutes: async () => 60,
        findBookings: async () => [],
        nowMs: SIX_TEN_EASTERN
      }
    });
    expect(result).toEqual({
      action: "schedule",
      timeZone: "America/Los_Angeles",
      sendAtIso: "2026-11-23T17:00:00.000Z",
      sendAtLocal: "Monday, November 23, 2026 at 9:00 AM PST"
    });
  });
});

describe("queueHeldMcpText coverage", () => {
  it("throws when the scheduled_sms insert fails", async () => {
    const db = makeDb(null);
    (db as unknown as { from: ReturnType<typeof vi.fn> }).from = vi.fn(() => ({
      insert: () => ({
        select: () => ({
          single: async () => ({ data: null, error: { message: "insert blew up" } })
        })
      })
    }));
    await expect(
      queueHeldMcpText({
        businessId: BUSINESS_ID,
        to: TO,
        text: "Hi",
        sendAtIso: "2026-11-23T14:00:00.000Z",
        db: db as never,
        deps: { checkOptOut: vi.fn(async () => ({ ok: true as const, optedOut: false })) }
      })
    ).rejects.toThrow(/could not be queued: insert blew up/);
  });
});

describe("decideMcpTextQuiet lead-minutes failure", () => {
  it("skips the duplicate check when the reminder lead cannot be read", async () => {
    const db = makeDb({ timezone: "America/New_York", email: null });
    const result = await decideMcpTextQuiet({
      businessId: BUSINESS_ID,
      to: TO,
      text: "See you at 10:30 AM.",
      db: db as never,
      deps: {
        isQuietEnabled: async () => true,
        getBusinessTz: async () => "America/New_York",
        reminderLeadMinutes: async () => {
          throw new Error("flows unreadable");
        },
        findBookings: async () => [booking("2026-11-23T15:30:00.000Z")],
        nowMs: Date.parse("2026-11-23T17:00:00.000Z")
      }
    });
    expect(result).toEqual({ action: "send" });
  });
});

describe("queueHeldMcpText insert without an error object", () => {
  it("throws the generic queue error when the insert returns no row and no error", async () => {
    const db = makeDb(null);
    (db as unknown as { from: ReturnType<typeof vi.fn> }).from = vi.fn(() => ({
      insert: () => ({
        select: () => ({
          single: async () => ({ data: null, error: null })
        })
      })
    }));
    await expect(
      queueHeldMcpText({
        businessId: BUSINESS_ID,
        to: TO,
        text: "Hi",
        sendAtIso: "2026-11-23T14:00:00.000Z",
        db: db as never,
        deps: { checkOptOut: vi.fn(async () => ({ ok: true as const, optedOut: false })) }
      })
    ).rejects.toThrow(/could not be queued: insert failed/);
  });
});
