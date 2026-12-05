/**
 * Fail-first tests for booking confirmations only after a confirmed
 * booking (NCPO brief, Brian Dec 4 audit pt1418u).
 *
 * Sabrina Wilhite (BA Fitness): Dec 2 1:45 PM she texted "Thursday at 12 PM
 * works perfect". The AI replied "Awesome, I have you down for Thursday,
 * December 3 at 12:00 PM Mountain time..." with no booking on file, and at
 * 2:46 PM a connector text said "You're all set, Sabrina! Brett will call
 * you tomorrow, Thursday 12/3, at 12:00 PM Mountain time". Neither phrase
 * was in replyAssertsExistingBooking, and MCP send_sms had no guard at all.
 * With no booking, both texts must be rewritten to neutral wording plus a
 * team alert; with a live booking for that time, they pass unchanged.
 *
 * The Hannah/Margarita fast-path failures live here too, because they are
 * assertions about functions that already exist on main.
 */

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/calendar-tools/handlers", () => ({
  // Closed slots: the requested instant is never open, so the old slot
  // path rewrites with the closed reply instead of crashing on undefined.
  findCalendarSlots: vi.fn(async () => ({
    ok: true,
    data: { provider: "google", slots: [{ startIso: "2026-12-04T16:00:00.000Z" }] }
  }))
}));
vi.mock("@/lib/booking-page/service", () => ({
  listSlotsForBusiness: vi.fn(async () => ({
    ok: true,
    slots: [{ startIso: "2026-12-04T16:00:00.000Z" }],
    timezone: "America/Denver"
  }))
}));
vi.mock("@/lib/db/businesses", () => ({
  getBusinessTimezone: vi.fn()
}));

const findUpcomingMock = vi.fn();
vi.mock("@/lib/calendar-tools/attendee-bookings", () => ({
  findUpcomingBookingsForAttendee: (...args: unknown[]) => findUpcomingMock(...args)
}));

import {
  replyAssertsExistingBooking,
  assertedBookingInstantsBySentence
} from "../supabase/functions/_shared/availability_confirmation";
import { isStopKeyword } from "../supabase/functions/_shared/telnyx_sms_compliance";
import { matchesExplicitStopRequest } from "../supabase/functions/_shared/do_not_contact";
import { customerAskedNoReply } from "../supabase/functions/_shared/sms_no_reply";
import { guardOutgoingTimeConfirmation } from "@/lib/calendar-tools/availability-guard";
import { getBusinessTimezone } from "@/lib/db/businesses";

const BIZ = "11111111-1111-4111-8111-111111111111";
const PHONE = "+15551234567";
// Tue Dec 2 2026, 1:45 PM MST (Sabrina's text). Dec 3 is a Thursday.
const NOW = new Date("2026-12-02T20:45:00.000Z");
const THURSDAY_NOON_MST = "2026-12-03T19:00:00.000Z";
const CUSTOMER_TEXT = "Thursday at 12 PM works perfect";

const AI_REPLY =
  "Awesome, I have you down for Thursday, December 3 at 12:00 PM Mountain time. " +
  "Someone from the team will follow up to confirm everything shortly!";

const CONNECTOR_TEXT =
  "You're all set, Sabrina! Brett will call you tomorrow, Thursday 12/3, at 12:00 PM Mountain time";

describe("carrier stop keyword, punctuation tolerant (Hannah)", () => {
  it("matches Stop with trailing punctuation, the way the webhook receives it", () => {
    // bodyNorm is the raw body trimmed and upper-cased.
    expect(isStopKeyword("STOP.")).toBe(true);
    expect(isStopKeyword("STOP!")).toBe(true);
    expect(isStopKeyword("STOP")).toBe(true);
    expect(isStopKeyword("STOPP")).toBe(false);
    expect(isStopKeyword("HELP")).toBe(false);
  });

  it("matches a bare stop sentence the explicit-stop regex misses", () => {
    expect(matchesExplicitStopRequest("Stop.")).toBe(true);
    expect(matchesExplicitStopRequest("Stop out")).toBe(true);
    expect(matchesExplicitStopRequest("Stop!")).toBe(true);
  });
});

describe("no-reply and deny list (regression guards)", () => {
  it("keeps the #2433 no-reply close", () => {
    expect(customerAskedNoReply("Please don't respond.")).toBe(true);
  });

  it("does not treat benign stop words as a stop", () => {
    expect(matchesExplicitStopRequest("stop by the office tomorrow")).toBe(false);
    expect(matchesExplicitStopRequest("don't stop calling")).toBe(false);
  });
});

describe("replyAssertsExistingBooking, widened phrases (Sabrina)", () => {
  it("catches 'I have you down for' with a time", () => {
    expect(replyAssertsExistingBooking(AI_REPLY)).toBe(true);
    const groups = assertedBookingInstantsBySentence(AI_REPLY, "America/Denver", NOW);
    expect(groups.groups.flat()).toContain(Date.parse(THURSDAY_NOON_MST));
  });

  it("catches 'You're all set' with the time across sentences", () => {
    expect(replyAssertsExistingBooking(CONNECTOR_TEXT)).toBe(true);
    const groups = assertedBookingInstantsBySentence(CONNECTOR_TEXT, "America/Denver", NOW);
    expect(groups.groups.flat()).toContain(Date.parse(THURSDAY_NOON_MST));
  });

  it("catches the claim in one sentence and the time in another", () => {
    const cross =
      "You're all set, Sabrina! Thursday, December 3 at 12:00 PM. Brett will call you then.";
    expect(replyAssertsExistingBooking(cross)).toBe(true);
    const groups = assertedBookingInstantsBySentence(cross, "America/Denver", NOW);
    expect(groups.groups.flat()).toContain(Date.parse(THURSDAY_NOON_MST));
  });

  it("still catches the original #2398 phrases", () => {
    expect(replyAssertsExistingBooking("See you tomorrow at 11:30 AM!")).toBe(true);
    expect(replyAssertsExistingBooking("Your call is at 11:30 AM tomorrow.")).toBe(true);
  });

  it("does not treat a question or an invitation as an assertion", () => {
    expect(replyAssertsExistingBooking("Would Thursday at 12:00 PM work for you?")).toBe(false);
    expect(replyAssertsExistingBooking("Pick a time that works for you on Thursday at 12:00 PM.")).toBe(false);
  });
});

describe("guardOutgoingTimeConfirmation on Sabrina texts", () => {
  async function guard(reply: string, bookings: unknown[]) {
    findUpcomingMock.mockReset();
    findUpcomingMock.mockResolvedValue(bookings);
    const alerts: string[] = [];
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply,
        customerText: CUSTOMER_TEXT,
        now: NOW,
        timezone: "America/Denver",
        customerPhone: PHONE
      },
      {
        findUpcomingBookings: findUpcomingMock as never,
        notifyTeam: async (businessId: string, reason: string) => {
          void businessId;
          alerts.push(reason);
        }
      }
    );
    return { result, alerts };
  }

  it("rewrites the AI reply to neutral wording with no booking, and alerts the team", async () => {
    const { result, alerts } = await guard(AI_REPLY, []);
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("no_upcoming_booking");
    expect(result.reply).toContain("Thanks, I've passed");
    expect(result.reply).toContain("Thursday, December 3 at 12:00 PM");
    expect(result.reply).not.toContain("I have you down for");
    expect(result.reply).not.toContain("booking page");
    expect(alerts).toContain("no_upcoming_booking");
  });

  it("rewrites the connector text the same way with no booking", async () => {
    const { result, alerts } = await guard(CONNECTOR_TEXT, []);
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("no_upcoming_booking");
    expect(result.reply).toContain("Thanks, I've passed");
    expect(result.reply).toContain("Thursday, December 3 at 12:00 PM");
    expect(result.reply).not.toContain("You're all set");
    expect(result.reply).not.toContain("Brett will call you");
    expect(alerts).toContain("no_upcoming_booking");
  });

  it("leaves both texts unchanged with a live booking for that time", async () => {
    const bookings = [
      {
        provider: "ledger",
        source: "platform",
        eventId: "evt-1",
        startIso: THURSDAY_NOON_MST,
        name: "Sabrina Wilhite Connect",
        rescheduled: false
      }
    ];
    for (const reply of [AI_REPLY, CONNECTOR_TEXT]) {
      const { result, alerts } = await guard(reply, bookings);
      expect(result.rewritten).toBe(false);
      expect(result.reply).toBe(reply);
      expect(result.reason).toBe("existing_booking");
      expect(alerts).toEqual([]);
    }
  });

  it("rewrites with no business timezone when the lookup finds none", async () => {
    findUpcomingMock.mockReset();
    findUpcomingMock.mockResolvedValue([]);
    vi.mocked(getBusinessTimezone).mockResolvedValue(null);
    const alerts: string[] = [];
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: AI_REPLY,
        customerText: CUSTOMER_TEXT,
        now: NOW,
        customerPhone: PHONE
      },
      {
        findUpcomingBookings: findUpcomingMock as never,
        notifyTeam: async (businessId: string, reason: string) => {
          void businessId;
          alerts.push(reason);
        }
      }
    );
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("no_upcoming_booking");
    expect(result.reply).toContain("Thanks, I've passed");
    expect(result.reply).not.toContain("I have you down for");
    expect(alerts).toContain("no_upcoming_booking");
  });
});
