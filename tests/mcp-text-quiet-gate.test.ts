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
  inserted: unknown[] = []
) {
  const builder: Record<string, unknown> = {};
  builder.select = vi.fn(() => builder);
  builder.eq = vi.fn(() => builder);
  builder.or = vi.fn(() => builder);
  builder.maybeSingle = vi.fn(async () => ({ data: contactRow, error: null }));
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
    checkOptOut: vi.fn(async () => ({ ok: true, optedOut: false })),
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

  it("a target exactly a minute out stays today, inside the lead it moves a day", () => {
    expect(nextQuietOpenMs("America/New_York", Date.parse("2026-11-23T08:59:00-05:00"))).toBe(
      Date.parse("2026-11-23T14:00:00Z")
    );
    expect(nextQuietOpenMs("America/New_York", Date.parse("2026-11-23T08:59:30-05:00"))).toBe(
      Date.parse("2026-11-24T14:00:00Z")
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
      deps: { checkOptOut: vi.fn(async () => ({ ok: true, optedOut: false })) }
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
        deps: { checkOptOut: vi.fn(async () => ({ ok: true, optedOut: true })) }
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
        deps: { checkOptOut: vi.fn(async () => ({ ok: false, error: "db down" })) }
      })
    ).rejects.toThrow(/do-not-text list could not be checked/);
  });
});
