import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/calendar-tools/handlers", () => ({
  findCalendarSlots: vi.fn()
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
        customerPhone: "+15555550142"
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
      phones: ["+15555550142"],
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
        customerPhone: "+15555550142"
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
        customerPhone: "+15555550142"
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
        customerPhone: "+15555550142"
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
        customerPhone: "+15555550142"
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
        customerPhone: "+15555550142"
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
        customerPhone: "+15555550142"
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
        customerPhone: "+15555550142"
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
        customerPhone: "+15555550142"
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
        customerPhone: "+15555550142"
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
        customerPhone: "+15555550142"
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
        customerPhone: "+15555550142"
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
        customerPhone: "+15555550142"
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
        customerPhone: "+15555550142"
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
        customerPhone: "+15555550142"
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
        customerPhone: "+15555550142"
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
        customerPhone: "+15555550142"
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
        customerPhone: "+15555550142"
      },
      { findSlots: findSlots as never, notifyTeam: async () => {} }
    );
    expect(result).toEqual({ reply: TONY_REPLY, rewritten: false, reason: "existing_booking" });
    expect(findUpcomingMock).toHaveBeenCalledWith(BIZ, {
      phones: ["+15555550142"],
      email: null
    });
    expect(findSlots).not.toHaveBeenCalled();
  });
});
