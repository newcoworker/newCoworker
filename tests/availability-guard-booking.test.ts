import { describe, expect, it, vi } from "vitest";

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

const findUpcomingMock = vi.fn();
vi.mock("@/lib/calendar-tools/attendee-bookings", () => ({
  findUpcomingBookingsForAttendee: (...args: unknown[]) => findUpcomingMock(...args)
}));

import {
  applyAvailabilityEvidence,
  OWNER_TIME_HANDOFF_REPLY,
  UNVERIFIED_TIME_REPLY
} from "../supabase/functions/_shared/availability_confirmation";
import { assertsBanned, policyClaims } from "../supabase/functions/_shared/knowledge_precedence";
import { guardOutgoingTimeConfirmation } from "@/lib/calendar-tools/availability-guard";
import { getBusinessTimezone } from "@/lib/db/businesses";

const BIZ = "11111111-1111-4111-8111-111111111111";
// 9 AM EDT, Oct 28 2026. The KYP lead's confirmed time is noon EDT.
const NOW = new Date("2026-10-28T13:00:00.000Z");
const NOON_EDT = "2026-10-28T16:00:00.000Z";
const ASK = "Can we do 12pm EDT today?";
const CONFIRM = "You're confirmed for 12pm EDT, here is your Zoom link: https://zoom.us/j/123456789";

type SlotFn = (businessId: string, args: Record<string, unknown>) => Promise<unknown>;

function closedSlots(): SlotFn {
  return async () => ({
    ok: true,
    data: { provider: "google", slots: [{ startIso: "2026-10-29T16:00:00.000Z" }] }
  });
}

function openSlots(): SlotFn {
  return async (_businessId: string, args: Record<string, unknown>) => ({
    ok: true,
    data: { provider: "google", slots: [{ startIso: args.earliest as string }] }
  });
}

describe("availability guard own-booking pass", () => {
  it("passes a time the lead already booked and skips the slot lookup", async () => {
    const findSlots = vi.fn(closedSlots());
    const findUpcomingBookings = vi.fn(async () => [{ startIso: NOON_EDT }]);
    const alerts: string[] = [];
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: CONFIRM,
        customerText: ASK,
        now: NOW,
        timezone: "America/New_York",
        customerPhone: "+17785550129"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: findUpcomingBookings as never,
        notifyTeam: async (_id, reason) => {
          alerts.push(reason);
        }
      }
    );
    expect(result).toEqual({ reply: CONFIRM, rewritten: false, reason: "existing_booking" });
    expect(findSlots).not.toHaveBeenCalled();
    expect(findUpcomingBookings).toHaveBeenCalledWith(BIZ, {
      phones: ["+17785550129"],
      email: null
    });
    expect(alerts).toEqual([]);
  });

  it("passes on the default booking lookup and normalizes the email identity", async () => {
    findUpcomingMock.mockReset().mockResolvedValue([{ startIso: NOON_EDT }]);
    const findSlots = vi.fn(closedSlots());
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: CONFIRM,
        customerText: ASK,
        now: NOW,
        timezone: "America/New_York",
        customerEmail: "  Lead@Example.COM "
      },
      { findSlots: findSlots as never }
    );
    expect(result.rewritten).toBe(false);
    expect(result.reason).toBe("existing_booking");
    expect(findUpcomingMock).toHaveBeenCalledWith(BIZ, { phones: [], email: "lead@example.com" });
    expect(findSlots).not.toHaveBeenCalled();
  });

  it("passes within the two minute match window and misses outside it", async () => {
    const within = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: CONFIRM,
        customerText: ASK,
        now: NOW,
        timezone: "America/New_York",
        customerPhone: "+17785550129"
      },
      {
        findSlots: vi.fn(closedSlots()) as never,
        findUpcomingBookings: vi.fn(async () => [{ startIso: "2026-10-28T16:01:00.000Z" }]) as never
      }
    );
    expect(within.rewritten).toBe(false);
    expect(within.reason).toBe("existing_booking");

    const outside = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: CONFIRM,
        customerText: ASK,
        now: NOW,
        timezone: "America/New_York",
        customerPhone: "+17785550129"
      },
      {
        findSlots: vi.fn(closedSlots()) as never,
        findUpcomingBookings: vi.fn(async () => [{ startIso: "2026-10-28T16:03:00.000Z" }]) as never
      }
    );
    expect(outside.rewritten).toBe(true);
    expect(outside.reason).toBe("slot_closed");
  });

  it("does not pass on a booking with no start or on a partial multi-time match", async () => {
    const noStart = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: CONFIRM,
        customerText: ASK,
        now: NOW,
        timezone: "America/New_York",
        customerEmail: "lead@example.com"
      },
      {
        findSlots: vi.fn(closedSlots()) as never,
        findUpcomingBookings: vi.fn(async () => [{ startIso: "" }]) as never
      }
    );
    expect(noStart.rewritten).toBe(true);
    expect(noStart.reason).toBe("slot_closed");

    const partial = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: "You're confirmed for 12pm EDT and 1pm EDT.",
        customerText: "Can we do 12pm EDT and 1pm EDT today?",
        now: NOW,
        timezone: "America/New_York",
        customerEmail: "lead@example.com"
      },
      {
        findSlots: vi.fn(closedSlots()) as never,
        findUpcomingBookings: vi.fn(async () => [{ startIso: NOON_EDT }]) as never
      }
    );
    expect(partial.rewritten).toBe(true);
  });

  it("skips the booking lookup entirely when no identity is known", async () => {
    const findUpcomingBookings = vi.fn(async () => [{ startIso: NOON_EDT }]);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: CONFIRM,
        customerText: ASK,
        now: NOW,
        timezone: "America/New_York",
        customerPhone: "   ",
        customerEmail: ""
      },
      {
        findSlots: vi.fn(openSlots()) as never,
        findUpcomingBookings: findUpcomingBookings as never
      }
    );
    expect(findUpcomingBookings).not.toHaveBeenCalled();
    expect(result.rewritten).toBe(false);
    expect(result.reason).toBe("verified_open");
  });
});

describe("availability guard booking lookup failure", () => {
  it("fails open to the slot check and still alerts exactly once", async () => {
    const failing = vi.fn(async () => {
      throw new Error("ledger down");
    });
    const alerts: string[] = [];
    const passed = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: CONFIRM,
        customerText: ASK,
        now: NOW,
        timezone: "America/New_York",
        customerPhone: "+17785550129"
      },
      {
        findSlots: vi.fn(openSlots()) as never,
        findUpcomingBookings: failing as never,
        notifyTeam: async (_id, reason) => {
          alerts.push(reason);
        }
      }
    );
    expect(passed.rewritten).toBe(false);
    expect(passed.reason).toBe("verified_open");
    expect(alerts).toEqual(["attendee_booking_lookup_failed"]);

    const deniedAlerts: string[] = [];
    const denied = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: CONFIRM,
        customerText: ASK,
        now: NOW,
        timezone: "America/New_York",
        customerPhone: "+17785550129"
      },
      {
        findSlots: vi.fn(closedSlots()) as never,
        findUpcomingBookings: failing as never,
        notifyTeam: async (_id, reason) => {
          deniedAlerts.push(reason);
        }
      }
    );
    expect(denied.rewritten).toBe(true);
    expect(denied.reason).toBe("slot_closed");
    // Deduped: the rewrite reason is the one alert, not a second alert
    // for the lookup failure on the same turn.
    expect(deniedAlerts).toEqual(["slot_closed"]);

    // A non-Error throw is logged the same way and still alerts once.
    const stringAlerts: string[] = [];
    const stringThrown = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: CONFIRM,
        customerText: ASK,
        now: NOW,
        timezone: "America/New_York",
        customerPhone: "+17785550129"
      },
      {
        findSlots: vi.fn(openSlots()) as never,
        findUpcomingBookings: vi.fn(async () => {
          throw "ledger down";
        }) as never,
        notifyTeam: async (_id, reason) => {
          stringAlerts.push(reason);
        }
      }
    );
    expect(stringThrown.rewritten).toBe(false);
    expect(stringAlerts).toEqual(["attendee_booking_lookup_failed"]);
  });
});

describe("availability guard asserted booking time (Connor, KYP Ads Nov 26)", () => {
  // The AI told Connor "See you tomorrow at 11:30 AM Eastern" with no
  // booking behind it; the time came from his October booking in history.
  // An asserted call time must be backed by an upcoming booking for this
  // contact. An open slot does not prove a booking exists, so the guard
  // must not fall through to the slot check for an asserted time.
  const CONNOR_NOW = new Date("2026-11-26T14:00:00.000Z"); // 9 AM EST Nov 26
  const CONNOR_REPLY = "See you tomorrow at 11:30 AM Eastern";
  const CONNOR_ASK = "What are your fees?";
  const CONNOR_BOOKING = "2026-11-27T16:30:00.000Z"; // tomorrow 11:30 AM EST

  it("blocks the asserted time when no upcoming booking exists, even when the slot is open", async () => {
    const findSlots = vi.fn(openSlots());
    const findUpcomingBookings = vi.fn(async () => []);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: CONNOR_REPLY,
        customerText: CONNOR_ASK,
        now: CONNOR_NOW,
        timezone: "America/New_York",
        customerPhone: "+15551234567"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: findUpcomingBookings as never
      }
    );
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("no_upcoming_booking");
    expect(result.reply).not.toContain("11:30");
    expect(result.reply).toContain("booking page");
    expect(findSlots).not.toHaveBeenCalled();
  });

  it("passes the asserted time when a real upcoming booking backs it", async () => {
    const findSlots = vi.fn(openSlots());
    const findUpcomingBookings = vi.fn(async () => [{ startIso: CONNOR_BOOKING }]);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: CONNOR_REPLY,
        customerText: CONNOR_ASK,
        now: CONNOR_NOW,
        timezone: "America/New_York",
        customerPhone: "+15551234567"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: findUpcomingBookings as never
      }
    );
    expect(result).toEqual({ reply: CONNOR_REPLY, rewritten: false, reason: "existing_booking" });
    expect(findSlots).not.toHaveBeenCalled();
  });

  it("fails closed when the booking lookup throws", async () => {
    const findSlots = vi.fn(openSlots());
    const findUpcomingBookings = vi.fn(async () => {
      throw new Error("ledger down");
    });
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: CONNOR_REPLY,
        customerText: CONNOR_ASK,
        now: CONNOR_NOW,
        timezone: "America/New_York",
        customerPhone: "+15551234567"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: findUpcomingBookings as never
      }
    );
    expect(result.rewritten).toBe(true);
    expect(result.reply).not.toContain("11:30");
    expect(findSlots).not.toHaveBeenCalled();
  });

  it("passes the asserted time through when the lead has no phone or email to look bookings up against (fix brief 2)", async () => {
    // Web chat has no identity: the booking cannot be proven or
    // disproven, so the reply passes through instead of handing the
    // visitor the booking-page reply. Lead SMS with a phone or email
    // keeps the fail-closed behavior above.
    const findSlots = vi.fn(openSlots());
    const findUpcomingBookings = vi.fn(async () => [{ startIso: CONNOR_BOOKING }]);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: CONNOR_REPLY,
        customerText: CONNOR_ASK,
        now: CONNOR_NOW,
        timezone: "America/New_York"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: findUpcomingBookings as never
      }
    );
    expect(result).toEqual({ reply: CONNOR_REPLY, rewritten: false, reason: "no_identity_to_check" });
    expect(findSlots).not.toHaveBeenCalled();
    expect(findUpcomingBookings).not.toHaveBeenCalled();
  });

  it("fails closed when the asserted time does not parse to an instant", async () => {
    const findSlots = vi.fn(openSlots());
    const findUpcomingBookings = vi.fn(async () => [{ startIso: CONNOR_BOOKING }]);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: "See you at 11",
        customerText: CONNOR_ASK,
        now: CONNOR_NOW,
        timezone: "America/New_York",
        customerPhone: "+15551234567"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: findUpcomingBookings as never
      }
    );
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("no_upcoming_booking");
    expect(findSlots).not.toHaveBeenCalled();
    expect(findUpcomingBookings).not.toHaveBeenCalled();
  });

  it("never rewrites an asserted time in owner chat (fix brief 2)", async () => {
    // Owner chat must never be rewritten by this check: the reply is
    // owner-facing, and the owner is stating their own booking. No
    // alert fires either: there is no lead here to hand off.
    const findSlots = vi.fn(openSlots());
    const findUpcomingBookings = vi.fn(async () => []);
    const notifyTeam = vi.fn(async () => {});
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: CONNOR_REPLY,
        customerText: CONNOR_ASK,
        now: CONNOR_NOW,
        timezone: "America/New_York",
        customerPhone: "+15551234567",
        audience: "owner"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: findUpcomingBookings as never,
        notifyTeam: notifyTeam as never
      }
    );
    expect(result).toEqual({ reply: CONNOR_REPLY, rewritten: false, reason: "owner_audience" });
    expect(notifyTeam).not.toHaveBeenCalled();
    expect(findSlots).not.toHaveBeenCalled();
    expect(findUpcomingBookings).not.toHaveBeenCalled();
  });

  it("passes the asserted time when the same sentence also names the closing time (fix brief 3)", async () => {
    // 'See you tomorrow at 2 PM (we close at 5 PM).' with a 2 PM
    // booking: the 5 PM closing clock must not block the real booking.
    const findSlots = vi.fn(openSlots());
    const findUpcomingBookings = vi.fn(async () => [{ startIso: "2026-11-27T19:00:00.000Z" }]);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: "See you tomorrow at 2 PM (we close at 5 PM).",
        customerText: CONNOR_ASK,
        now: CONNOR_NOW,
        timezone: "America/New_York",
        customerPhone: "+15551234567"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: findUpcomingBookings as never
      }
    );
    expect(result).toEqual({
      reply: "See you tomorrow at 2 PM (we close at 5 PM).",
      rewritten: false,
      reason: "existing_booking"
    });
    expect(findSlots).not.toHaveBeenCalled();
  });

  it("passes the asserted time when the same sentence also names the open hours (fix brief 3)", async () => {
    // 'We are open 9 AM to 5 PM, see you tomorrow at 2 PM.' with a 2 PM
    // booking: the 9 AM and 5 PM hours clocks must not block it.
    const findSlots = vi.fn(openSlots());
    const findUpcomingBookings = vi.fn(async () => [{ startIso: "2026-11-27T19:00:00.000Z" }]);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: "We are open 9 AM to 5 PM, see you tomorrow at 2 PM.",
        customerText: CONNOR_ASK,
        now: CONNOR_NOW,
        timezone: "America/New_York",
        customerPhone: "+15551234567"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: findUpcomingBookings as never
      }
    );
    expect(result).toEqual({
      reply: "We are open 9 AM to 5 PM, see you tomorrow at 2 PM.",
      rewritten: false,
      reason: "existing_booking"
    });
    expect(findSlots).not.toHaveBeenCalled();
  });

  it("still rewrites the same sentences when no booking backs the asserted time (fix brief 3)", async () => {
    const findSlots = vi.fn(openSlots());
    const findUpcomingBookings = vi.fn(async () => []);
    for (const reply of [
      "See you tomorrow at 2 PM (we close at 5 PM).",
      "We are open 9 AM to 5 PM, see you tomorrow at 2 PM."
    ]) {
      const result = await guardOutgoingTimeConfirmation(
        {
          businessId: BIZ,
          reply,
          customerText: CONNOR_ASK,
          now: CONNOR_NOW,
          timezone: "America/New_York",
          customerPhone: "+15551234567"
        },
        {
          findSlots: findSlots as never,
          findUpcomingBookings: findUpcomingBookings as never
        }
      );
      expect(result.rewritten).toBe(true);
      expect(result.reason).toBe("no_upcoming_booking");
      expect(result.reply).not.toContain("2 PM");
    }
    expect(findSlots).not.toHaveBeenCalled();
  });

  it("still rewrites a wrong asserted time even when an extra clock is present (fix brief 3)", async () => {
    // A 2 PM booking does not back a 3 PM assertion, with or without
    // the closing-time clock alongside it.
    const findSlots = vi.fn(openSlots());
    const findUpcomingBookings = vi.fn(async () => [{ startIso: "2026-11-27T19:00:00.000Z" }]);
    for (const reply of [
      "See you tomorrow at 3 PM (we close at 5 PM).",
      "See you tomorrow at 3 PM."
    ]) {
      const result = await guardOutgoingTimeConfirmation(
        {
          businessId: BIZ,
          reply,
          customerText: CONNOR_ASK,
          now: CONNOR_NOW,
          timezone: "America/New_York",
          customerPhone: "+15551234567"
        },
        {
          findSlots: findSlots as never,
          findUpcomingBookings: findUpcomingBookings as never
        }
      );
      expect(result.rewritten).toBe(true);
      expect(result.reason).toBe("no_upcoming_booking");
      expect(result.reply).not.toContain("3 PM");
    }
    expect(findSlots).not.toHaveBeenCalled();
  });

  it("does not let a closing-time booking satisfy a wrong asserted time (fix brief 3)", async () => {
    // The 5 PM clock is the closing time, not the booking: with only a
    // 5 PM booking on file, 'See you tomorrow at 2 PM (we close at
    // 5 PM).' must still rewrite. This pins the incidental-clock
    // dropping: without it, the any-match would pass on the 5 PM clock.
    const findSlots = vi.fn(openSlots());
    const findUpcomingBookings = vi.fn(async () => [{ startIso: "2026-11-27T22:00:00.000Z" }]);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: "See you tomorrow at 2 PM (we close at 5 PM).",
        customerText: CONNOR_ASK,
        now: CONNOR_NOW,
        timezone: "America/New_York",
        customerPhone: "+15551234567"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: findUpcomingBookings as never
      }
    );
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("no_upcoming_booking");
    expect(result.reply).not.toContain("2 PM");
    expect(findSlots).not.toHaveBeenCalled();
  });

  it("rewrites when only the hours clock is booked (fix brief 4)", async () => {
    // "We open at 9 AM, see you tomorrow at 2 PM." with only a 9 AM
    // booking on file: the 9 AM hours clock must not back the 2 PM
    // assertion. The any-match from fix brief 3 passed on it because
    // "open at" was not one of the incidental phrases.
    const findSlots = vi.fn(openSlots());
    const findUpcomingBookings = vi.fn(async () => [{ startIso: "2026-11-27T14:00:00.000Z" }]);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: "We open at 9 AM, see you tomorrow at 2 PM.",
        customerText: CONNOR_ASK,
        now: CONNOR_NOW,
        timezone: "America/New_York",
        customerPhone: "+15551234567"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: findUpcomingBookings as never
      }
    );
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("no_upcoming_booking");
    expect(result.reply).not.toContain("2 PM");
    expect(findSlots).not.toHaveBeenCalled();
  });

  it("does not let a closing-time booking back a wrong asserted time when the range arm misses it (fix brief 6)", async () => {
    // "We open at 9 AM to 5 PM, see you tomorrow at 2 PM." with only
    // a 5 PM booking on file: the 5 PM closing clock must not back
    // the 2 PM assertion. The range arm used to miss "open at", so
    // the plain "open at" arm blanked only "open at 9 AM" and left
    // the 5 PM clock behind, and the any-match passed on it.
    const findSlots = vi.fn(openSlots());
    const findUpcomingBookings = vi.fn(async () => [{ startIso: "2026-11-27T22:00:00.000Z" }]);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: "We open at 9 AM to 5 PM, see you tomorrow at 2 PM.",
        customerText: CONNOR_ASK,
        now: CONNOR_NOW,
        timezone: "America/New_York",
        customerPhone: "+15551234567"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: findUpcomingBookings as never
      }
    );
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("no_upcoming_booking");
    expect(result.reply).not.toContain("2 PM");
    expect(findSlots).not.toHaveBeenCalled();
  });

  it("rewrites when a second asserted sentence has no booking (fix brief 4)", async () => {
    // "See you tomorrow at 11:30 AM. See you Friday at 2 PM." with
    // only 11:30 booked: the first sentence matches, but the second
    // sentence's unbacked 2 PM must not ride along. Every asserted
    // sentence must pass.
    const findSlots = vi.fn(openSlots());
    const findUpcomingBookings = vi.fn(async () => [{ startIso: CONNOR_BOOKING }]);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: "See you tomorrow at 11:30 AM. See you Friday at 2 PM.",
        customerText: CONNOR_ASK,
        now: CONNOR_NOW,
        timezone: "America/New_York",
        customerPhone: "+15551234567"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: findUpcomingBookings as never
      }
    );
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("no_upcoming_booking");
    expect(result.reply).not.toContain("2 PM");
    expect(findSlots).not.toHaveBeenCalled();
  });

  it("passes when two asserted sentences each have a matching booking (fix brief 4)", async () => {
    const findSlots = vi.fn(openSlots());
    const findUpcomingBookings = vi.fn(async () => [
      { startIso: CONNOR_BOOKING },
      { startIso: "2026-11-27T19:00:00.000Z" }
    ]);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: "See you tomorrow at 11:30 AM. See you Friday at 2 PM.",
        customerText: CONNOR_ASK,
        now: CONNOR_NOW,
        timezone: "America/New_York",
        customerPhone: "+15551234567"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: findUpcomingBookings as never
      }
    );
    expect(result).toEqual({
      reply: "See you tomorrow at 11:30 AM. See you Friday at 2 PM.",
      rewritten: false,
      reason: "existing_booking"
    });
    expect(findSlots).not.toHaveBeenCalled();
  });

  it("passes the asserted time when a second clock in another sentence is not booked (fix brief 2)", async () => {
    // "We close at 5 PM." is a second clock in another sentence: only
    // the asserted sentence's clock must match a booking.
    const findSlots = vi.fn(openSlots());
    const findUpcomingBookings = vi.fn(async () => [{ startIso: CONNOR_BOOKING }]);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: "See you tomorrow at 11:30 AM. We close at 5 PM.",
        customerText: CONNOR_ASK,
        now: CONNOR_NOW,
        timezone: "America/New_York",
        customerPhone: "+15551234567"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: findUpcomingBookings as never
      }
    );
    expect(result).toEqual({
      reply: "See you tomorrow at 11:30 AM. We close at 5 PM.",
      rewritten: false,
      reason: "existing_booking"
    });
    expect(findSlots).not.toHaveBeenCalled();
  });

  it("still blocks the asserted time when only the other clock is booked (fix brief 2)", async () => {
    // The 5 PM booking does not back the asserted 11:30 AM time: the
    // asserted clock, not just any clock, must match.
    const findSlots = vi.fn(openSlots());
    const findUpcomingBookings = vi.fn(async () => [{ startIso: "2026-11-26T22:00:00.000Z" }]);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: "See you tomorrow at 11:30 AM. We close at 5 PM.",
        customerText: CONNOR_ASK,
        now: CONNOR_NOW,
        timezone: "America/New_York",
        customerPhone: "+15551234567"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: findUpcomingBookings as never
      }
    );
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("no_upcoming_booking");
    expect(result.reply).not.toContain("11:30");
    expect(findSlots).not.toHaveBeenCalled();
  });

  it("checks \"can't wait\" against the booking instead of passing it through (fix brief 2)", async () => {
    // "I can't wait to see you tomorrow at 11:30 AM!" is excitement,
    // not a denial: without the fix it returned not_a_confirmation and
    // an unbacked time passed.
    const findSlots = vi.fn(openSlots());
    const findUpcomingBookings = vi.fn(async () => []);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: "I can't wait to see you tomorrow at 11:30 AM!",
        customerText: CONNOR_ASK,
        now: CONNOR_NOW,
        timezone: "America/New_York",
        customerPhone: "+15551234567"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: findUpcomingBookings as never
      }
    );
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("no_upcoming_booking");
    expect(result.reply).not.toContain("11:30");
    expect(findSlots).not.toHaveBeenCalled();

    const backed = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: "I can't wait to see you tomorrow at 11:30 AM!",
        customerText: CONNOR_ASK,
        now: CONNOR_NOW,
        timezone: "America/New_York",
        customerPhone: "+15551234567"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: vi.fn(async () => [{ startIso: CONNOR_BOOKING }]) as never
      }
    );
    expect(backed).toEqual({
      reply: "I can't wait to see you tomorrow at 11:30 AM!",
      rewritten: false,
      reason: "existing_booking"
    });
  });

  it("still returns the rewrite when the team alert throws", async () => {
    const findSlots = vi.fn(openSlots());
    const findUpcomingBookings = vi.fn(async () => []);
    const notifyTeam = vi.fn(async () => {
      throw new Error("pager down");
    });
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: CONNOR_REPLY,
        customerText: CONNOR_ASK,
        now: CONNOR_NOW,
        timezone: "America/New_York",
        customerPhone: "+15551234567"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: findUpcomingBookings as never,
        notifyTeam: notifyTeam as never
      }
    );
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("no_upcoming_booking");
    expect(notifyTeam).toHaveBeenCalledWith(BIZ, "no_upcoming_booking");
  });

  it("still returns the rewrite when the team alert throws a non-Error", async () => {
    const findSlots = vi.fn(openSlots());
    const findUpcomingBookings = vi.fn(async () => []);
    const notifyTeam = vi.fn(async () => {
      throw "pager down";
    });
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: CONNOR_REPLY,
        customerText: CONNOR_ASK,
        now: CONNOR_NOW,
        timezone: "America/New_York",
        customerPhone: "+15551234567"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: findUpcomingBookings as never,
        notifyTeam: notifyTeam as never
      }
    );
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("no_upcoming_booking");
    expect(notifyTeam).toHaveBeenCalledWith(BIZ, "no_upcoming_booking");
  });

  it("fails closed when the booking lookup throws a non-Error", async () => {
    const findSlots = vi.fn(openSlots());
    const findUpcomingBookings = vi.fn(async () => {
      throw "ledger down";
    });
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: CONNOR_REPLY,
        customerText: CONNOR_ASK,
        now: CONNOR_NOW,
        timezone: "America/New_York",
        customerPhone: "+15551234567"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: findUpcomingBookings as never
      }
    );
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("booking_lookup_failed");
    expect(result.reply).not.toContain("11:30");
    expect(findSlots).not.toHaveBeenCalled();
  });

  it("uses the platform booking lookup when no booking finder is injected", async () => {
    findUpcomingMock.mockReset().mockResolvedValue([{ startIso: CONNOR_BOOKING }]);
    const findSlots = vi.fn(openSlots());
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: CONNOR_REPLY,
        customerText: CONNOR_ASK,
        now: CONNOR_NOW,
        timezone: "America/New_York",
        customerPhone: "+15551234567"
      },
      {
        findSlots: findSlots as never
      }
    );
    expect(result).toEqual({ reply: CONNOR_REPLY, rewritten: false, reason: "existing_booking" });
    expect(findUpcomingMock).toHaveBeenCalled();
    expect(findSlots).not.toHaveBeenCalled();
  });
});

describe("availability guard rewrite alerts", () => {
  it("alerts once for a closed slot", async () => {
    const alerts: string[] = [];
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: CONFIRM,
        customerText: ASK,
        now: NOW,
        timezone: "America/New_York"
      },
      {
        findSlots: vi.fn(closedSlots()) as never,
        notifyTeam: async (_id, reason) => {
          alerts.push(reason);
        }
      }
    );
    expect(result.reason).toBe("slot_closed");
    expect(alerts).toEqual(["slot_closed"]);
  });

  it("alerts once for an ambiguous or unparsed time", async () => {
    const alerts: string[] = [];
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: "That time works.",
        customerText: "around 5pm PST",
        now: NOW,
        timezone: "America/New_York"
      },
      {
        findSlots: vi.fn() as never,
        notifyTeam: async (_id, reason) => {
          alerts.push(reason);
        }
      }
    );
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("ambiguous_or_unparsed");
    expect(result.reply).toBe(UNVERIFIED_TIME_REPLY);
    expect(alerts).toEqual(["ambiguous_or_unparsed"]);
  });

  it("alerts once for a Setmore link-only read and for a business-hours-only read", async () => {
    const setmoreAlerts: string[] = [];
    const setmore = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: CONFIRM,
        customerText: ASK,
        now: NOW,
        timezone: "America/New_York"
      },
      {
        findSlots: vi.fn(async () => ({
          ok: false,
          detail: "setmore_link_only",
          data: { bookingLink: "https://example.setmore.com/book" }
        })) as never,
        notifyTeam: async (_id, reason) => {
          setmoreAlerts.push(reason);
        }
      }
    );
    expect(setmore.reason).toBe("setmore_link_only");
    expect(setmoreAlerts).toEqual(["setmore_link_only"]);

    const hoursAlerts: string[] = [];
    const hours = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: CONFIRM,
        customerText: ASK,
        now: NOW,
        timezone: "America/New_York"
      },
      {
        findSlots: vi.fn(async () => ({ ok: false, detail: "business_hours_only" })) as never,
        notifyTeam: async (_id, reason) => {
          hoursAlerts.push(reason);
        }
      }
    );
    expect(hours.reason).toBe("business_hours_only");
    expect(hoursAlerts).toEqual(["business_hours_only"]);
  });

  it("names not_verified_open when the open evidence does not cover the confirmed time", async () => {
    // The pure function owns this reason: a closed read that still lists
    // the confirmed instant cannot be trusted as open, so it rewrites,
    // and the guard alerts on every rewrite, so this reason alerts
    // through the same rule.
    const result = applyAvailabilityEvidence({
      reply: CONFIRM,
      customerText: ASK,
      evidence: {
        status: "closed",
        provider: "google",
        timezone: "America/New_York",
        slots: [{ startIso: NOON_EDT }]
      },
      businessTimezone: "America/New_York",
      now: NOW
    });
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("not_verified_open");
  });
});

describe("availability guard fallback wording", () => {
  it("never asserts a phrase the business knowledge document bans", async () => {
    const identity =
      "Meta has no minimum. Never say Meta requires a minimum ad spend. Management is $500 a week.";
    const banned = policyClaims(identity).banned;
    expect(banned).toContain("meta requires");
    expect(banned).toContain("minimum");

    const replies: string[] = [UNVERIFIED_TIME_REPLY, OWNER_TIME_HANDOFF_REPLY];
    const closed = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: CONFIRM,
        customerText: ASK,
        now: NOW,
        timezone: "America/New_York"
      },
      { findSlots: vi.fn(closedSlots()) as never }
    );
    replies.push(closed.reply);
    const setmore = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: CONFIRM,
        customerText: ASK,
        now: NOW,
        timezone: "America/New_York"
      },
      {
        findSlots: vi.fn(async () => ({
          ok: false,
          detail: "setmore_link_only",
          data: { bookingLink: "https://example.setmore.com/book" }
        })) as never
      }
    );
    replies.push(setmore.reply);
    for (const reply of replies) {
      expect(assertsBanned(reply, banned)).toBe(false);
      expect(reply.toLowerCase()).not.toContain("meta requires");
    }
  });
});

describe("availability guard existing-booking claim without a clock (Tony Buzinski)", () => {
  const TONY_NOW = new Date("2026-11-03T15:00:00.000Z");
  const TONY_BOOKING = "2026-11-03T16:30:00.000Z"; // 10:30 AM CST, 11:30 AM EST
  const TONY_HISTORY =
    "Can we meet Tuesday at 10:30 AM CST?\nHere is my booking link: https://calendly.com/kyp/intro\ni already made an appointment";
  const TONY_REPLY =
    "You are all set! Here is your Zoom link: https://us06web.zoom.us/j/123456789";

  it("passes a claimed existing booking with no instant and skips the slot lookup", async () => {
    const findSlots = vi.fn(closedSlots());
    const findUpcomingBookings = vi.fn(async () => [{ startIso: TONY_BOOKING }]);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: TONY_REPLY,
        customerText: TONY_HISTORY,
        now: TONY_NOW,
        timezone: "America/Chicago",
        customerPhone: "+17785550129"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: findUpcomingBookings as never,
        notifyTeam: async () => {}
      }
    );
    expect(result).toEqual({ reply: TONY_REPLY, rewritten: false, reason: "existing_booking" });
    expect(findSlots).not.toHaveBeenCalled();
  });

  it("matches the same instant named in the other zone (10:30 CST is 11:30 EST)", async () => {
    const findSlots = vi.fn(closedSlots());
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: "You are confirmed for 11:30 AM EST, here is your Zoom link: https://us06web.zoom.us/j/123456789",
        customerText: "Can we meet Tuesday at 11:30 AM EST?",
        now: TONY_NOW,
        timezone: "America/Chicago",
        customerPhone: "+17785550129"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: vi.fn(async () => [{ startIso: TONY_BOOKING }]) as never,
        notifyTeam: async () => {}
      }
    );
    expect(result).toEqual({
      reply: "You are confirmed for 11:30 AM EST, here is your Zoom link: https://us06web.zoom.us/j/123456789",
      rewritten: false,
      reason: "existing_booking"
    });
    expect(findSlots).not.toHaveBeenCalled();
  });

  it("matches an offset-less provider start read as zone wall time", async () => {
    const findSlots = vi.fn(closedSlots());
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: "You are confirmed for 10:30 AM CST, here is your Zoom link: https://us06web.zoom.us/j/123456789",
        customerText: "Can we meet Tuesday at 10:30 AM CST?",
        now: TONY_NOW,
        timezone: "America/Chicago",
        customerPhone: "+17785550129"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: vi.fn(async () => [{ startIso: "2026-11-03T10:30:00" }]) as never,
        notifyTeam: async () => {}
      }
    );
    expect(result.rewritten).toBe(false);
    expect(result.reason).toBe("existing_booking");
    expect(findSlots).not.toHaveBeenCalled();
  });

  it("falls through to the slot check when the claim has no booking behind it", async () => {
    const findSlots = vi.fn(closedSlots());
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: TONY_REPLY,
        customerText: TONY_HISTORY,
        now: TONY_NOW,
        timezone: "America/Chicago",
        customerPhone: "+17785550129"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: vi.fn(async () => []) as never,
        notifyTeam: async () => {}
      }
    );
    expect(result.rewritten).toBe(false);
    expect(result.reason).toBe("not_a_confirmation");
    expect(findSlots).not.toHaveBeenCalled();
  });

  it("fails open when the claimed-booking lookup throws, without a slot lookup", async () => {
    const findSlots = vi.fn(closedSlots());
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: TONY_REPLY,
        customerText: TONY_HISTORY,
        now: TONY_NOW,
        timezone: "America/Chicago",
        customerPhone: "+17785550129"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: vi.fn(async () => {
          throw new Error("ledger down");
        }) as never,
        notifyTeam: async () => {}
      }
    );
    expect(result).toEqual({ reply: TONY_REPLY, rewritten: false, reason: "not_a_confirmation" });
    expect(findSlots).not.toHaveBeenCalled();

    const stringThrown = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: TONY_REPLY,
        customerText: TONY_HISTORY,
        now: TONY_NOW,
        timezone: "America/Chicago",
        customerPhone: "+17785550129"
      },
      {
        findSlots: vi.fn(closedSlots()) as never,
        findUpcomingBookings: vi.fn(async () => {
          throw "ledger down";
        }) as never,
        notifyTeam: async () => {}
      }
    );
    expect(stringThrown).toEqual({
      reply: TONY_REPLY,
      rewritten: false,
      reason: "not_a_confirmation"
    });
  });

  it("passes a non-confirmation reply with no booking claim straight through", async () => {
    const findSlots = vi.fn(closedSlots());
    const findUpcomingBookings = vi.fn(async () => [{ startIso: TONY_BOOKING }]);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: "Thanks, talk soon!",
        customerText: "Can we meet Tuesday at 10:30 AM CST?",
        now: TONY_NOW,
        timezone: "America/Chicago",
        customerPhone: "+17785550129"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: findUpcomingBookings as never,
        notifyTeam: async () => {}
      }
    );
    expect(result).toEqual({
      reply: "Thanks, talk soon!",
      rewritten: false,
      reason: "not_a_confirmation"
    });
    expect(findSlots).not.toHaveBeenCalled();
    expect(findUpcomingBookings).not.toHaveBeenCalled();
  });

  it("skips the booking lookup when no instant parsed and no booking is claimed", async () => {
    const findSlots = vi.fn(closedSlots());
    const findUpcomingBookings = vi.fn(async () => [{ startIso: TONY_BOOKING }]);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: "That time works.",
        customerText: "around 5pm PST",
        now: TONY_NOW,
        timezone: "America/Chicago",
        customerPhone: "+17785550129"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: findUpcomingBookings as never,
        notifyTeam: async () => {}
      }
    );
    expect(findUpcomingBookings).not.toHaveBeenCalled();
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("ambiguous_or_unparsed");
  });

  it("does not pass on a booking at a different time when the zone is unusable", async () => {
    const findSlots = vi.fn(openSlots());
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: CONFIRM,
        customerText: ASK,
        now: NOW,
        timezone: "Bogus/Zone",
        customerPhone: "+17785550129"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: vi.fn(async () => [{ startIso: "2026-10-29T16:00:00.000Z" }]) as never,
        notifyTeam: async () => {}
      }
    );
    expect(result.rewritten).toBe(false);
    expect(result.reason).toBe("verified_open");
    expect(findSlots).toHaveBeenCalled();
  });

  it("passes a claimed booking even when the reply names a clock and needs a check", async () => {
    const findSlots = vi.fn(closedSlots());
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: "You are confirmed for 10:30 AM CST, here is your Zoom link: https://us06web.zoom.us/j/123456789",
        customerText: "i already made an appointment for 10:30 AM CST",
        now: TONY_NOW,
        timezone: "America/Chicago",
        customerPhone: "+17785550129"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: vi.fn(async () => [{ startIso: TONY_BOOKING }]) as never,
        notifyTeam: async () => {}
      }
    );
    expect(result).toEqual({
      reply: "You are confirmed for 10:30 AM CST, here is your Zoom link: https://us06web.zoom.us/j/123456789",
      rewritten: false,
      reason: "existing_booking"
    });
    expect(findSlots).not.toHaveBeenCalled();
  });

  it("does not pass a bare 'I already have your number' off as an existing-booking claim", async () => {
    // cursor/bugbot broad-claim-passes-any-booking: the old claim regex
    // matched "I already have" with no booking object, so "That time
    // works" skipped the slot check whenever the lead held any future
    // booking. The claim now needs a booking object, so the reply is
    // rewritten as unparsed instead of passing on a booking it never
    // claimed.
    const findSlots = vi.fn(closedSlots());
    const findUpcomingBookings = vi.fn(async () => [{ startIso: TONY_BOOKING }]);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: "That time works",
        customerText: "I already have your number",
        now: TONY_NOW,
        timezone: "America/Chicago",
        customerPhone: "+17785550129"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: findUpcomingBookings as never,
        notifyTeam: async () => {}
      }
    );
    expect(findUpcomingBookings).not.toHaveBeenCalled();
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("ambiguous_or_unparsed");
  });

  it("passes a claimed booking with no identity straight through, no lookup", async () => {
    const findSlots = vi.fn(closedSlots());
    const findUpcomingBookings = vi.fn(async () => [{ startIso: TONY_BOOKING }]);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: TONY_REPLY,
        customerText: TONY_HISTORY,
        now: TONY_NOW,
        timezone: "America/Chicago"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: findUpcomingBookings as never,
        notifyTeam: async () => {}
      }
    );
    expect(result).toEqual({ reply: TONY_REPLY, rewritten: false, reason: "not_a_confirmation" });
    expect(findSlots).not.toHaveBeenCalled();
    expect(findUpcomingBookings).not.toHaveBeenCalled();
  });

  it("passes a claimed booking on the default lookup when no lookup dep is given", async () => {
    findUpcomingMock.mockReset().mockResolvedValue([{ startIso: TONY_BOOKING }]);
    const findSlots = vi.fn(closedSlots());
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: TONY_REPLY,
        customerText: TONY_HISTORY,
        now: TONY_NOW,
        timezone: "America/Chicago",
        customerPhone: "+17785550129"
      },
      { findSlots: findSlots as never, notifyTeam: async () => {} }
    );
    expect(result).toEqual({ reply: TONY_REPLY, rewritten: false, reason: "existing_booking" });
    expect(findUpcomingMock).toHaveBeenCalledWith(BIZ, {
      phones: ["+17785550129"],
      email: null
    });
    expect(findSlots).not.toHaveBeenCalled();
  });
});

describe("availability guard booking-link nudge (Duane Bull, Dougie Mckay)", () => {
  // Duane Bull, KYP, Nov 15 2026: booked, then the SMS coworker answered
  // his "No" with a booking link. Times are the real ones (UTC).
  const DUANE_NOW = new Date("2026-11-15T20:34:43.000Z");
  const DUANE_BOOKING = "2026-11-18T14:30:00.000Z"; // Nov 18, 7:30 AM MST
  const DUANE_REPLY =
    "Starting fresh. Fair enough, everyone has to start somewhere. Since you're looking to get those leads coming in, grab a quick spot on James's calendar whenever you're ready to map out a plan: https://calendly.com/james-kyp-ads/my-free-scale-plan";
  // A nudge that is only the booking sentence: the guard has nothing to
  // keep, so it falls back to the booked-time acknowledgement.
  const DUANE_LINK_ONLY =
    "Grab a quick spot on James's calendar whenever you're ready: https://calendly.com/james-kyp-ads/my-free-scale-plan";
  const DUANE_PHONE = "+13689997109";
  const DUANE_BOOKING_ROW = {
    provider: "calendly",
    source: "external",
    eventId: "EV-DUANE",
    startIso: DUANE_BOOKING,
    name: "KYP Ads | Free Strategy Call",
    rescheduled: false
  };

  function linkGuardDeps(bookings: unknown[] | Error) {
    return {
      findSlots: vi.fn(closedSlots()) as never,
      findUpcomingBookings: vi.fn(async () => {
        if (bookings instanceof Error) throw bookings;
        return bookings;
      }) as never,
      notifyTeam: async () => {}
    };
  }

  it("strips the booking-nudge sentence and appends the booked time after the rest", async () => {
    const alerts: string[] = [];
    const findSlots = vi.fn(closedSlots());
    const findUpcomingBookings = vi.fn(async () => [DUANE_BOOKING_ROW]);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: DUANE_REPLY,
        customerText: "No",
        now: DUANE_NOW,
        timezone: "America/Phoenix",
        customerPhone: DUANE_PHONE
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: findUpcomingBookings as never,
        notifyTeam: async (_id, reason) => {
          alerts.push(reason);
        }
      }
    );
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("already_booked_link_removed");
    expect(result.reply).toBe(
      "Starting fresh. Fair enough, everyone has to start somewhere. " +
        "Looks like you already have a booking: KYP Ads | Free Strategy Call on Wed, Nov 18, 7:30 AM MST. " +
        "You're all set, let me know if you need to move it."
    );
    expect(result.reply).not.toContain("calendly.com");
    expect(result.reply).not.toContain("grab a quick spot");
    expect(findSlots).not.toHaveBeenCalled();
    expect(findUpcomingBookings).toHaveBeenCalledWith(BIZ, {
      phones: [DUANE_PHONE],
      email: null
    });
    expect(alerts).toEqual([]);
  });

  it("names the soonest booking when several upcoming bookings exist", async () => {
    const later = { ...DUANE_BOOKING_ROW, eventId: "EV-LATER", startIso: "2026-11-20T14:30:00.000Z" };
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: DUANE_LINK_ONLY,
        customerText: "No",
        now: DUANE_NOW,
        timezone: "America/Phoenix",
        customerPhone: DUANE_PHONE
      },
      linkGuardDeps([later, DUANE_BOOKING_ROW])
    );
    expect(result.rewritten).toBe(true);
    expect(result.reply).toContain("Nov 18");
    expect(result.reply).not.toContain("Nov 20");
  });

  it("acknowledges a booking with no start and no name, still with no link", async () => {
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: DUANE_LINK_ONLY,
        customerText: "No",
        now: DUANE_NOW,
        timezone: "America/Phoenix",
        customerPhone: DUANE_PHONE
      },
      linkGuardDeps([
        {
          provider: "calendly",
          source: "external",
          eventId: "EV-NOSTART",
          startIso: "",
          name: null,
          rescheduled: false
        }
      ])
    );
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("already_booked_link_removed");
    expect(result.reply).toContain("already have a booking");
    expect(result.reply).not.toContain("calendly.com");
  });

  it("acknowledges a booking with a start but no name", async () => {
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: DUANE_LINK_ONLY,
        customerText: "No",
        now: DUANE_NOW,
        timezone: "America/Phoenix",
        customerPhone: DUANE_PHONE
      },
      linkGuardDeps([{ ...DUANE_BOOKING_ROW, name: null }])
    );
    expect(result.rewritten).toBe(true);
    expect(result.reply).toContain("Nov 18");
    expect(result.reply).toContain("7:30 AM");
  });

  it("passes the nudge through when no upcoming booking exists", async () => {
    const findUpcomingBookings = vi.fn(async () => []);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: DUANE_REPLY,
        customerText: "No",
        now: DUANE_NOW,
        timezone: "America/Phoenix",
        customerPhone: DUANE_PHONE
      },
      {
        findSlots: vi.fn(closedSlots()) as never,
        findUpcomingBookings: findUpcomingBookings as never,
        notifyTeam: async () => {}
      }
    );
    expect(result).toEqual({ reply: DUANE_REPLY, rewritten: false, reason: "not_a_confirmation" });
    expect(findUpcomingBookings).toHaveBeenCalledWith(BIZ, {
      phones: [DUANE_PHONE],
      email: null
    });
  });

  it("passes the nudge through when only a past booking exists", async () => {
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: DUANE_REPLY,
        customerText: "No",
        now: DUANE_NOW,
        timezone: "America/Phoenix",
        customerPhone: DUANE_PHONE
      },
      linkGuardDeps([{ ...DUANE_BOOKING_ROW, startIso: "2026-11-14T14:30:00.000Z" }])
    );
    expect(result).toEqual({ reply: DUANE_REPLY, rewritten: false, reason: "not_a_confirmation" });
  });

  it("fails open when the booking lookup throws, without an alert", async () => {
    const alerts: string[] = [];
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: DUANE_REPLY,
        customerText: "No",
        now: DUANE_NOW,
        timezone: "America/Phoenix",
        customerPhone: DUANE_PHONE
      },
      {
        findSlots: vi.fn(closedSlots()) as never,
        findUpcomingBookings: vi.fn(async () => {
          throw new Error("calendly down");
        }) as never,
        notifyTeam: async (_id, reason) => {
          alerts.push(reason);
        }
      }
    );
    expect(result).toEqual({ reply: DUANE_REPLY, rewritten: false, reason: "not_a_confirmation" });
    expect(alerts).toEqual([]);
  });

  it("skips the lookup entirely when no identity is known", async () => {
    const findUpcomingBookings = vi.fn(async () => [DUANE_BOOKING_ROW]);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: DUANE_REPLY,
        customerText: "No",
        now: DUANE_NOW,
        timezone: "America/Phoenix"
      },
      {
        findSlots: vi.fn(closedSlots()) as never,
        findUpcomingBookings: findUpcomingBookings as never,
        notifyTeam: async () => {}
      }
    );
    expect(result).toEqual({ reply: DUANE_REPLY, rewritten: false, reason: "not_a_confirmation" });
    expect(findUpcomingBookings).not.toHaveBeenCalled();
  });

  it("passes the email identity to the lookup when no phone is known", async () => {
    const findUpcomingBookings = vi.fn(async () => [DUANE_BOOKING_ROW]);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: DUANE_REPLY,
        customerText: "No",
        now: DUANE_NOW,
        timezone: "America/Phoenix",
        customerEmail: "dougie-current@example.com"
      },
      {
        findSlots: vi.fn(closedSlots()) as never,
        findUpcomingBookings: findUpcomingBookings as never,
        notifyTeam: async () => {}
      }
    );
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("already_booked_link_removed");
    expect(findUpcomingBookings).toHaveBeenCalledWith(BIZ, {
      phones: [],
      email: "dougie-current@example.com"
    });
  });

  it("leaves a time confirmation with a booking link on the slot-check path", async () => {
    const findSlots = vi.fn(openSlots());
    const findUpcomingBookings = vi.fn(async () => [
      { ...DUANE_BOOKING_ROW, startIso: "2026-10-29T16:00:00.000Z" }
    ]);
    const reply =
      "You're confirmed for 12pm EDT, here is your booking link: https://calendly.com/james-kyp-ads/my-free-scale-plan";
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply,
        customerText: ASK,
        now: NOW,
        timezone: "America/New_York",
        customerPhone: "+17785550129"
      },
      {
        findSlots: findSlots as never,
        findUpcomingBookings: findUpcomingBookings as never,
        notifyTeam: async () => {}
      }
    );
    expect(result).toEqual({ reply, rewritten: false, reason: "verified_open" });
    expect(findSlots).toHaveBeenCalled();
  });

  it("loads the business timezone when none is passed, and falls back to UTC when the load throws", async () => {
    const loaded = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: DUANE_LINK_ONLY,
        customerText: "No",
        now: DUANE_NOW,
        customerPhone: DUANE_PHONE
      },
      {
        findSlots: vi.fn(closedSlots()) as never,
        findUpcomingBookings: vi.fn(async () => [DUANE_BOOKING_ROW]) as never,
        businessTimezone: async () => "America/Phoenix",
        notifyTeam: async () => {}
      }
    );
    expect(loaded.rewritten).toBe(true);
    expect(loaded.reply).toContain("7:30 AM");

    const utc = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: DUANE_LINK_ONLY,
        customerText: "No",
        now: DUANE_NOW,
        customerPhone: DUANE_PHONE
      },
      {
        findSlots: vi.fn(closedSlots()) as never,
        findUpcomingBookings: vi.fn(async () => [DUANE_BOOKING_ROW]) as never,
        businessTimezone: async () => {
          throw new Error("no zone");
        },
        notifyTeam: async () => {}
      }
    );
    expect(utc.rewritten).toBe(true);
    expect(utc.reply).toContain("2:30 PM");
    expect(utc.reply).toContain("UTC");
  });

  it("falls back to the raw start when the zone is not a real IANA zone", async () => {
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: DUANE_LINK_ONLY,
        customerText: "No",
        now: DUANE_NOW,
        timezone: "Bogus/Zone",
        customerPhone: DUANE_PHONE
      },
      linkGuardDeps([DUANE_BOOKING_ROW])
    );
    expect(result.rewritten).toBe(true);
    expect(result.reply).toContain(DUANE_BOOKING);
  });

  it("acknowledges a booking with no start but a name", async () => {
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: DUANE_LINK_ONLY,
        customerText: "No",
        now: DUANE_NOW,
        timezone: "America/Phoenix",
        customerPhone: DUANE_PHONE
      },
      linkGuardDeps([{ ...DUANE_BOOKING_ROW, startIso: "" }])
    );
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("already_booked_link_removed");
    expect(result.reply).toContain("KYP Ads | Free Strategy Call");
    expect(result.reply).not.toContain("calendly.com");
  });

  it("uses the default booking lookup when no lookup dep is given", async () => {
    findUpcomingMock.mockReset().mockResolvedValue([DUANE_BOOKING_ROW]);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: DUANE_REPLY,
        customerText: "No",
        now: DUANE_NOW,
        timezone: "America/Phoenix",
        customerPhone: DUANE_PHONE
      },
      { findSlots: vi.fn(closedSlots()) as never, notifyTeam: async () => {} }
    );
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("already_booked_link_removed");
    expect(findUpcomingMock).toHaveBeenCalledWith(BIZ, {
      phones: [DUANE_PHONE],
      email: null
    });
  });

  it("defaults the clock to now when no now is passed", async () => {
    const future = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: DUANE_REPLY,
        customerText: "No",
        timezone: "America/Phoenix",
        customerPhone: DUANE_PHONE
      },
      linkGuardDeps([{ ...DUANE_BOOKING_ROW, startIso: future }])
    );
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("already_booked_link_removed");
    expect(result.reply).not.toContain("calendly.com");
  });

  it("falls back to the default business-timezone loader, and to UTC when it answers null", async () => {
    vi.mocked(getBusinessTimezone).mockResolvedValue(null);
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: DUANE_LINK_ONLY,
        customerText: "No",
        now: DUANE_NOW,
        customerPhone: DUANE_PHONE
      },
      {
        findSlots: vi.fn(closedSlots()) as never,
        findUpcomingBookings: vi.fn(async () => [DUANE_BOOKING_ROW]) as never,
        notifyTeam: async () => {}
      }
    );
    expect(result.rewritten).toBe(true);
    expect(result.reply).toContain("2:30 PM");
    expect(result.reply).toContain("UTC");
    expect(getBusinessTimezone).toHaveBeenCalledWith(BIZ);
  });

  it("fails open when the booking lookup throws a bare string", async () => {
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: DUANE_REPLY,
        customerText: "No",
        now: DUANE_NOW,
        timezone: "America/Phoenix",
        customerPhone: DUANE_PHONE
      },
      {
        findSlots: vi.fn(closedSlots()) as never,
        findUpcomingBookings: vi.fn(async () => {
          throw "calendly down";
        }) as never,
        notifyTeam: async () => {}
      }
    );
    expect(result).toEqual({ reply: DUANE_REPLY, rewritten: false, reason: "not_a_confirmation" });
  });
});

describe("availability guard booking-link rework (NCPO review, Nov 20 2026)", () => {
  const NOW = new Date("2026-11-15T20:34:43.000Z");
  const BOOKING = "2026-11-18T14:30:00.000Z"; // Nov 18, 7:30 AM MST
  const PHONE = "+13689997109";
  const ROW = {
    provider: "calendly",
    source: "external",
    eventId: "EV-DUANE",
    startIso: BOOKING,
    name: "KYP Ads | Free Strategy Call",
    rescheduled: false
  };
  const GENERAL_LINK = "https://calendly.com/james-kyp-ads/my-free-scale-plan";
  const LINK_ONLY = `Grab a quick spot on James's calendar whenever you're ready: ${GENERAL_LINK}`;
  const BOOKED_LINE =
    "Looks like you already have a booking: KYP Ads | Free Strategy Call on Wed, Nov 18, 7:30 AM MST. " +
    "You're all set, let me know if you need to move it.";

  function deps(bookings: unknown[] = [ROW]) {
    return {
      findSlots: vi.fn(closedSlots()) as never,
      findUpcomingBookings: vi.fn(async () => bookings) as never,
      notifyTeam: async () => {}
    };
  }

  async function guard(reply: string, customerText: string) {
    return guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply,
        customerText,
        now: NOW,
        timezone: "America/Phoenix",
        customerPhone: PHONE
      },
      deps()
    );
  }

  it("passes a reschedule link when the turn asks to reschedule", async () => {
    const reply =
      "No problem. Here is your reschedule link: https://calendly.com/reschedulings/1d896eae-e5a9-4f53-a1a6-e50bfa4bb98d";
    const result = await guard(reply, "I need to reschedule my appointment");
    expect(result).toEqual({ reply, rewritten: false, reason: "not_a_confirmation" });
  });

  it("passes the general scheduling link when the turn asks to reschedule and no per-booking link exists", async () => {
    // knowledge_precedence tells the AI to send the scheduling link for a
    // reschedule when no per-booking reschedule link is listed. That link
    // starts a new booking, it does not nudge an already-booked lead.
    const reply = `No problem. Pick a new time here: ${GENERAL_LINK}`;
    const result = await guard(reply, "I need to reschedule, something came up");
    expect(result).toEqual({ reply, rewritten: false, reason: "not_a_confirmation" });
  });

  it("passes the link when the turn asks to cancel", async () => {
    const reply = `You can pick a new time here if you change your mind: ${GENERAL_LINK}`;
    const result = await guard(reply, "I need to cancel my appointment");
    expect(result).toEqual({ reply, rewritten: false, reason: "not_a_confirmation" });
  });

  it("passes the link when the turn asks to change the booking", async () => {
    const reply = `You can pick a new time here: ${GENERAL_LINK}`;
    const result = await guard(reply, "Can we change our appointment to Thursday?");
    expect(result).toEqual({ reply, rewritten: false, reason: "not_a_confirmation" });
  });

  it("still guards a link when the turn only changes the subject", async () => {
    const result = await guard(LINK_ONLY, "Can we change the subject?");
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("already_booked_link_removed");
    expect(result.reply).not.toContain("calendly.com");
  });

  it("still guards when the turn names a family member with no booking word", async () => {
    // "for my wife" alone is not an additional-booking ask: it needs a
    // booking word beside it, so a vague "hold a spot" does not pass the
    // nudge through.
    const result = await guard(LINK_ONLY, "Can you hold a spot for my wife?");
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("already_booked_link_removed");
    expect(result.reply).not.toContain("calendly.com");
  });

  it("passes the link when the turn asks for another booking", async () => {
    const reply = `Of course. Grab a spot here: ${GENERAL_LINK}`;
    const result = await guard(reply, "Can I book another appointment for my wife?");
    expect(result).toEqual({ reply, rewritten: false, reason: "not_a_confirmation" });
  });

  it("passes the link when the turn asks for a second booking", async () => {
    const reply = `Of course. Grab a spot here: ${GENERAL_LINK}`;
    const result = await guard(reply, "I need a second session next week");
    expect(result).toEqual({ reply, rewritten: false, reason: "not_a_confirmation" });
  });

  it("passes the link when the turn books for a family member", async () => {
    const reply = `Of course. Grab a spot here: ${GENERAL_LINK}`;
    const result = await guard(reply, "Can I book one for my husband too?");
    expect(result).toEqual({ reply, rewritten: false, reason: "not_a_confirmation" });
  });

  it("passes the link when the turn only asks for another day", async () => {
    // NCPO review, Nov 20 2026: "another day" is a different day for the
    // same booking, a reschedule ask, not a second booking. The earlier
    // rework test guarded it; the review overturns that call.
    const reply = `Of course. Grab a spot here: ${GENERAL_LINK}`;
    const result = await guard(reply, "Can we do another day instead?");
    expect(result).toEqual({ reply, rewritten: false, reason: "not_a_confirmation" });
  });

  it("appends the booked time after a one-word lead-in, never a bare fragment", async () => {
    // NCPO review, Nov 20 2026, test 2: the nudge sentence is stripped
    // and the booked-time line follows what is left.
    const reply = `Great! If you need another, grab a spot: ${GENERAL_LINK}`;
    const result = await guard(reply, "No");
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("already_booked_link_removed");
    expect(result.reply).toBe(`Great! ${BOOKED_LINE}`);
    expect(result.reply).not.toContain("calendly.com");
  });

  it("keeps line breaks in what is left after stripping the nudge", async () => {
    // NCPO review, Nov 20 2026 (optional): stripping a nudge sentence
    // keeps the reply's line breaks instead of collapsing them to spaces.
    // The nudge sentence ends with punctuation so the line after it is
    // its own sentence; a bare link with no trailing punctuation would
    // join the next line into the same sentence, as before.
    const reply = `Thanks!\nGrab a quick spot on James's calendar: ${GENERAL_LINK} whenever you're ready.\nLet me know if that works.`;
    const result = await guard(reply, "No");
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("already_booked_link_removed");
    expect(result.reply).toBe(`Thanks!\nLet me know if that works. ${BOOKED_LINE}`);
    expect(result.reply).not.toContain("calendly.com");
  });

  it.each([
    ["push the call", "can we push my call to next week?"],
    ["bump the appointment", "can you bump my appointment to Friday?"],
    ["move the booking back", "can we move back my appointment to next week?"],
    ["move it back", "can we move it back a day?"],
    ["a different time", "need a different time"],
    ["a different day", "can we do a different day?"],
    ["another day", "can we do another day?"],
    ["another time", "can we do another time?"],
    ["cannot do a named day", "I can't do Wednesday"],
    ["something came up", "Something came up"]
  ])("passes the general link when the turn asks to reschedule (%s)", async (_label, turn) => {
    // NCPO review, Nov 20 2026: each phrasing is a reschedule ask, so
    // the general link passes through unchanged, the way the AI is told
    // to send the scheduling link for a reschedule.
    const reply = `No problem. Pick a new time here: ${GENERAL_LINK}`;
    const result = await guard(reply, turn);
    expect(result).toEqual({ reply, rewritten: false, reason: "not_a_confirmation" });
  });

  it("still guards when the turn only asks about a different time zone", async () => {
    // "Different time zone" is not a different time: the zone lookahead
    // keeps the guard firing.
    const result = await guard(LINK_ONLY, "Can you send a link for a different time zone?");
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("already_booked_link_removed");
    expect(result.reply).toContain("Nov 18");
    expect(result.reply).not.toContain("calendly.com");
  });

  it("passes a Calendly per-booking reschedule link on its own", async () => {
    const reply =
      "Here is your reschedule link: https://calendly.com/reschedulings/1d896eae-e5a9-4f53-a1a6-e50bfa4bb98d";
    const result = await guard(reply, "No");
    expect(result).toEqual({ reply, rewritten: false, reason: "not_a_confirmation" });
  });

  it("passes a Calendly per-booking cancel link on its own", async () => {
    const reply =
      "Here is your cancel link: https://calendly.com/cancellations/1d896eae-e5a9-4f53-a1a6-e50bfa4bb98d";
    const result = await guard(reply, "No");
    expect(result).toEqual({ reply, rewritten: false, reason: "not_a_confirmation" });
  });

  it("passes a Cal.com per-booking manage link on its own", async () => {
    const reply = "Here is your booking link: https://cal.com/booking/abc123def";
    const result = await guard(reply, "No");
    expect(result).toEqual({ reply, rewritten: false, reason: "not_a_confirmation" });
  });

  it("passes an Acuity per-booking view-or-change link on its own", async () => {
    const reply =
      "View or change your appointment here: https://app.acuityscheduling.com/schedule.php?owner=32639029&id%5B%5D=6965ad373ecb9559e653f6dcbc19918c&action=appt&ref=email";
    const result = await guard(reply, "No");
    expect(result).toEqual({ reply, rewritten: false, reason: "not_a_confirmation" });
  });

  it("passes an Acuity per-booking link identified by its appointment id", async () => {
    const reply =
      "View or change your appointment here: https://app.acuityscheduling.com/schedule.php?owner=32639029&apptId=1414932698&ref=email";
    const result = await guard(reply, "No");
    expect(result).toEqual({ reply, rewritten: false, reason: "not_a_confirmation" });
  });

  it("still guards a general Acuity scheduling page link", async () => {
    const reply =
      "Grab a spot here: https://app.acuityscheduling.com/schedule.php?owner=32639029";
    const result = await guard(reply, "No");
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("already_booked_link_removed");
    expect(result.reply).not.toContain("acuityscheduling.com");
  });

  it("still guards a general Cal.com event link", async () => {
    const reply = "Grab a spot here: https://cal.com/james/30min";
    const result = await guard(reply, "No");
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("already_booked_link_removed");
    expect(result.reply).not.toContain("cal.com");
  });

  it("keeps the rest of a mixed reply, drops the nudge sentence, and appends the booked time", async () => {
    const reply = `Thanks for letting me know. Grab a quick spot on the calendar whenever you are ready: ${GENERAL_LINK}`;
    const result = await guard(reply, "No");
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("already_booked_link_removed");
    expect(result.reply).toBe(`Thanks for letting me know. ${BOOKED_LINE}`);
    expect(result.reply).not.toContain("calendly.com");
  });

  it("keeps a reschedule-link sentence, drops the general nudge, and appends the booked time", async () => {
    const reply =
      `Here is your reschedule link: https://calendly.com/reschedulings/abc. ` +
      `If you would rather start fresh, grab a spot here: ${GENERAL_LINK}`;
    const result = await guard(reply, "No");
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("already_booked_link_removed");
    expect(result.reply).toBe(
      `Here is your reschedule link: https://calendly.com/reschedulings/abc. ${BOOKED_LINE}`
    );
    expect(result.reply).not.toContain("my-free-scale-plan");
  });

  it("falls back to the booked-time acknowledgement only when nothing is left", async () => {
    const result = await guard(LINK_ONLY, "No");
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("already_booked_link_removed");
    expect(result.reply).toContain("KYP Ads | Free Strategy Call");
    expect(result.reply).toContain("Nov 18");
    expect(result.reply).toContain("7:30 AM");
    expect(result.reply).not.toContain("calendly.com");
  });

  it("guards a booking link even when the turn claims an existing booking", async () => {
    const result = await guard(LINK_ONLY, "i already made an appointment");
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("already_booked_link_removed");
    expect(result.reply).toContain("Nov 18");
    expect(result.reply).toContain("7:30 AM");
    expect(result.reply).not.toContain("calendly.com");
  });

  it("keeps the rest of a mixed reply in the claim branch too, then appends the booked time", async () => {
    const reply = `You are all set. Grab a spot here if you need anything else: ${GENERAL_LINK}`;
    const result = await guard(reply, "i already made an appointment");
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("already_booked_link_removed");
    expect(result.reply).toBe(`You are all set. ${BOOKED_LINE}`);
    expect(result.reply).not.toContain("calendly.com");
  });

  it("still passes a reschedule link in the claim branch when the turn asks to reschedule", async () => {
    const reply =
      "Here is your reschedule link: https://calendly.com/reschedulings/abc";
    const result = await guard(reply, "i already made an appointment and I need to reschedule it");
    expect(result).toEqual({ reply, rewritten: false, reason: "existing_booking" });
  });

  it("guards a booking link in the claim branch when no now is passed", async () => {
    const future = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: LINK_ONLY,
        customerText: "i already made an appointment",
        timezone: "America/Phoenix",
        customerPhone: PHONE
      },
      {
        findSlots: vi.fn(closedSlots()) as never,
        findUpcomingBookings: vi.fn(async () => [{ ...ROW, startIso: future }]) as never,
        notifyTeam: async () => {}
      }
    );
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("already_booked_link_removed");
    expect(result.reply).not.toContain("calendly.com");
  });
});

describe("availability guard late-join gate", () => {
  const lateNow = new Date("2026-12-18T18:29:00.000Z");
  const ask = "is it too late to jump on now?";
  const invite = "No worries at all, jump on in: https://zoom.example.com/j/123";

  it("rewrites when the next event starts in 1 minute", async () => {
    const alerts: string[] = [];
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: invite,
        customerText: ask,
        now: lateNow,
        timezone: "America/Phoenix",
        customerPhone: "+15555550101"
      },
      {
        lateJoinCalendar: async () => ({
          readable: true,
          contactMeetingActive: true,
          nextEventStartsAt: "2026-12-18T18:30:00.000Z",
          bookingLink: "https://book.example.com/test"
        }),
        notifyTeam: async (_id, reason) => {
          alerts.push(reason);
        }
      }
    );
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("late_join_next_event_soon");
    expect(result.reply).toContain("https://book.example.com/test");
    expect(result.reply).not.toContain("jump on in");
    expect(alerts).toEqual(["late_join_next_event_soon"]);
  });

  it("allows the join when the meeting is active and nothing is upcoming", async () => {
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: invite,
        customerText: ask,
        now: lateNow,
        timezone: "America/Phoenix",
        customerPhone: "+15555550101"
      },
      {
        lateJoinCalendar: async () => ({
          readable: true,
          contactMeetingActive: true,
          nextEventStartsAt: null
        }),
        notifyTeam: async () => {}
      }
    );
    expect(result).toEqual({
      reply: invite,
      rewritten: false,
      reason: "late_join_meeting_active"
    });
  });

  it.each([
    ["an Error", new Error("notify down")],
    ["a non-Error", "notify down"]
  ])("still rewrites when the team notify throws %s", async (_label, thrown) => {
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: invite,
        customerText: ask,
        now: lateNow,
        timezone: "America/Phoenix",
        customerPhone: "+15555550101"
      },
      {
        lateJoinCalendar: async () => ({
          readable: true,
          contactMeetingActive: true,
          nextEventStartsAt: "2026-12-18T18:30:00.000Z",
          bookingLink: "https://book.example.com/test"
        }),
        notifyTeam: async () => {
          throw thrown;
        }
      }
    );
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("late_join_next_event_soon");
    expect(result.reply).toContain("https://book.example.com/test");
    expect(result.reply).not.toContain("jump on in");
  });

  it("fails closed on a bare affirmation with no identity and no clock", async () => {
    const alerts: string[] = [];
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: "Yes, absolutely, go ahead.",
        customerText: ask,
        timezone: "America/Phoenix"
      },
      {
        notifyTeam: async (_id, reason) => {
          alerts.push(reason);
        }
      }
    );
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("late_join_calendar_unreadable");
    expect(alerts).toEqual(["late_join_calendar_unreadable"]);
  });

  it("fails closed when the calendar throws a non-Error, default notify", async () => {
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: invite,
        customerText: ask,
        now: lateNow,
        timezone: "America/Phoenix",
        customerPhone: "+15555550101"
      },
      {
        lateJoinCalendar: async () => {
          throw "calendar down";
        }
      }
    );
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("late_join_calendar_unreadable");
    expect(result.reply).not.toContain("jump on in");
  });

  it("fails closed when the calendar cannot be read", async () => {
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: invite,
        customerText: ask,
        now: lateNow,
        timezone: "America/Phoenix",
        customerPhone: "+15555550101"
      },
      {
        lateJoinCalendar: async () => {
          throw new Error("calendar down");
        },
        notifyTeam: async () => {}
      }
    );
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("late_join_calendar_unreadable");
    expect(result.reply).not.toContain("jump on in");
  });

  it("leaves a decline that merely contains an affirmation alone", async () => {
    const alerts: string[] = [];
    const reply = "No worries, we already wrapped up. Let's reschedule for tomorrow.";
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply,
        customerText: ask,
        now: lateNow,
        timezone: "America/Phoenix",
        customerPhone: "+15555550101"
      },
      {
        lateJoinCalendar: async () => ({
          readable: false,
          contactMeetingActive: false
        }),
        notifyTeam: async (_id, reason) => {
          alerts.push(reason);
        }
      }
    );
    expect(result.rewritten).toBe(false);
    expect(result.reply).toBe(reply);
    expect(alerts).toEqual([]);
  });

  it("still verifies a clock time confirmed alongside an allowed join", async () => {
    const reply =
      "Yes, jump on in: https://zoom.example.com/j/123. You are also confirmed for 12pm EDT tomorrow.";
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply,
        customerText: ask,
        now: lateNow,
        timezone: "America/New_York",
        customerPhone: "+15555550101"
      },
      {
        lateJoinCalendar: async () => ({
          readable: true,
          contactMeetingActive: true,
          nextEventStartsAt: null
        }),
        findSlots: vi.fn(closedSlots()) as never,
        findUpcomingBookings: vi.fn(async () => []) as never,
        notifyTeam: async () => {}
      }
    );
    expect(result.rewritten).toBe(true);
    expect(result.reason).not.toBe("late_join_meeting_active");
  });
});
