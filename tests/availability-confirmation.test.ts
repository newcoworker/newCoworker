import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  applyAvailabilityEvidence,
  assertedBookingInstants,
  assertedBookingInstantsBySentence,
  availabilityCustomerText,
  AVAILABILITY_SUPPRESSED_CUE,
  confirmationViolates,
  currentCustomerTurn,
  customerTurnAlreadyHasLink,
  customerTurnClaimsExistingBooking,
  customerTurnRequestsCalendarEmail,
  customerTurnRequestsReschedule,
  customerTurnSoftBookingAck,
  neutralBookingHandoffReply,
  offerBody,
  ownerOfferedInstants,
  OWNER_TIME_HANDOFF_REPLY,
  parseCustomerTurn,
  parseRequestedInstants,
  recordVerifiedSlots,
  replyAssertsExistingBooking,
  replyMentionsBookingPage,
  replyNeedsAvailabilityCheck,
  UNVERIFIED_TIME_REPLY,
  zonedWallToUtc
} from "../supabase/functions/_shared/availability_confirmation";
import {
  customerContextFromMessages,
  mightConfirmTime,
  ownerTurnPastesSchedule,
  UNVERIFIED_TIME_REPLY as workerReply
} from "../vps/chat-worker/availability-guard.mjs";
import {
  customerTextWithHistory,
  guardOutgoingTimeConfirmation
} from "@/lib/calendar-tools/availability-guard";
import { systemInstructionForBusiness } from "../vps/voice-bridge/src/system-instruction";
import { runAvailabilityProviderMatrix } from "./availability-confirmation-scenarios";

const NOW = new Date("2026-10-26T15:29:00.000Z");
const FIVE_PM_PACIFIC = "2026-10-27T00:00:00.000Z";
const ASK = "Hi James! Do you have time this afternoon? Perhaps 5pm PST?";
const CONFIRM =
  "That time works for James. You can grab it right here: https://calendly.com/d/d2pq-qhf-6wf";

describe("availability confirmation guard", () => {
  it("runs the provider matrix", async () => {
    await runAvailabilityProviderMatrix();
  });

  it("keeps the voice-bridge copy identical aside from the timezone import", () => {
    const canonical = readFileSync("supabase/functions/_shared/availability_confirmation.ts", "utf8");
    const bridge = readFileSync("vps/voice-bridge/src/availability-confirmation.ts", "utf8");
    // Deno imports the .ts file. The bridge compiles with NodeNext, which
    // requires the .js specifier. Everything else stays the same text.
    expect(bridge.replace('from "./timezone.js"', 'from "./timezone.ts"')).toBe(canonical);
  });

  it("pins the box worker sentence and predicate to the canonical guard", () => {
    expect(workerReply).toBe(UNVERIFIED_TIME_REPLY);
    const corpus: Array<[string, string]> = [
      [CONFIRM, ASK],
      ["That time works, I'll send a Zoom link.", ASK],
      ["You're booked for 5pm PST.", "yes"],
      ["Try this direct link instead: https://www.newcoworker.com/s/x6eondnj", ASK], // pragma: allowlist secret
      // Follow-up link against an earlier requested time: the canonical
      // guard checks it, so the box predicate must route it there too
      // (lupe/correctness/worker-predicate-misses-follow-up).
      [
        "Try this direct link instead: https://www.newcoworker.com/s/x6eondnj", // pragma: allowlist secret
        "Perhaps 5pm PST?\nThat link will not book."
      ],
      ["What time works for you?", ASK],
      ["Hello, how can I help?", "Hi"]
    ];
    for (const [reply, customer] of corpus) {
      if (replyNeedsAvailabilityCheck(reply, customer)) {
        expect(mightConfirmTime(reply, customer), reply).toBe(true);
      }
    }
  });

  it("converts 5pm Pacific on Oct 26 2026 to 00:00Z the next day", () => {
    const parsed = parseRequestedInstants(ASK, "America/New_York", NOW);
    expect(parsed.ambiguous).toBe(false);
    expect(parsed.instants.map((ms) => new Date(ms).toISOString())).toEqual([FIVE_PM_PACIFIC]);
    expect(parsed.zone).toBe("America/Los_Angeles");
  });

  it("uses the business zone when the texter names no zone", () => {
    const parsed = parseRequestedInstants("Can you do 5pm?", "America/New_York", NOW);
    expect(parsed.ambiguous).toBe(false);
    expect(new Date(parsed.instants[0]).toISOString()).toBe("2026-10-26T21:00:00.000Z");
  });

  it("treats a missing zone, a bare hour, and a hedge as ambiguous", () => {
    expect(parseRequestedInstants("5pm?", null, NOW).ambiguous).toBe(true);
    expect(parseRequestedInstants("5:00 PST", "America/New_York", NOW).ambiguous).toBe(true);
    expect(parseRequestedInstants("around 5pm PST", "America/New_York", NOW).ambiguous).toBe(true);
    expect(parseRequestedInstants("at 5 PST", "UTC", NOW).ambiguous).toBe(true);
    expect(parseRequestedInstants("25:00 PST", "UTC", NOW).instants).toEqual([]);
    const far = `5pm PST${" ".repeat(60)}EST`;
    const zoned = parseRequestedInstants(far, null, NOW);
    expect(zoned.zone).toBe("America/Los_Angeles");
    expect(zoned.instants).toHaveLength(1);
    const both = parseRequestedInstants("5pm PST and 6pm EST", null, NOW);
    expect(both.instants).toHaveLength(2);
    expect(new Date(parseRequestedInstants("9:30am PST", "UTC", NOW).instants[0]).toISOString()).toBe(
      "2026-10-26T16:30:00.000Z"
    );
  });

  it("reads 24-hour times, noon, midnight, tomorrow, and a weekday", () => {
    expect(new Date(parseRequestedInstants("17:00 PST", "UTC", NOW).instants[0]).toISOString()).toBe(
      FIVE_PM_PACIFIC
    );
    expect(parseRequestedInstants("12pm PST", "UTC", NOW).instants).toHaveLength(1);
    expect(parseRequestedInstants("12am PST", "UTC", NOW).instants).toHaveLength(1);
    const tomorrow = parseRequestedInstants("tomorrow at 5pm PST", "UTC", NOW);
    expect(new Date(tomorrow.instants[0]).toISOString()).toBe("2026-10-28T00:00:00.000Z");
    const friday = parseRequestedInstants("Friday at 5pm PST", "UTC", NOW);
    expect(new Date(friday.instants[0]).toISOString()).toBe("2026-10-31T00:00:00.000Z");
  });

  it("rolls a past clock to the next day unless the texter said today", () => {
    const evening = new Date("2026-10-26T23:00:00.000Z");
    const rolled = parseRequestedInstants("3pm PST", "UTC", evening);
    expect(new Date(rolled.instants[0]).toISOString()).toBe("2026-10-27T22:00:00.000Z");
    const today = parseRequestedInstants("today at 3pm PST", "UTC", evening);
    expect(new Date(today.instants[0]).toISOString()).toBe("2026-10-26T22:00:00.000Z");
  });

  it("ignores an ISO timestamp fragment and a 13pm clock", () => {
    const parsed = parseRequestedInstants("see 2026-10-26T15:29:00Z and 13pm PST", "UTC", NOW);
    expect(parsed.instants).toEqual([]);
    expect(zonedWallToUtc(2026, 10, 26, 17, 0, "Nope/Zone")).toBeNull();
  });

  it("does not treat a question, a conditional, or a Zoom join link as confirmation", () => {
    expect(replyNeedsAvailabilityCheck("What time works for you?", ASK)).toBe(false);
    expect(replyNeedsAvailabilityCheck("Let me know if a specific day or time works.", ASK)).toBe(false);
    expect(replyNeedsAvailabilityCheck("Here's the Zoom link: https://zoom.us/j/123", ASK)).toBe(false);
    expect(replyNeedsAvailabilityCheck("I've let James know.", ASK)).toBe(false);
    expect(replyNeedsAvailabilityCheck("It's not bookable.", ASK)).toBe(false);
    expect(replyNeedsAvailabilityCheck("The appointment was booked.", "hello")).toBe(false);
    expect(replyNeedsAvailabilityCheck("You're all set.", "hello")).toBe(false);
    expect(replyNeedsAvailabilityCheck("See you then.", "hello")).toBe(false);
    expect(replyNeedsAvailabilityCheck("Locked in.", "hello")).toBe(false);
    expect(replyNeedsAvailabilityCheck("Monday works for James.", "hello")).toBe(false);
    expect(replyNeedsAvailabilityCheck("It is confirmed.", "hello")).toBe(false);
    expect(replyNeedsAvailabilityCheck("   ", ASK)).toBe(false);
  });

  it("recognizes the other ways a reply agrees to a time", () => {
    expect(replyNeedsAvailabilityCheck("That works.", ASK)).toBe(true);
    expect(replyNeedsAvailabilityCheck("5pm works for James.", "yes")).toBe(true);
    expect(replyNeedsAvailabilityCheck("The time works for James.", "hello")).toBe(true);
    expect(replyNeedsAvailabilityCheck("You're all set.", ASK)).toBe(true);
    expect(replyNeedsAvailabilityCheck("See you then.", ASK)).toBe(true);
    expect(replyNeedsAvailabilityCheck("Locked in.", ASK)).toBe(true);
    expect(replyNeedsAvailabilityCheck("Confirmed for the call.", ASK)).toBe(true);
    expect(replyNeedsAvailabilityCheck("That time is open.", "hello")).toBe(true);
    expect(replyNeedsAvailabilityCheck("5pm PST is available.", "yes")).toBe(true);
    expect(
      replyNeedsAvailabilityCheck("5pm PST works for James, and I'll confirm the address.", "yes")
    ).toBe(true);
  });

  it("recognizes a reply that asserts an existing booking time (Connor, KYP Ads Nov 26)", () => {
    // The AI told Connor "See you tomorrow at 11:30 AM Eastern" with no
    // booking behind it. "See you tomorrow at" is not an availability
    // affirmation, so the guard never ran. An asserted call or meeting
    // time must be checked against a live booking, not a free slot.
    expect(replyAssertsExistingBooking("See you tomorrow at 11:30 AM Eastern")).toBe(true);
    expect(replyAssertsExistingBooking("Your call is at 11:30 AM Eastern")).toBe(true);
    expect(replyAssertsExistingBooking("Talk to you at 11:30 AM Eastern")).toBe(true);
    expect(replyAssertsExistingBooking("See you at 11:30 AM")).toBe(true);
    expect(
      replyAssertsExistingBooking("Your appointment is scheduled for tomorrow at 11:30 AM")
    ).toBe(true);
    expect(replyAssertsExistingBooking("See you then.")).toBe(false);
    expect(replyAssertsExistingBooking("What time works for you?")).toBe(false);
    expect(replyAssertsExistingBooking("Your call is not at 11:30 AM")).toBe(false);
    expect(replyAssertsExistingBooking("Let's talk tomorrow at 11:30 AM")).toBe(false);
    expect(replyAssertsExistingBooking("Pick a time that works for you")).toBe(false);
  });

  it("does not let \"can't wait\" count as a denial of the asserted time (fix brief 2)", () => {
    // "I can't wait to see you tomorrow at 11:30 AM!" is excitement
    // about the booked time, not a denial of it: DENIAL_RE hits
    // "can't", so without the strip the asserted time skipped the
    // booking check entirely and an unbacked time passed.
    expect(replyAssertsExistingBooking("I can't wait to see you tomorrow at 11:30 AM!")).toBe(true);
    expect(replyAssertsExistingBooking("I cannot wait to see you tomorrow at 11:30 AM!")).toBe(
      true
    );
    expect(replyAssertsExistingBooking("I can’t wait to see you tomorrow at 11:30 AM!")).toBe(
      true
    );
    // A real denial still skips the check, even next to excitement.
    expect(replyAssertsExistingBooking("Your call is not at 11:30 AM")).toBe(false);
    expect(replyAssertsExistingBooking("I can't wait, your call is not at 11:30 AM")).toBe(false);
    expect(replyAssertsExistingBooking("Your call can't be at 11:30 AM")).toBe(false);
  });

  it("filters questions, denials, invitations, and hours clocks in a cross-sentence claim", () => {
    // The claim lives in "You're all set!" and the clock in the last
    // sentence, so the cross-sentence fallback walks every sentence in
    // between: a question, a denial, an invitation, and an hours clock
    // must each be skipped without dropping the real clock at the end.
    expect(
      replyAssertsExistingBooking(
        "You're all set! Are we still on? I can't come Friday. " +
          "Pick a time that works for you. We open at 9 AM. Thursday at 3 PM."
      )
    ).toBe(true);
  });

  it("drops incidental clocks in the asserted sentence when picking the clocks to check (fix brief 3)", () => {
    // A closing time, an open-until time, an arrive-by time, or an
    // around time in the asserted sentence is not the booking: it must
    // not be one of the clocks the guard checks, or it could satisfy
    // the any-match on its own.
    const closed = assertedBookingInstants(
      "See you tomorrow at 2 PM (we close at 5 PM).",
      "America/New_York",
      NOW
    );
    expect(closed.instants.map((ms) => new Date(ms).toISOString())).toEqual([
      "2026-10-27T18:00:00.000Z"
    ]);
    const openUntil = assertedBookingInstants(
      "See you tomorrow at 2 PM, we are open until 5 PM.",
      "America/New_York",
      NOW
    );
    expect(openUntil.instants.map((ms) => new Date(ms).toISOString())).toEqual([
      "2026-10-27T18:00:00.000Z"
    ]);
    const arriveBy = assertedBookingInstants(
      "See you tomorrow at 2 PM, please arrive by 1:45 PM.",
      "America/New_York",
      NOW
    );
    expect(arriveBy.instants.map((ms) => new Date(ms).toISOString())).toEqual([
      "2026-10-27T18:00:00.000Z"
    ]);
    const around = assertedBookingInstants(
      "See you tomorrow at 2 PM, around 1:50 PM.",
      "America/New_York",
      NOW
    );
    expect(around.instants.map((ms) => new Date(ms).toISOString())).toEqual([
      "2026-10-27T18:00:00.000Z"
    ]);
    // An open-hours range was none of the four phrases, so its clocks
    // stayed and the guard's any-match handled them instead. Fix brief
    // 4 drops range clocks too: the hours clock must not back the
    // asserted time on its own.
    const range = assertedBookingInstants(
      "We are open 9 AM to 5 PM, see you tomorrow at 2 PM.",
      "America/New_York",
      NOW
    );
    expect(range.instants.map((ms) => new Date(ms).toISOString())).toEqual([
      "2026-10-27T18:00:00.000Z"
    ]);
  });

  it("drops hours-phrase clocks before matching (fix brief 4)", () => {
    // "open at", "opens", and "closes" name business hours, not the
    // booking: their clocks must not be among the clocks the guard
    // checks, or an hours booking would back a wrong asserted time.
    const openAt = assertedBookingInstants(
      "We open at 9 AM, see you tomorrow at 2 PM.",
      "America/New_York",
      NOW
    );
    expect(openAt.instants.map((ms) => new Date(ms).toISOString())).toEqual([
      "2026-10-27T18:00:00.000Z"
    ]);
    const opens = assertedBookingInstants(
      "The office opens at 9 AM, see you tomorrow at 2 PM.",
      "America/New_York",
      NOW
    );
    expect(opens.instants.map((ms) => new Date(ms).toISOString())).toEqual([
      "2026-10-27T18:00:00.000Z"
    ]);
    const closes = assertedBookingInstants(
      "See you tomorrow at 2 PM, the office closes at 5 PM.",
      "America/New_York",
      NOW
    );
    expect(closes.instants.map((ms) => new Date(ms).toISOString())).toEqual([
      "2026-10-27T18:00:00.000Z"
    ]);
    // The "open from" range form drops both clocks too.
    const fromRange = assertedBookingInstants(
      "We are open from 9 AM to 5 PM, see you tomorrow at 2 PM.",
      "America/New_York",
      NOW
    );
    expect(fromRange.instants.map((ms) => new Date(ms).toISOString())).toEqual([
      "2026-10-27T18:00:00.000Z"
    ]);
  });

  it("drops compact hours-range clocks before matching (fix brief 5)", () => {
    // The linear-time rewrite of the range arm required a space before
    // the meridiem, so compact clocks ("9am to 5pm") were no longer
    // blanked and a 9 AM booking could back a wrong 2 PM again. Every
    // range form must leave only the asserted 2 PM clock.
    const variants = [
      "We're open 9am to 5pm, see you tomorrow at 2pm.",
      "We're open 9AM to 5PM, see you tomorrow at 2pm.",
      "We're open from 9am to 5pm, see you tomorrow at 2pm.",
      "We're open 9:00am to 5:00pm, see you tomorrow at 2pm.",
      "We're open 9 to 5, see you tomorrow at 2pm.",
      "We're open 9 AM to 5 PM, see you tomorrow at 2pm."
    ];
    for (const reply of variants) {
      const parsed = assertedBookingInstants(reply, "America/New_York", NOW);
      expect(parsed.instants.map((ms) => new Date(ms).toISOString())).toEqual([
        "2026-10-27T18:00:00.000Z"
      ]);
    }
  });

  it("drops hours-range clocks with at/from, weekday, and dash separators (fix brief 6)", () => {
    // The range arm only covered "open [from] <clock> to <clock>": an
    // "at" after open, a weekday or day range before the first clock,
    // or a hyphen/en dash/em dash between the clocks left the hours
    // clocks behind, so an unbacked asserted time could pass on the
    // closing clock. Every form below must leave only the asserted
    // 2 PM clock (2026-12-03T21:00Z, 2 PM Phoenix). The dash forms
    // use unicode escapes so the source carries no literal dash glyph.
    const now = new Date("2026-12-02T18:00:00.000Z");
    const expected = ["2026-12-03T21:00:00.000Z"];
    const variants = [
      "We open at 9 AM to 5 PM, see you tomorrow at 2 PM.",
      "See you tomorrow at 2 PM, we open 9am-5pm.",
      "See you tomorrow at 2 PM, we open 9 AM - 5 PM.",
      "See you tomorrow at 2 PM, we open 9 AM \u2013 5 PM.",
      "See you tomorrow at 2 PM, we open 9 AM \u2014 5 PM.",
      "See you tomorrow at 2 PM, we are open Mon 9am to 5pm.",
      "See you tomorrow at 2 PM, we are open Mon-Fri 9am to 5pm.",
      "We are open from 9 to 5, see you tomorrow at 2 PM.",
      "We are open 9-5, see you tomorrow at 2 PM.",
      "The office opens at 9am to 5pm, see you tomorrow at 2 PM."
    ];
    for (const reply of variants) {
      const parsed = assertedBookingInstantsBySentence(reply, "America/Phoenix", now);
      expect(parsed.groups.map((group) => group.map((ms) => new Date(ms).toISOString()))).toEqual([
        expected
      ]);
    }
    // An appointment range that is not part of an open phrase still
    // counts: "see you at 9 AM to 10 AM" is the booking, not hours.
    const appointment = assertedBookingInstantsBySentence(
      "See you tomorrow at 9 AM to 10 AM.",
      "America/Phoenix",
      now
    );
    expect(
      appointment.groups.map((group) => group.map((ms) => new Date(ms).toISOString()))
    ).toEqual([["2026-12-03T16:00:00.000Z", "2026-12-03T17:00:00.000Z"]]);
  });

  it("groups asserted instants by sentence (fix brief 4)", () => {
    // Each asserted sentence keeps its own clocks, so the guard can
    // require every sentence to pass instead of letting one matching
    // sentence carry an unbacked one.
    const grouped = assertedBookingInstantsBySentence(
      "See you tomorrow at 11:30 AM. See you Friday at 2 PM.",
      "America/New_York",
      NOW
    );
    expect(grouped.ambiguous).toBe(false);
    expect(grouped.groups.map((group) => group.map((ms) => new Date(ms).toISOString()))).toEqual([
      ["2026-10-27T15:30:00.000Z"],
      ["2026-10-30T18:00:00.000Z"]
    ]);
    expect(grouped.zone).toBe("America/New_York");
    // An hours clock in the same sentence does not join the group.
    const hoursGrouped = assertedBookingInstantsBySentence(
      "We open at 9 AM, see you tomorrow at 2 PM.",
      "America/New_York",
      NOW
    );
    expect(hoursGrouped.groups.map((group) => group.map((ms) => new Date(ms).toISOString()))).toEqual([
      ["2026-10-27T18:00:00.000Z"]
    ]);
    // No asserted sentence: no groups, not ambiguous.
    expect(
      assertedBookingInstantsBySentence("What time works for you?", "America/New_York", NOW)
    ).toEqual({ ambiguous: false, groups: [], zone: null });
  });

  it("parses the whole reply when the claim and the clock live in different sentences", () => {
    // Sabrina's connector text shape: the claim is "You're all set" and
    // the clock lives in its own sentence, so no single sentence asserts
    // a booking and the whole reply is parsed once. From NOW (Mon Oct 26)
    // Thursday resolves to Oct 29, noon Denver time.
    const grouped = assertedBookingInstantsBySentence(
      "You're all set, Sabrina! Thursday at 12:00 PM.",
      "America/Denver",
      NOW
    );
    expect(grouped.ambiguous).toBe(false);
    expect(grouped.groups.map((group) => group.map((ms) => new Date(ms).toISOString()))).toEqual([
      ["2026-10-29T18:00:00.000Z"]
    ]);
  });

  it("blanks hours clocks when parsing a cross-sentence claim", () => {
    // The claim is "You're all set!", the hours clock is "We open at
    // 9 AM", and the real clock is "Thursday at 3 PM": the cross-sentence
    // parse blanks the hours phrase before parsing, so only the real
    // clock names an instant.
    const grouped = assertedBookingInstantsBySentence(
      "You're all set! We open at 9 AM. Thursday at 3 PM.",
      "America/Denver",
      NOW
    );
    expect(grouped.ambiguous).toBe(false);
    expect(grouped.groups.map((group) => group.map((ms) => new Date(ms).toISOString()))).toEqual([
      ["2026-10-29T21:00:00.000Z"]
    ]);
    expect(grouped.zone).toBe("America/Denver");
  });

  it("falls back to the time-less handoff with no zone known", () => {
    // No business zone and no zone named in the reply: the parser cannot
    // resolve any clock without a zone, so no instant is asserted and
    // the handoff carries no time.
    const reply = neutralBookingHandoffReply({
      reply: "You're all set! Thursday at 3 PM.",
      businessTimezone: null,
      now: NOW
    });
    expect(reply).toBe(
      "Thanks, I've passed that time to the team and they'll confirm shortly."
    );
  });

  it("returns no groups when a cross-sentence claim names no parseable clock", () => {
    // "13pm" reads as a clock to the predicate but the parser ignores it,
    // so the cross-sentence branch runs and finds no instants. The zone
    // still comes back as the business zone.
    expect(
      assertedBookingInstantsBySentence(
        "You're all set! Thursday at 13pm.",
        "America/Denver",
        NOW
      )
    ).toEqual({ ambiguous: false, groups: [], zone: "America/Denver" });
  });

  it("takes the asserted clock only, not every clock in the reply (fix brief 2)", () => {
    // "We close at 5 PM." is a second clock in another sentence: it
    // must not block a real 11:30 AM booking.
    const parsed = assertedBookingInstants(
      "See you tomorrow at 11:30 AM. We close at 5 PM.",
      "America/New_York",
      NOW
    );
    expect(parsed.ambiguous).toBe(false);
    expect(parsed.instants.map((ms) => new Date(ms).toISOString())).toEqual([
      "2026-10-27T15:30:00.000Z"
    ]);
    expect(parsed.zone).toBe("America/New_York");
    // Two asserted sentences both count: both clocks must match a booking.
    const both = assertedBookingInstants(
      "See you tomorrow at 11:30 AM. Your call is at 2 PM tomorrow.",
      "America/New_York",
      NOW
    );
    expect(both.instants.map((ms) => new Date(ms).toISOString())).toEqual([
      "2026-10-27T15:30:00.000Z",
      "2026-10-27T18:00:00.000Z"
    ]);
    // A day cue from another sentence still resolves the asserted clock.
    const cued = assertedBookingInstants(
      "Tomorrow is the day. See you at 11:30 AM.",
      "America/New_York",
      NOW
    );
    expect(cued.instants.map((ms) => new Date(ms).toISOString())).toEqual([
      "2026-10-27T15:30:00.000Z"
    ]);
    // No asserted sentence: no instants, not ambiguous.
    expect(assertedBookingInstants("What time works for you?", "America/New_York", NOW)).toEqual({
      ambiguous: false,
      instants: [],
      zone: null
    });
    // A bare clock in the asserted sentence is ambiguous, as before.
    const bare = assertedBookingInstants("See you at 11", "America/New_York", NOW);
    expect(bare.ambiguous).toBe(true);
    expect(bare.instants).toEqual([]);
    // No zone anywhere and no business zone: the clock cannot resolve,
    // so the asserted time is ambiguous, exactly as the whole-reply
    // parse reports it, and the zone stays null.
    const noZone = assertedBookingInstants("See you tomorrow at 11:30 AM", null, NOW);
    expect(noZone.ambiguous).toBe(true);
    expect(noZone.instants).toEqual([]);
    expect(noZone.zone).toBe(null);
  });

  it("keeps the availability check off an asserted booking time; the SMS path triggers on it separately", () => {
    // Fix brief 1: replyNeedsAvailabilityCheck stays as on main, so the
    // voice path (confirmationViolates) never treats a spoken asserted
    // time as unverified. The asserted-booking trigger lives only in
    // the SMS path (sms-inbound-worker routing and the availability
    // guard), through the separate replyAssertsExistingBooking
    // predicate. The Connor bug was a text; voice behavior must not
    // change.
    for (const reply of [
      "See you tomorrow at 11:30 AM Eastern",
      "Your call is at 11:30 AM Eastern",
      "Talk to you at 11:30 AM Eastern",
      // "Can't wait" is excitement, not a denial: the asserted predicate
      // catches it (fix brief 2) while the voice check stays silent.
      "I can't wait to see you tomorrow at 11:30 AM!"
    ]) {
      expect(replyNeedsAvailabilityCheck(reply, "What are your fees?")).toBe(false);
      expect(replyAssertsExistingBooking(reply)).toBe(true);
    }
  });

  it("still rewrites an asserted booking time when the evidence is unverified (SMS fail-closed fallback)", () => {
    // Fix brief 1: the sms-inbound-worker falls back to
    // applyAvailabilityEvidence with unverified evidence when the
    // platform route is unreachable. An asserted time must still
    // rewrite there, even though replyNeedsAvailabilityCheck no longer
    // fires on it: the asserted trigger is a separate SMS-only
    // predicate, and this function is the SMS path's fallback.
    const rewritten = applyAvailabilityEvidence({
      reply: "See you tomorrow at 11:30 AM Eastern",
      customerText: "What are your fees?",
      evidence: { status: "unverified", detail: "guard_unreachable" },
      businessTimezone: "America/New_York",
      now: NOW
    });
    expect(rewritten.rewritten).toBe(true);
    expect(rewritten.reply).toBe(UNVERIFIED_TIME_REPLY);
  });

  it("treats a booking page as a mention even when the sentence is not a confirmation", () => {
    expect(replyMentionsBookingPage("Grab https://calendly.com/james/my-free-scale-plan")).toBe(true);
    expect(replyMentionsBookingPage("Try https://newcoworker.com/s/x6eondnj")).toBe(true); // pragma: allowlist secret
    expect(replyMentionsBookingPage("Here's the Zoom link: https://zoom.us/j/123")).toBe(false);
    expect(replyMentionsBookingPage("I'll have someone check.")).toBe(false);
  });

  it("keeps the earlier clock when a follow-up drops it", () => {
    expect(
      customerTextWithHistory({
        current: "That link will not book.",
        historyText:
          "Recent conversation:\n\n[Visitor]: Perhaps 5pm PST?\n\n[Assistant]: checking\n[Owner]: \nnot a speaker"
      })
    ).toBe("Perhaps 5pm PST?\nThat link will not book.");
    expect(
      customerTextWithHistory({
        current: "  ",
        historyText: "Texter: Can you do 5pm EST?"
      })
    ).toBe("Can you do 5pm EST?");
    expect(customerTextWithHistory({ current: "hello" })).toBe("hello");
    expect(
      customerTextWithHistory({
        current: "9 ok",
        historyText: "[Owner]: How about 9:00 AM PT?\nTexter: earlier"
      })
    ).toBe("Owner: How about 9:00 AM PT?\nearlier\n9 ok");
  });

  it("does not let the box predicate rewrite a question", () => {
    expect(mightConfirmTime("What time works for you?", ASK)).toBe(false);
    expect(mightConfirmTime("Can you use https://calendly.com/james/x?", ASK)).toBe(false);
    expect(mightConfirmTime("What time works for you? 5pm PST works for James.", ASK)).toBe(true);
    expect(mightConfirmTime("5pm PST works for James, and I'll confirm the address.", "yes")).toBe(true);
    expect(mightConfirmTime("", ASK)).toBe(false);
  });

  it("reads visitor and owner lines out of the chat-worker message list", () => {
    expect(customerContextFromMessages(null)).toBe("");
    expect(customerContextFromMessages(undefined)).toBe("");
    expect(customerContextFromMessages({} as never)).toBe("");
    expect(
      customerContextFromMessages([
        null,
        { role: "system", content: 12 },
        { role: "assistant", content: "[Assistant]: 5pm PST works" },
        { role: "system", content: "notes\n[Visitor]: Perhaps 5pm PST?\n[Owner]: \n[Coworker]: ok" },
        { role: "user", content: "[Webchat] That link will not book." },
        { role: "user", content: "[Dashboard]   " },
        { role: "user", content: "" }
      ] as never)
    ).toBe("Perhaps 5pm PST?\nThat link will not book.");
    expect(
      customerContextFromMessages([
        { role: "system", content: "[Owner]: Can you do 9:00 AM PT?\n[Visitor]: 9:00 AM PT works" }
      ] as never)
    ).toBe("Owner: Can you do 9:00 AM PT?\n9:00 AM PT works");
  });

  it("rewrites the KYP replies when 5pm Pacific is not an open slot", () => {
    const closed = applyAvailabilityEvidence({
      reply: CONFIRM,
      customerText: ASK,
      evidence: {
        status: "closed",
        provider: "calendly",
        timezone: "America/Los_Angeles",
        slots: [{ startIso: "2026-10-27T13:00:00.000Z" }],
        pageUrl: "https://calendly.com/james-kyp-ads/my-free-scale-plan"
      },
      businessTimezone: "Asia/Hong_Kong",
      now: NOW
    });
    expect(closed.rewritten).toBe(true);
    expect(closed.reply.toLowerCase()).not.toContain("that time works");
    expect(closed.reply).toContain("6:00 AM");
    expect(closed.reply).toContain("https://calendly.com/james-kyp-ads/my-free-scale-plan");

    const second = applyAvailabilityEvidence({
      reply: "Sorry about that, Tiffany. Try this direct link instead: https://www.newcoworker.com/s/x6eondnj", // pragma: allowlist secret
      customerText: ASK,
      evidence: { status: "closed", provider: "calendly", timezone: "America/Los_Angeles", slots: [] },
      businessTimezone: "Asia/Hong_Kong",
      now: NOW
    });
    expect(second.rewritten).toBe(true);
    expect(second.reply).toContain("Nothing open showed up");
    expect(second.reply).not.toContain("x6eondnj");
  });

  it("allows a confirmation only when the requested instant is open", () => {
    const allowed = applyAvailabilityEvidence({
      reply: CONFIRM,
      customerText: ASK,
      evidence: {
        status: "open",
        provider: "calendly",
        timezone: "America/Los_Angeles",
        slots: [{ startIso: "2026-10-27T00:01:00.000Z" }]
      },
      businessTimezone: "America/New_York",
      now: NOW
    });
    expect(allowed).toEqual({ reply: CONFIRM, rewritten: false, reason: "verified_open" });
  });

  it("does not treat a 5pm Eastern slot as 5pm Pacific", () => {
    const result = applyAvailabilityEvidence({
      reply: CONFIRM,
      customerText: ASK,
      evidence: {
        status: "open",
        provider: "google",
        timezone: "America/New_York",
        slots: [{ startIso: "2026-10-26T21:00:00.000Z" }]
      },
      businessTimezone: "America/New_York",
      now: NOW
    });
    expect(result.rewritten).toBe(true);
    expect(result.reason).toBe("slot_closed");
  });

  it("fails closed when the time or the lookup cannot be checked", () => {
    const ambiguous = applyAvailabilityEvidence({
      reply: CONFIRM,
      customerText: "around 5pm PST",
      evidence: { status: "open", provider: "google", timezone: "UTC", slots: [{ startIso: FIVE_PM_PACIFIC }] },
      businessTimezone: "America/New_York",
      now: NOW
    });
    expect(ambiguous.reply).toBe(UNVERIFIED_TIME_REPLY);

    const setmore = applyAvailabilityEvidence({
      reply: CONFIRM,
      customerText: ASK,
      evidence: {
        status: "unverified",
        detail: "setmore_link_only",
        pageUrl: "https://setmore.com/book/acme"
      },
      businessTimezone: "America/New_York",
      now: NOW
    });
    expect(setmore.reply).toContain("https://setmore.com/book/acme");
    expect(setmore.reply.toLowerCase()).not.toContain("that time works");

    const badZone = applyAvailabilityEvidence({
      reply: CONFIRM,
      customerText: ASK,
      evidence: {
        status: "closed",
        provider: "calendar",
        timezone: "Not/AZone",
        slots: [{ startIso: "nope" }, { startIso: FIVE_PM_PACIFIC }, { startIso: "2026-10-27T13:00:00.000Z" }, { startIso: "2026-10-27T14:00:00.000Z" }],
        pageUrl: "http://insecure.example/book"
      },
      businessTimezone: null,
      now: NOW
    });
    expect(badZone.rewritten).toBe(true);
    expect(badZone.reply).not.toContain("http://insecure.example");

    const two = applyAvailabilityEvidence({
      reply: CONFIRM,
      customerText: ASK,
      evidence: {
        status: "closed",
        provider: "google",
        timezone: "America/Los_Angeles",
        slots: [{ startIso: "" }, { startIso: FIVE_PM_PACIFIC }, { startIso: "2026-10-27T13:00:00.000Z" }]
      },
      businessTimezone: "America/Los_Angeles",
      now: NOW
    });
    expect(two.reply).toContain(" and ");
    expect(two.reply).not.toContain(", and ");

    const ignored = applyAvailabilityEvidence({
      reply: "What time works for you?",
      customerText: ASK,
      evidence: { status: "open", provider: "google", timezone: "UTC", slots: [] },
      businessTimezone: "America/New_York",
      now: NOW
    });
    expect(ignored).toEqual({
      reply: "What time works for you?",
      rewritten: false,
      reason: "not_a_confirmation"
    });
  });

  it("points an unverified time at the booking page when a page URL is known", () => {
    const withPage = applyAvailabilityEvidence({
      reply: CONFIRM,
      customerText: ASK,
      evidence: {
        status: "unverified",
        detail: "ambiguous_time",
        pageUrl: "https://calendly.com/kyp-ads/intro-call"
      },
      businessTimezone: "America/New_York",
      now: NOW
    });
    expect(withPage.rewritten).toBe(true);
    expect(withPage.reason).toBe("ambiguous_time");
    expect(withPage.reply).toBe(
      "I can't confirm that time from the calendar right now. The booking page only shows times that are actually open: https://calendly.com/kyp-ads/intro-call"
    );
  });

  it("links the booking page from a closed reply when open times exist", () => {
    const closed = applyAvailabilityEvidence({
      reply: CONFIRM,
      customerText: ASK,
      evidence: {
        status: "closed",
        provider: "google",
        timezone: "America/Los_Angeles",
        slots: [{ startIso: "2026-10-27T13:00:00.000Z" }, { startIso: "2026-10-27T14:00:00.000Z" }],
        pageUrl: "https://calendly.com/kyp-ads/intro-call"
      },
      businessTimezone: "America/Los_Angeles",
      now: NOW
    });
    expect(closed.rewritten).toBe(true);
    expect(closed.reason).toBe("slot_closed");
    expect(closed.reply).toContain(
      "You can book one of those here: https://calendly.com/kyp-ads/intro-call"
    );
  });

  it("links the booking page from a closed reply when no open times exist", () => {
    const closed = applyAvailabilityEvidence({
      reply: CONFIRM,
      customerText: ASK,
      evidence: {
        status: "closed",
        provider: "google",
        timezone: "America/Los_Angeles",
        slots: [],
        pageUrl: "https://calendly.com/kyp-ads/intro-call"
      },
      businessTimezone: "America/Los_Angeles",
      now: NOW
    });
    expect(closed.rewritten).toBe(true);
    expect(closed.reason).toBe("slot_closed");
    expect(closed.reply).toContain(
      "You can see them here: https://calendly.com/kyp-ads/intro-call"
    );
  });

  it("rewrites when closed evidence happens to list the instant", () => {
    const result = applyAvailabilityEvidence({
      reply: "You're booked for 5pm PST.",
      customerText: "yes",
      evidence: {
        status: "closed",
        provider: "google",
        timezone: "America/Los_Angeles",
        slots: [{ startIso: FIVE_PM_PACIFIC }]
      },
      businessTimezone: "America/Los_Angeles",
      now: NOW
    });
    expect(result.reason).toBe("not_verified_open");
  });

  it("records only starts a voice tool actually verified", () => {
    const slots: string[] = [];
    recordVerifiedSlots("calendar_find_slots", {}, null, slots);
    recordVerifiedSlots("calendar_find_slots", {}, { ok: true, data: null }, slots);
    recordVerifiedSlots("calendar_find_slots", {}, { ok: true, data: { slots: "nope" } }, slots);
    recordVerifiedSlots("calendar_find_slots", {}, { ok: false, detail: "calendar_lookup_failed" }, slots);
    recordVerifiedSlots(
      "calendar_find_slots",
      {},
      { ok: false, detail: "slot_unavailable", data: { slots: [{ startIso: ALT_ISO() }, "nope", { start: 1 }] } },
      slots
    );
    recordVerifiedSlots("calendar_find_slots", {}, { ok: true, detail: "setmore_link_only", data: { slots: [{ startIso: FIVE_PM_PACIFIC }] } }, slots);
    recordVerifiedSlots("calendar_find_slots", {}, { ok: true, data: { slots: [{ startIso: FIVE_PM_PACIFIC }, { startIso: FIVE_PM_PACIFIC }] } }, slots);
    recordVerifiedSlots(
      "calendar_book_appointment",
      { startIso: "2026-10-27T13:00:00.000Z" },
      { ok: true, detail: "booking_link_created", data: { provider: "setmore", eventId: null } },
      slots
    );
    recordVerifiedSlots(
      "calendar_book_appointment",
      { startIso: "2026-10-27T18:00:00.000Z" },
      { ok: true, data: { provider: "setmore", eventId: "" } },
      slots
    );
    recordVerifiedSlots(
      "calendar_book_appointment",
      { startIso: "2026-10-27T19:00:00.000Z" },
      { ok: true, detail: "booking_link_created", data: "link-only" },
      slots
    );
    recordVerifiedSlots(
      "calendar_book_appointment",
      { startIso: "2026-10-27T20:00:00.000Z" },
      { ok: true, data: { provider: "setmore", eventId: "evt-s" } },
      slots
    );
    recordVerifiedSlots(
      "calendar_book_appointment",
      { startIso: FIVE_PM_PACIFIC },
      { ok: true, detail: "booking_link_created", data: { provider: "calendly", eventId: null } },
      slots
    );
    recordVerifiedSlots(
      "calendar_book_appointment",
      { startIso: "2026-10-27T15:00:00.000Z" },
      { ok: true, data: { eventId: "evt-1", provider: "google" } },
      slots
    );
    recordVerifiedSlots(
      "calendar_book_appointment",
      { startIso: "2026-10-27T16:00:00.000Z" },
      { ok: true, detail: "already_booked", data: { eventId: "evt-2" } },
      slots
    );
    recordVerifiedSlots("calendar_book_appointment", {}, { ok: true, data: {} }, slots);
    recordVerifiedSlots("send_follow_up_sms", {}, { ok: true }, slots);
    expect(slots).toEqual([
      "2026-10-27T13:00:00.000Z",
      FIVE_PM_PACIFIC,
      "2026-10-27T19:00:00.000Z",
      "2026-10-27T20:00:00.000Z",
      "2026-10-27T15:00:00.000Z",
      "2026-10-27T16:00:00.000Z"
    ]);
  });

  it("suppresses a spoken confirmation that this call has not verified", () => {
    expect(confirmationViolates("What time works for you?", ASK, [], "America/New_York", NOW)).toBe(false);
    expect(confirmationViolates(CONFIRM, "around 5pm PST", [], "America/New_York", NOW)).toBe(true);
    expect(confirmationViolates(CONFIRM, "hello", [], "America/New_York", NOW)).toBe(true);
    expect(confirmationViolates(CONFIRM, ASK, [FIVE_PM_PACIFIC], "America/New_York", NOW)).toBe(false);
    expect(confirmationViolates(CONFIRM, ASK, ["2026-10-26T21:00:00.000Z"], "America/New_York", NOW)).toBe(true);
    const offered = "Owner: How about 9:00 AM PT?\n9:00 AM PT works";
    expect(
      confirmationViolates("9:00 AM PT isn't open.", offered, [], "America/New_York", NOW)
    ).toBe(true);
    expect(
      confirmationViolates("That time isn't open.", offered, [], "America/New_York", NOW)
    ).toBe(true);
    expect(
      confirmationViolates(
        "I can't confirm that time until I can see an open slot.",
        offered,
        [],
        "America/New_York",
        NOW
      )
    ).toBe(false);
    // Fix brief 1: a spoken reminder or confirmation that states a
    // booked time is not a violation, exactly as on main. The voice
    // path has no live booking lookup to pass it, and the Connor bug
    // was a text, so voice behavior must not change.
    expect(
      confirmationViolates(
        "Hi, this is a reminder that your appointment is at 2 PM tomorrow.",
        "Hello?",
        [],
        "America/New_York",
        NOW
      )
    ).toBe(false);
    expect(
      confirmationViolates(
        "See you tomorrow at 11:30 AM Eastern",
        "What are your fees?",
        [],
        "America/New_York",
        NOW
      )
    ).toBe(false);
  });

  it("teaches the voice persona the same availability rule", () => {
    const instruction = systemInstructionForBusiness("Harbor", false, true);
    expect(instruction).toContain("Business hours are not enough");
  });
});

function ALT_ISO(): string {
  return "2026-10-27T13:00:00.000Z";
}

describe("guardOutgoingTimeConfirmation", () => {
  const biz = "11111111-1111-4111-8111-111111111111";

  it("does no calendar IO when the reply is not a confirmation", async () => {
    const findSlots = vi.fn();
    const result = await guardOutgoingTimeConfirmation(
      { businessId: biz, reply: "What time works for you?", customerText: ASK, now: NOW, timezone: "UTC" },
      { findSlots }
    );
    expect(result.rewritten).toBe(false);
    expect(findSlots).not.toHaveBeenCalled();
  });

  it("checks a follow-up booking link against the earlier requested time", async () => {
    const findSlots = vi.fn(async (_businessId: string, args: { timezone?: string }) => ({
      ok: false,
      detail: "lookup_failed",
      timezone: args.timezone
    }));
    const linked = "Try this direct link instead: https://calendly.com/james/my-free-scale-plan";
    const checked = await guardOutgoingTimeConfirmation(
      {
        businessId: biz,
        reply: linked,
        customerText: customerTextWithHistory({
          current: "That link will not book.",
          historyText: "[Visitor]: Perhaps 5pm PST?"
        }),
        now: NOW,
        timezone: "America/New_York"
      },
      { findSlots }
    );
    expect(findSlots).toHaveBeenCalledTimes(1);
    expect(findSlots.mock.calls[0]?.[1]).toMatchObject({ timezone: "America/Los_Angeles" });
    expect(checked.rewritten).toBe(true);
    expect(checked.reply).toContain("can't confirm that time");

    const bare = await guardOutgoingTimeConfirmation(
      {
        businessId: biz,
        reply: linked,
        customerText: "That link will not book.",
        now: NOW,
        timezone: "America/New_York"
      },
      { findSlots }
    );
    expect(findSlots).toHaveBeenCalledTimes(1);
    expect(bare.rewritten).toBe(false);
    expect(bare.reply).toBe(linked);
  });

  it("checks the latest clock and ignores an earlier different ask", async () => {
    const fourPm = "2026-10-26T23:00:00.000Z";
    const findSlots = vi.fn(async (_businessId: string, args: { earliest?: string }) => ({
      ok: true,
      data: { provider: "google", slots: [{ startIso: args.earliest ?? "" }] }
    }));
    const confirmed = await guardOutgoingTimeConfirmation(
      {
        businessId: biz,
        reply: "That time works.",
        customerText: "Perhaps 2pm PST?\n\n4pm PST works",
        now: NOW,
        timezone: "America/New_York"
      },
      { findSlots }
    );
    expect(confirmed.rewritten).toBe(false);
    expect(findSlots.mock.calls[0]?.[1]).toMatchObject({ earliest: fourPm });

    const hedged = await guardOutgoingTimeConfirmation(
      {
        businessId: biz,
        reply: "That time works.",
        customerText: "5pm PST?\naround 6pm PST",
        now: NOW,
        timezone: "America/New_York"
      },
      { findSlots }
    );
    expect(findSlots).toHaveBeenCalledTimes(1);
    expect(hedged.reply).toBe(UNVERIFIED_TIME_REPLY);

    const specificAfterHedge = await guardOutgoingTimeConfirmation(
      {
        businessId: biz,
        reply: "That time works.",
        customerText: "around 3pm PST\n5pm PST?",
        now: NOW,
        timezone: "America/New_York"
      },
      { findSlots }
    );
    expect(findSlots).toHaveBeenCalledTimes(2);
    expect(findSlots.mock.calls[1]?.[1]).toMatchObject({ earliest: FIVE_PM_PACIFIC });
    expect(specificAfterHedge.rewritten).toBe(false);

    const noClock = await guardOutgoingTimeConfirmation(
      {
        businessId: biz,
        reply: "That time works.",
        customerText: "hello\nhi",
        now: NOW,
        timezone: "UTC"
      },
      { findSlots }
    );
    expect(findSlots).toHaveBeenCalledTimes(2);
    expect(noClock.reply).toBe(UNVERIFIED_TIME_REPLY);
    expect(confirmationViolates("That time works.", "Perhaps 2pm PST?\n4pm PST works", [fourPm], "America/New_York", NOW)).toBe(false);
    expect(confirmationViolates("That time works.", "Perhaps 2pm PST?\n4pm PST works", ["2026-10-26T21:00:00.000Z"], "America/New_York", NOW)).toBe(true);
  });

  it("keeps an earlier weekday or zone when the latest line only restates the clock", async () => {
    const fridayFive = "2026-10-31T00:00:00.000Z";
    const tomorrowFive = "2026-10-28T00:00:00.000Z";
    const wednesdayFive = "2026-10-29T00:00:00.000Z";
    const openAt = vi.fn(async (_businessId: string, args: { earliest?: string }) => ({
      ok: true,
      data: { provider: "google", slots: [{ startIso: args.earliest ?? "" }] }
    }));
    const check = async (customerText: string) => {
      openAt.mockClear();
      return guardOutgoingTimeConfirmation(
        {
          businessId: biz,
          reply: "That time works.",
          customerText,
          now: NOW,
          timezone: "America/New_York"
        },
        { findSlots: openAt }
      );
    };

    const friday = await check("Can we do Friday?\n5pm PST works");
    expect(friday.rewritten).toBe(false);
    expect(openAt.mock.calls[0]?.[1]).toMatchObject({ earliest: fridayFive });

    const tomorrow = await check("How about tomorrow?\n5pm PST works");
    expect(tomorrow.rewritten).toBe(false);
    expect(openAt.mock.calls[0]?.[1]).toMatchObject({ earliest: tomorrowFive });

    const today = await check("Can you do today?\n5pm PST works");
    expect(today.rewritten).toBe(false);
    expect(openAt.mock.calls[0]?.[1]).toMatchObject({ earliest: FIVE_PM_PACIFIC });

    const zoneOnly = await check("Is 4pm PST possible?\n4pm works");
    expect(zoneOnly.rewritten).toBe(false);
    expect(openAt.mock.calls[0]?.[1]).toMatchObject({ earliest: "2026-10-26T23:00:00.000Z" });

    const splitCues = await check("Can we do Friday?\nPacific time.\n5pm works");
    expect(splitCues.rewritten).toBe(false);
    expect(openAt.mock.calls[0]?.[1]).toMatchObject({ earliest: fridayFive });

    const laterClock = await check("Wednesday at 2pm PST?\n5pm PST works");
    expect(laterClock.rewritten).toBe(false);
    expect(openAt).toHaveBeenCalledTimes(1);
    expect(openAt.mock.calls[0]?.[1]).toMatchObject({ earliest: wednesdayFive });

    const ownDay = await check("Friday at 2pm PST?\nTuesday at 5pm PST works");
    expect(ownDay.rewritten).toBe(false);
    expect(openAt.mock.calls[0]?.[1]).toMatchObject({ earliest: tomorrowFive });

    const dayOnLatest = await check("Please use PST.\nFriday at 5pm works");
    expect(dayOnLatest.rewritten).toBe(false);
    expect(openAt.mock.calls[0]?.[1]).toMatchObject({ earliest: fridayFive });

    const dayThenZone = await check("Please use PST.\njust checking\nFriday\n5pm works");
    expect(dayThenZone.rewritten).toBe(false);
    expect(openAt.mock.calls[0]?.[1]).toMatchObject({ earliest: fridayFive });

    const hedgeStaysBehind = await check("around 2pm PST on Friday\n5pm works");
    expect(hedgeStaysBehind.rewritten).toBe(false);
    expect(openAt.mock.calls[0]?.[1]).toMatchObject({ earliest: fridayFive });
  });

  it("keeps a lead's zone on a long follow-up and uses the later day word", async () => {
    const fridayFiveEastern = "2026-10-31T21:00:00.000Z";
    const fiveEastern = "2026-10-26T21:00:00.000Z";
    const openAt = vi.fn(async (_businessId: string, args: { earliest?: string }) => ({
      ok: true,
      data: { provider: "google", slots: [{ startIso: args.earliest ?? "" }] }
    }));
    const check = async (customerText: string) => {
      openAt.mockClear();
      return guardOutgoingTimeConfirmation(
        {
          businessId: biz,
          reply: "That time works.",
          customerText,
          now: NOW,
          timezone: "America/New_York"
        },
        { findSlots: openAt }
      );
    };

    const longZone = await check("Please use PST.\nSounds good, let's do this at 5pm");
    expect(longZone.rewritten).toBe(false);
    expect(openAt.mock.calls[0]?.[1]).toMatchObject({ earliest: FIVE_PM_PACIFIC });
    expect(openAt.mock.calls[0]?.[1]).not.toMatchObject({ earliest: fiveEastern });

    const longDayAndZone = await check(
      "Can we do Friday?\nPlease use PST.\nSounds good, let's do this at 5pm"
    );
    expect(longDayAndZone.rewritten).toBe(false);
    expect(openAt.mock.calls[0]?.[1]).toMatchObject({ earliest: "2026-10-31T00:00:00.000Z" });
    expect(openAt.mock.calls[0]?.[1]).not.toMatchObject({ earliest: fridayFiveEastern });

    const notFriday = await check("Not Friday, how about today?\n5pm PST works");
    expect(notFriday.rewritten).toBe(false);
    expect(openAt.mock.calls[0]?.[1]).toMatchObject({ earliest: FIVE_PM_PACIFIC });

    const notWednesday = await check("Not Wednesday, how about Friday?\n5pm PST works");
    expect(notWednesday.rewritten).toBe(false);
    expect(openAt.mock.calls[0]?.[1]).toMatchObject({ earliest: "2026-10-31T00:00:00.000Z" });

    const sameLine = parseRequestedInstants(
      "Not Friday, how about today at 5pm PST",
      "America/New_York",
      NOW
    );
    expect(sameLine.ambiguous).toBe(false);
    expect(new Date(sameLine.instants[0]).toISOString()).toBe(FIVE_PM_PACIFIC);
    expect(sameLine.zone).toBe("America/Los_Angeles");

    const bogusZone = parseRequestedInstants("5pm", "America/New_York", NOW, { zone: "Not/AZone" });
    expect(new Date(bogusZone.instants[0]).toISOString()).toBe(fiveEastern);
    expect(parseRequestedInstants("5pm", null, NOW, { zone: "Not/AZone" }).ambiguous).toBe(true);

    const ownDayWins = parseRequestedInstants("Friday at 5pm PST", "America/New_York", NOW, {
      day: { kind: "today" },
      zone: "America/New_York"
    });
    expect(new Date(ownDayWins.instants[0]).toISOString()).toBe("2026-10-31T00:00:00.000Z");
    expect(ownDayWins.zone).toBe("America/Los_Angeles");
  });

  it("does not look up an ambiguous time", async () => {
    const findSlots = vi.fn();
    const result = await guardOutgoingTimeConfirmation(
      { businessId: biz, reply: CONFIRM, customerText: "around 5pm PST", now: NOW, timezone: "America/New_York" },
      { findSlots }
    );
    expect(findSlots).not.toHaveBeenCalled();
    expect(result.reply).toBe(UNVERIFIED_TIME_REPLY);
  });

  it("treats business hours, a thrown lookup, and a link-only page as unverified", async () => {
    const hours = await guardOutgoingTimeConfirmation(
      { businessId: biz, reply: CONFIRM, customerText: ASK, now: NOW, timezone: "America/New_York" },
      {
        findSlots: async () => ({
          ok: true,
          detail: "business_hours_only",
          data: { slots: [{ startIso: FIVE_PM_PACIFIC }] }
        })
      }
    );
    expect(hours.reply).toBe(UNVERIFIED_TIME_REPLY);

    const thrown = await guardOutgoingTimeConfirmation(
      { businessId: biz, reply: CONFIRM, customerText: ASK, now: NOW, timezone: "America/New_York" },
      { findSlots: async () => { throw new Error("down"); } }
    );
    expect(thrown.reply).toBe(UNVERIFIED_TIME_REPLY);

    const link = await guardOutgoingTimeConfirmation(
      { businessId: biz, reply: CONFIRM, customerText: ASK, now: NOW, timezone: "America/New_York" },
      {
        findSlots: async () => ({
          ok: true,
          detail: "setmore_link_only",
          data: { bookingLink: "https://setmore.com/book/acme", slots: [] }
        })
      }
    );
    expect(link.reply).toContain("https://setmore.com/book/acme");
  });

  it("falls back to the native booking page only when no external calendar is connected", async () => {
    const open = await guardOutgoingTimeConfirmation(
      { businessId: biz, reply: CONFIRM, customerText: ASK, now: NOW, timezone: "America/New_York" },
      {
        findSlots: async () => ({ ok: false, detail: "calendar_not_connected" }),
        nativeSlots: async () => ({ ok: true, timezone: "America/Los_Angeles", slots: [{ startIso: FIVE_PM_PACIFIC, endIso: FIVE_PM_PACIFIC }] })
      }
    );
    expect(open.rewritten).toBe(false);

    const missing = await guardOutgoingTimeConfirmation(
      { businessId: biz, reply: CONFIRM, customerText: ASK, now: NOW, timezone: "America/New_York" },
      {
        findSlots: async () => ({ ok: false, detail: "calendar_not_connected" }),
        nativeSlots: async () => ({ ok: false })
      }
    );
    expect(missing.reply).toBe(UNVERIFIED_TIME_REPLY);

    const nativeDown = await guardOutgoingTimeConfirmation(
      { businessId: biz, reply: CONFIRM, customerText: ASK, now: NOW, timezone: "America/New_York" },
      {
        findSlots: async () => ({ ok: false, detail: "calendar_not_connected" }),
        nativeSlots: async () => { throw new Error("native"); }
      }
    );
    expect(nativeDown.reply).toBe(UNVERIFIED_TIME_REPLY);
  });

  it("accepts the time when a wider read finds the slot the tight window missed", async () => {
    let calls = 0;
    const result = await guardOutgoingTimeConfirmation(
      { businessId: biz, reply: CONFIRM, customerText: ASK, now: NOW, timezone: "America/New_York" },
      {
        findSlots: async () => {
          calls += 1;
          if (calls === 1) return { ok: true, data: { provider: " ", slots: [], pageUrl: "not a url" } };
          return { ok: true, data: { provider: "google", slots: [{ startIso: FIVE_PM_PACIFIC }] } };
        }
      }
    );
    expect(calls).toBe(2);
    expect(result.rewritten).toBe(false);
  });

  it("stays closed when the wider read fails or only has other times", async () => {
    const failedWider = await guardOutgoingTimeConfirmation(
      { businessId: biz, reply: CONFIRM, customerText: ASK, now: NOW, timezone: "America/New_York" },
      {
        findSlots: async (_id, args) => {
          const tight = args.latest !== undefined && Date.parse(args.latest) - Date.parse(args.earliest ?? "") < 60 * 60_000;
          if (tight) return { ok: true, data: { slots: [] } };
          throw new Error("wider");
        }
      }
    );
    expect(failedWider.reply).toBe(UNVERIFIED_TIME_REPLY);
    expect(failedWider.reason).toBe("lookup_threw");

    const hoursWider = await guardOutgoingTimeConfirmation(
      { businessId: biz, reply: CONFIRM, customerText: ASK, now: NOW, timezone: "America/New_York" },
      {
        findSlots: async (_id, args) => {
          const tight = args.latest !== undefined && Date.parse(args.latest) - Date.parse(args.earliest ?? "") < 60 * 60_000;
          if (tight) return { ok: true, data: { provider: "acuity", slots: [] } };
          return { ok: false, detail: "business_hours_only" };
        }
      }
    );
    expect(hoursWider.reply).toBe(UNVERIFIED_TIME_REPLY);
    expect(hoursWider.reason).toBe("business_hours_only");

    const bareFailure = await guardOutgoingTimeConfirmation(
      { businessId: biz, reply: CONFIRM, customerText: ASK, now: NOW, timezone: "America/New_York" },
      { findSlots: async () => ({ ok: false }) }
    );
    expect(bareFailure.reply).toBe(UNVERIFIED_TIME_REPLY);
  });

  it("loads the business timezone when the caller does not pass one", async () => {
    const result = await guardOutgoingTimeConfirmation(
      { businessId: biz, reply: CONFIRM, customerText: "5pm", now: NOW },
      {
        businessTimezone: async () => {
          throw new Error("db");
        },
        findSlots: async () => ({ ok: true, data: { slots: [] } })
      }
    );
    expect(result.reply).toBe(UNVERIFIED_TIME_REPLY);

    const clock = new Date();
    const noNow = await guardOutgoingTimeConfirmation(
      { businessId: biz, reply: CONFIRM, customerText: "around 5pm PST", timezone: "UTC" },
      { findSlots: async () => ({ ok: true, data: { slots: [] } }) }
    );
    expect(noNow.reply).toBe(UNVERIFIED_TIME_REPLY);
    expect(Date.now() - clock.getTime()).toBeLessThan(5000);
  });

  it("trusts a time named in the reply, and a native page with no timezone of its own", async () => {
    const booked = await guardOutgoingTimeConfirmation(
      { businessId: biz, reply: "You're booked for 5pm PST.", customerText: "yes", now: NOW, timezone: "America/New_York" },
      { findSlots: async () => ({ ok: true, data: { provider: "google", slots: [{ startIso: FIVE_PM_PACIFIC }] } }) }
    );
    expect(booked.rewritten).toBe(false);

    const nativeOpen = await guardOutgoingTimeConfirmation(
      { businessId: biz, reply: CONFIRM, customerText: ASK, now: NOW, timezone: "America/New_York" },
      {
        findSlots: async () => ({ ok: false, detail: "calendar_not_connected" }),
        nativeSlots: async () => ({
          ok: true,
          slots: [{ startIso: FIVE_PM_PACIFIC }, { startIso: 5 as unknown as string }]
        })
      }
    );
    expect(nativeOpen.rewritten).toBe(false);

    const nativeClosed = await guardOutgoingTimeConfirmation(
      { businessId: biz, reply: CONFIRM, customerText: ASK, now: NOW, timezone: "America/New_York" },
      {
        findSlots: async () => ({ ok: false, detail: "calendar_not_connected" }),
        nativeSlots: async () => ({ ok: true, slots: [{ startIso: "2026-10-27T13:00:00.000Z" }] })
      }
    );
    expect(nativeClosed.reply).toContain("can't confirm that time");

    const nativeEmpty = await guardOutgoingTimeConfirmation(
      { businessId: biz, reply: CONFIRM, customerText: ASK, now: NOW, timezone: "America/New_York" },
      {
        findSlots: async () => ({ ok: false, detail: "calendar_not_connected" }),
        nativeSlots: async () => ({ ok: true })
      }
    );
    expect(nativeEmpty.reply).toBe(UNVERIFIED_TIME_REPLY);
  });

  it("does not confirm when a wider read is only a link-only booking page", async () => {
    let calls = 0;
    const withPage = await guardOutgoingTimeConfirmation(
      { businessId: biz, reply: CONFIRM, customerText: ASK, now: NOW, timezone: "America/New_York" },
      {
        findSlots: async () => {
          calls += 1;
          if (calls === 1) return { ok: true, data: { slots: [], schedulingUrl: "https://calendly.com/acme/intro" } };
          return { ok: true, detail: "setmore_link_only", data: { bookingLink: "https://setmore.com/book/wider" } };
        }
      }
    );
    expect(withPage.reply).toContain("https://setmore.com/book/wider");

    calls = 0;
    const kept = await guardOutgoingTimeConfirmation(
      { businessId: biz, reply: CONFIRM, customerText: ASK, now: NOW, timezone: "America/New_York" },
      {
        findSlots: async () => {
          calls += 1;
          if (calls === 1) return { ok: true, data: { slots: [], schedulingUrl: "https://calendly.com/acme/intro" } };
          return { ok: true, detail: "setmore_link_only", data: {} };
        }
      }
    );
    expect(kept.reply).toContain("https://calendly.com/acme/intro");

    const blank = await guardOutgoingTimeConfirmation(
      { businessId: biz, reply: CONFIRM, customerText: ASK, now: NOW, timezone: "America/New_York" },
      { findSlots: async () => ({ ok: true, data: null }) }
    );
    expect(blank.reply).toContain("Nothing open showed up");
  });

  it("hands off when the chosen calendar cannot be read, and does not use another link", async () => {
    const alerts: string[] = [];
    const failed = await guardOutgoingTimeConfirmation(
      { businessId: biz, reply: CONFIRM, customerText: ASK, now: NOW, timezone: "America/Los_Angeles" },
      {
        findSlots: async () => ({ ok: false, detail: "calendar_lookup_failed" }),
        notifyTeam: async (_id, reason) => {
          alerts.push(reason);
        }
      }
    );
    expect(failed.reply).toBe(UNVERIFIED_TIME_REPLY);
    expect(failed.reply.toLowerCase()).not.toContain("not an open slot");
    expect(failed.reply).not.toContain("elizabethastone");
    expect(alerts).toEqual(["calendar_lookup_failed"]);

    const thrown = await guardOutgoingTimeConfirmation(
      { businessId: biz, reply: CONFIRM, customerText: ASK, now: NOW, timezone: "America/Los_Angeles" },
      {
        findSlots: async () => ({ ok: false, detail: "calendar_lookup_failed" }),
        notifyTeam: async () => {
          throw "notify down";
        }
      }
    );
    expect(thrown.reply).toBe(UNVERIFIED_TIME_REPLY);
    const thrownError = await guardOutgoingTimeConfirmation(
      { businessId: biz, reply: CONFIRM, customerText: ASK, now: NOW, timezone: "America/Los_Angeles" },
      {
        findSlots: async () => ({ ok: false, detail: "lookup_threw" }),
        notifyTeam: async () => {
          throw new Error("notify down");
        }
      }
    );
    expect(thrownError.reply).toBe(UNVERIFIED_TIME_REPLY);
  });

  it("keeps a real open or busy read on the chosen calendar", async () => {
    const james = "https://calendly.com/james-kyp-ads/30min";
    const open = await guardOutgoingTimeConfirmation(
      { businessId: biz, reply: CONFIRM, customerText: ASK, now: NOW, timezone: "America/New_York" },
      {
        findSlots: async () => ({
          ok: true,
          data: { provider: "calendly", slots: [{ startIso: FIVE_PM_PACIFIC }], schedulingUrl: james }
        })
      }
    );
    expect(open.rewritten).toBe(false);
    expect(open.reply).not.toContain("elizabethastone");

    const busy = await guardOutgoingTimeConfirmation(
      { businessId: biz, reply: CONFIRM, customerText: ASK, now: NOW, timezone: "America/New_York" },
      {
        findSlots: async () => ({
          ok: true,
          data: {
            provider: "calendly",
            slots: [{ startIso: "2026-10-28T16:00:00.000Z" }],
            schedulingUrl: james
          }
        })
      }
    );
    expect(busy.reply).toContain(james);
    expect(busy.reply).not.toContain("elizabethastone");
    expect(busy.reply).toContain("not an open slot");
  });

  it("does not contradict a time the owner already offered", async () => {
    const offered = "Owner: How about 9:00 AM PT?\n9:00 AM PT works";
    const accept = "9:00 AM PT works for you.";
    const nine = "2026-10-26T16:00:00.000Z";
    const alerts: string[] = [];
    const denied = await guardOutgoingTimeConfirmation(
      { businessId: biz, reply: accept, customerText: offered, now: NOW, timezone: "America/Los_Angeles" },
      {
        findSlots: async () => ({
          ok: true,
          data: {
            slots: [{ startIso: "2026-10-28T16:00:00.000Z" }],
            schedulingUrl: "https://calendly.com/elizabethastone/30min"
          }
        }),
        notifyTeam: async (_id, reason) => {
          alerts.push(reason);
        }
      }
    );
    expect(denied.reply).toBe(OWNER_TIME_HANDOFF_REPLY);
    expect(denied.reason).toBe("owner_offered");
    expect(denied.reply).not.toContain("not an open slot");
    expect(denied.reply).not.toContain("elizabethastone");
    expect(alerts).toEqual(["owner_offered"]);

    const verified = applyAvailabilityEvidence({
      reply: accept,
      customerText: offered,
      evidence: { status: "open", provider: "calendly", timezone: "America/Los_Angeles", slots: [{ startIso: nine }] },
      businessTimezone: "America/Los_Angeles",
      now: NOW
    });
    expect(verified.rewritten).toBe(false);

    const failedCheck = applyAvailabilityEvidence({
      reply: accept,
      customerText: offered,
      evidence: { status: "unverified", detail: "calendar_lookup_failed" },
      businessTimezone: "America/Los_Angeles",
      now: NOW
    });
    expect(failedCheck.reply).toBe(UNVERIFIED_TIME_REPLY);
    expect(failedCheck.reply).not.toContain("not an open slot");
  });

  it("checks the lead's clock, not an earlier owner clock, and a failed wider read stays a handoff", async () => {
    const kept = await guardOutgoingTimeConfirmation(
      {
        businessId: biz,
        reply: "5:00 PM PST works for you.",
        customerText: "Owner: 4:00 PM PST\nStaff: see you then\n5:00 PM PST works",
        now: NOW,
        timezone: "America/New_York"
      },
      { findSlots: async () => ({ ok: true, data: { slots: [{ startIso: FIVE_PM_PACIFIC }] } }) }
    );
    expect(kept.rewritten).toBe(false);

    const widerFailed = await guardOutgoingTimeConfirmation(
      { businessId: biz, reply: CONFIRM, customerText: ASK, now: NOW, timezone: "America/New_York" },
      {
        findSlots: async (_id, args) => {
          const tight =
            args.latest !== undefined && Date.parse(args.latest) - Date.parse(args.earliest ?? "") < 60 * 60_000;
          if (tight) return { ok: true, data: { slots: [] } };
          return { ok: false };
        }
      }
    );
    expect(widerFailed.reply).toBe(UNVERIFIED_TIME_REPLY);
    expect(widerFailed.reason).toBe("lookup_failed");
  });

  it("builds the availability transcript from owner texts and the lead", () => {
    const long = "a".repeat(400);
    expect(
      availabilityCustomerText({
        userText: " 9 ok ",
        texterTranscript: "Texter: earlier",
        ownerBodies: ["", "  Can you do 9:00 AM PT?  ", long]
      })
    ).toBe(`Owner: Can you do 9:00 AM PT?\nOwner: ${"a".repeat(297)}...\nTexter: earlier\n9 ok`);
    expect(availabilityCustomerText({ userText: "hi" })).toBe("hi");
    expect(availabilityCustomerText({ userText: "   ", ownerBodies: ["How about 9:00 AM PT?"] })).toBe(
      "Owner: How about 9:00 AM PT?"
    );
    expect(ownerOfferedInstants("hello", [], "America/Los_Angeles", NOW)).toBe(false);
    expect(
      ownerOfferedInstants(
        "Owner: around 9pm\nOwner: 4:00 PM PST",
        [Date.parse(FIVE_PM_PACIFIC)],
        "America/Los_Angeles",
        NOW
      )
    ).toBe(false);
    const onlyOwner = parseCustomerTurn(
      "Owner: around 9\nStaff: 9:00 AM PT",
      "America/Los_Angeles",
      NOW
    );
    expect(onlyOwner.instants).toEqual([Date.parse("2026-10-26T16:00:00.000Z")]);
    const skipped = parseCustomerTurn(
      "5:00 PM PST works\nOwner: 4:00 PM PST",
      "America/New_York",
      NOW
    );
    expect(skipped.instants).toEqual([Date.parse(FIVE_PM_PACIFIC)]);
  });
});

describe("availability guard scoping (audit stack A)", () => {
  const HISTORY =
    "Perhaps 5pm PST?\nThat link will not book.\nCan you email me your calendar to david@example.com";
  const LINK_REPLY =
    "Here is the booking page: https://calendly.com/james/my-free-scale-plan";

  it("reads only the current turn, never a history clock", () => {
    expect(currentCustomerTurn(HISTORY)).toBe(
      "Can you email me your calendar to david@example.com"
    );
    expect(currentCustomerTurn("Owner: 5pm PST\nhello")).toBe("hello");
    expect(currentCustomerTurn("hello\nOwner: 5pm PST")).toBe("hello");
    expect(currentCustomerTurn("")).toBe("");
    expect(
      currentCustomerTurn("Perhaps 5pm PST?\n\nCan you email me your calendar to david@example.com")
    ).toBe("Can you email me your calendar to david@example.com");
  });

  it("does not trigger on a link-only reply to a busy ack with history clocks", () => {
    expect(customerTurnSoftBookingAck("I will. Been busy")).toBe(true);
    expect(
      replyNeedsAvailabilityCheck(
        LINK_REPLY,
        "Perhaps 5pm PST?\nI will. Been busy"
      )
    ).toBe(false);
    // "I'll book it later" contains "book", so the follow-up regex used
    // to promote the history clock anyway (lupe/correctness/
    // follow-up-regex-defeats-ack-exemption). The iOS smart apostrophe
    // counts too (cursor/bugbot soft-ack-misses-ios-apostrophes).
    expect(customerTurnSoftBookingAck("I'll book it later")).toBe(true);
    expect(customerTurnSoftBookingAck("I will book later")).toBe(true);
    expect(customerTurnSoftBookingAck("I’ll book it later")).toBe(true);
    expect(
      replyNeedsAvailabilityCheck(LINK_REPLY, "Perhaps 5pm PST?\nI'll book it later")
    ).toBe(false);
    expect(
      replyNeedsAvailabilityCheck(LINK_REPLY, "Perhaps 5pm PST?\nI will book later")
    ).toBe(false);
    expect(
      replyNeedsAvailabilityCheck(LINK_REPLY, "Perhaps 5pm PST?\nI’ll book it later")
    ).toBe(false);
  });

  it("does not trigger on a calendar-email request with history clocks", () => {
    expect(
      customerTurnRequestsCalendarEmail(
        "Can you email me your calendar to david@example.com"
      )
    ).toBe(true);
    expect(replyNeedsAvailabilityCheck(LINK_REPLY, HISTORY)).toBe(false);
    expect(
      replyNeedsAvailabilityCheck(
        "I just emailed it to you.",
        "Perhaps 5pm PST?\nCan you email me your calendar to david@example.com"
      )
    ).toBe(false);
    // "email me the calendar link" contains "link", so the follow-up
    // regex used to promote the history clock anyway (lupe/correctness/
    // follow-up-regex-defeats-ack-exemption).
    expect(customerTurnRequestsCalendarEmail("email me the calendar link")).toBe(true);
    expect(
      replyNeedsAvailabilityCheck(
        LINK_REPLY,
        "Perhaps 5pm PST?\nemail me the calendar link"
      )
    ).toBe(false);
  });

  it("does not trigger on an existing-booking claim with no clock in the reply", () => {
    expect(customerTurnClaimsExistingBooking("i already made an appointment")).toBe(true);
    expect(
      replyNeedsAvailabilityCheck(
        "You are all set! Here is your Zoom link: https://us06web.zoom.us/j/123456789",
        "Perhaps 5pm PST?\ni already made an appointment"
      )
    ).toBe(false);
    expect(customerTurnClaimsExistingBooking("I already booked an appointment")).toBe(true);
    expect(
      replyNeedsAvailabilityCheck(
        "You are all set! Here is your Zoom link: https://us06web.zoom.us/j/123456789",
        "Perhaps 5pm PST?\nI already booked an appointment"
      )
    ).toBe(false);
    // A bare "have" / "got" / "made" with no booking object is not a
    // claim: "I already have your number" must not let any upcoming
    // booking through the no-instant pass (cursor/bugbot
    // broad-claim-passes-any-booking).
    expect(customerTurnClaimsExistingBooking("I already have your number")).toBe(false);
    expect(customerTurnClaimsExistingBooking("I already got the link")).toBe(false);
    expect(customerTurnClaimsExistingBooking("I already have a question")).toBe(false);
    expect(customerTurnClaimsExistingBooking("I already made dinner plans")).toBe(false);
    expect(customerTurnClaimsExistingBooking("I already booked")).toBe(true);
    expect(customerTurnClaimsExistingBooking("I already have a booking")).toBe(true);
    expect(customerTurnClaimsExistingBooking("I already got a slot")).toBe(true);
    // A negated "booking" verb is a link-failure report, not a booking
    // claim: "it isn't booking" / "they aren't booking" must not
    // satisfy the booking-object requirement (product-owner
    // isnt-booking-gap: the claim regex swallowed the failure phrase
    // and the reply-level guard check never fired).
    expect(customerTurnClaimsExistingBooking("I already got the link, it isn't booking")).toBe(false);
    expect(customerTurnClaimsExistingBooking("I already have the link, it is not booking")).toBe(false);
    expect(customerTurnClaimsExistingBooking("I already got the link, they aren't booking")).toBe(false);
    expect(customerTurnClaimsExistingBooking("I already have the link, they are not booking")).toBe(false);
    // "call" counts only as a booked call, not as "call me"
    // (cursor/bugbot call-window-false-claims-existing-booking).
    expect(customerTurnClaimsExistingBooking("I already have your number can you call me")).toBe(false);
    expect(customerTurnClaimsExistingBooking("I already have a call")).toBe(true);
    expect(customerTurnClaimsExistingBooking("I already got the call")).toBe(true);
    expect(customerTurnClaimsExistingBooking("I already have a phone call")).toBe(true);
    // A callback ask is not a booked call, and a hyphenated booking
    // type is one: the call noun must sit right after the claim verb
    // (cursor/bugbot call-claim-pattern-still-misfires).
    expect(
      customerTurnClaimsExistingBooking("I already have your number, can your team call me")
    ).toBe(false);
    expect(customerTurnClaimsExistingBooking("I already have a follow-up call")).toBe(true);
    // Genuine booked calls stay claims, and a callback ask phrased
    // another way still does not (sibling agent's repro for this round).
    expect(customerTurnClaimsExistingBooking("I already have a call scheduled")).toBe(true);
    expect(customerTurnClaimsExistingBooking("I already have a call tomorrow")).toBe(true);
    expect(customerTurnClaimsExistingBooking("I already have a quick call")).toBe(true);
    expect(
      customerTurnClaimsExistingBooking("I already have your number please call me back")
    ).toBe(false);
  });

  it("does not read apostrophe-less or curly negations as a booking claim", () => {
    // The claim lookbehind used to require a straight, curly (U+2019), or
    // modifier apostrophe, so "isnt" / "arent" and other apostrophe
    // shapes still counted as "I already got ... booking".
    const curly = "\u2019";
    const leftCurly = "\u2018";
    const modifier = "\u02BC";
    const linkReply =
      "Try this direct link instead: https://calendly.com/james/my-free-scale-plan";
    const negated = (phrase: string): string =>
      `I already got the link, it ${phrase} booking`;
    const plural = (phrase: string): string =>
      `I already got the link, they ${phrase} booking`;

    for (const phrase of [
      "isn't",
      "isnt",
      `isn${curly}t`,
      `isn${leftCurly}t`,
      `isn${modifier}t`,
      "aren't",
      "arent",
      `aren${curly}t`,
      `aren${leftCurly}t`,
      `aren${modifier}t`,
    ]) {
      const turn = phrase.startsWith("aren") ? plural(phrase) : negated(phrase);
      expect(customerTurnClaimsExistingBooking(turn), turn).toBe(false);
    }

    // Same gap on the sibling negations that can sit immediately
    // before "booking": apostrophe, no apostrophe, and a curly mark.
    for (const phrase of [
      "wasn't",
      "wasnt",
      `wasn${curly}t`,
      "weren't",
      "werent",
      `weren${curly}t`,
      "don't",
      "dont",
      "doesn't",
      "doesnt",
      "didn't",
      "didnt",
      "can't",
      "cant",
      "won't",
      "wont",
      "haven't",
      "havent",
      "hasn't",
      "hasnt",
      "was not",
      "cannot",
    ]) {
      const turn =
        phrase.startsWith("were") ? plural(phrase) : negated(phrase);
      expect(customerTurnClaimsExistingBooking(turn), turn).toBe(false);
    }

    // A real booking object is still a claim, including when a later
    // clause negates something else.
    expect(customerTurnClaimsExistingBooking("I already have a booking")).toBe(true);
    expect(customerTurnClaimsExistingBooking("I already booked")).toBe(true);
    expect(customerTurnClaimsExistingBooking("I already got a booking")).toBe(true);
    expect(customerTurnClaimsExistingBooking("I already have an important booking")).toBe(true);
    expect(
      customerTurnClaimsExistingBooking("I already have a booking, it isnt a problem")
    ).toBe(true);
    expect(
      replyNeedsAvailabilityCheck(
        linkReply,
        "Perhaps 5pm PST?\nI already have a booking"
      )
    ).toBe(false);

    for (const turn of [
      "I already got the link, it isnt booking.",
      "I already got the link, they arent booking.",
      "I already got the link, it isn't booking.",
      "I already got the link, they aren't booking.",
      `I already got the link, it isn${curly}t booking.`,
      `I already got the link, they aren${curly}t booking.`,
      `I already got the link, it isn${leftCurly}t booking.`,
      "I already got the link, it wasnt booking.",
      "I already got the link, it cant booking.",
      "I already got the link, it wont booking.",
    ]) {
      expect(
        replyNeedsAvailabilityCheck(linkReply, `Perhaps 5pm PST?\n${turn}`),
        turn
      ).toBe(true);
    }
  });

  it("still triggers when the reply itself names and affirms a clock", () => {
    expect(
      replyNeedsAvailabilityCheck(
        "You are all set for 10:30 AM.",
        "Perhaps 5pm PST?\ni already made an appointment"
      )
    ).toBe(true);
    expect(
      replyNeedsAvailabilityCheck(
        "That time works.",
        "Perhaps 5pm PST?\nCan you email me your calendar to david@example.com"
      )
    ).toBe(true);
  });

  it("still checks a follow-up link against the earlier requested time", () => {
    expect(
      replyNeedsAvailabilityCheck(
        "Try this direct link instead: https://calendly.com/james/my-free-scale-plan",
        "Perhaps 5pm PST?\nThat link will not book."
      )
    ).toBe(true);
    expect(
      replyNeedsAvailabilityCheck(
        "Try this direct link instead: https://calendly.com/james/my-free-scale-plan",
        "That link will not book."
      )
    ).toBe(false);
    // The box pre-filter must route the same follow-up to the canonical
    // guard instead of sending it unguarded (lupe/correctness/
    // worker-predicate-misses-follow-up).
    expect(
      mightConfirmTime(
        "Try this direct link instead: https://calendly.com/james/my-free-scale-plan",
        "Perhaps 5pm PST?\nThat link will not book."
      )
    ).toBe(true);
    expect(
      mightConfirmTime(
        "Try this direct link instead: https://calendly.com/james/my-free-scale-plan",
        "That link will not book."
      )
    ).toBe(false);
    // A turn that already has the link, with no problem reported, is
    // not a follow-up (cursor/bugbot
    // link-ack-retriggers-history-clock-guard), but one that also says
    // the link will not book still is (cursor/bugbot
    // claim-regex-skips-real-follow-ups).
    expect(customerTurnAlreadyHasLink("I already got the link")).toBe(true);
    expect(customerTurnAlreadyHasLink("I already have the link, it will not book")).toBe(false);
    // A bare contraction is not a link problem: "can't wait" is
    // excitement, not a failed link (cursor/bugbot
    // link-failure-regex-matches-casual-contractions). And a curly
    // apostrophe must still count as a failure (cursor/bugbot
    // link-failure-regex-misses-ios-apostrophes).
    expect(customerTurnAlreadyHasLink("I already got the link, can't wait")).toBe(true);
    expect(customerTurnAlreadyHasLink("I already have the link, it won’t book")).toBe(false);
    expect(customerTurnAlreadyHasLink("I already got the link, it doesn't work")).toBe(false);
    expect(customerTurnAlreadyHasLink("I already have the link, it is broken")).toBe(false);
    // A negation must immediately govern a link/book verb: "can't wait
    // to book" and availability phrasing are acks, not failures
    // (cursor/bugbot link-failure-regex-over-matches-acknowledgements).
    expect(customerTurnAlreadyHasLink("I already got the link, can't wait to book")).toBe(true);
    expect(
      customerTurnAlreadyHasLink("I already have the link, I can't do Tuesday but I can book Thursday")
    ).toBe(true);
    expect(
      replyNeedsAvailabilityCheck(LINK_REPLY, "Perhaps 5pm PST?\nI already got the link, can't wait to book")
    ).toBe(false);
    // Uncontracted and past-tense failures still count (cursor/bugbot
    // link-failure-regex-misses-real-failures).
    expect(customerTurnAlreadyHasLink("I already have the link, it cannot open")).toBe(false);
    expect(customerTurnAlreadyHasLink("I already got the link, it never loaded")).toBe(false);
    expect(customerTurnAlreadyHasLink("I already got the link, it hasn't loaded")).toBe(false);
    expect(customerTurnAlreadyHasLink("I already got the link, it didn't load")).toBe(false);
    expect(customerTurnAlreadyHasLink("I already got the link, it has not loaded")).toBe(false);
    // Contracted failure forms count wherever the uncontracted form
    // does: "doesn't book" like "does not book", "isn't loading" /
    // "isn't opening" like "isn't working" (cursor/bugbot
    // link-failure-regex-skips-real-reports).
    expect(customerTurnAlreadyHasLink("I already got the link, it doesn't book")).toBe(false);
    expect(customerTurnAlreadyHasLink("I already got the link, it didn't book")).toBe(false);
    expect(customerTurnAlreadyHasLink("I already have the link, it isn't loading")).toBe(false);
    expect(customerTurnAlreadyHasLink("I already have the link, it isn't opening")).toBe(false);
    expect(customerTurnAlreadyHasLink("I already got the link, it isn't loaded")).toBe(false);
    // "isn't booking" / "is not booking" and the plural "aren't" /
    // "are not" forms are failures too, with straight and curly
    // apostrophes (product-owner isnt-booking-gap: the contracted
    // "booking" forms were the residual gap after the "doesn't book"
    // fix, so "it isn't booking" still counted as a link ack).
    expect(customerTurnAlreadyHasLink("I already got the link, it isn't booking")).toBe(false);
    expect(customerTurnAlreadyHasLink("I already have the link, it is not booking")).toBe(false);
    expect(customerTurnAlreadyHasLink("I already got the link, it isn’t booking")).toBe(false);
    expect(customerTurnAlreadyHasLink("I already have the link, they aren't booking")).toBe(false);
    expect(customerTurnAlreadyHasLink("I already got the link, they are not booking")).toBe(false);
    expect(customerTurnAlreadyHasLink("I already have the link, they aren’t booking")).toBe(false);
    expect(customerTurnAlreadyHasLink("I already got the link, it isn't working")).toBe(false);
    expect(customerTurnAlreadyHasLink("I already have the link, it is not loading")).toBe(false);
    expect(customerTurnAlreadyHasLink("I already got the link, they aren't loading")).toBe(false);
    expect(customerTurnAlreadyHasLink("I already have the link, they are not opening")).toBe(false);
    expect(customerTurnAlreadyHasLink("I already got the link, they aren't working")).toBe(false);
    // Soft acks are still acknowledgements, not failures: "can't wait"
    // (pinned above) and "no problem" keep the link ack.
    expect(customerTurnAlreadyHasLink("I already got the link, no problem")).toBe(true);
    expect(customerTurnAlreadyHasLink("I already have the link, no problem at all")).toBe(true);
    expect(
      replyNeedsAvailabilityCheck(
        "Try this direct link instead: https://calendly.com/james/my-free-scale-plan",
        "Perhaps 5pm PST?\nI already got the link, it doesn't book."
      )
    ).toBe(true);
    expect(
      replyNeedsAvailabilityCheck(
        "Try this direct link instead: https://calendly.com/james/my-free-scale-plan",
        "Perhaps 5pm PST?\nI already got the link, it isn't booking."
      )
    ).toBe(true);
    expect(
      replyNeedsAvailabilityCheck(
        "Try this direct link instead: https://calendly.com/james/my-free-scale-plan",
        "Perhaps 5pm PST?\nI already got the link, they aren't booking."
      )
    ).toBe(true);
    expect(
      replyNeedsAvailabilityCheck(LINK_REPLY, "Perhaps 5pm PST?\nI already have the link, it cannot open")
    ).toBe(true);
    expect(
      replyNeedsAvailabilityCheck(LINK_REPLY, "Perhaps 5pm PST?\nI already got the link, can't wait")
    ).toBe(false);
    expect(
      replyNeedsAvailabilityCheck(
        "Try this direct link instead: https://calendly.com/james/my-free-scale-plan",
        "Perhaps 5pm PST?\nI already have the link, it won’t book."
      )
    ).toBe(true);
    expect(
      replyNeedsAvailabilityCheck(LINK_REPLY, "Perhaps 5pm PST?\nI already got the link")
    ).toBe(false);
    expect(
      replyNeedsAvailabilityCheck(
        "Try this direct link instead: https://calendly.com/james/my-free-scale-plan",
        "Perhaps 5pm PST?\nI already have the link, it will not book."
      )
    ).toBe(true);
  });

  it("uses truthful self-serve copy, never a team handoff", () => {
    for (const copy of [UNVERIFIED_TIME_REPLY, OWNER_TIME_HANDOFF_REPLY, AVAILABILITY_SUPPRESSED_CUE]) {
      expect(copy).not.toContain("someone from the team");
      expect(copy).not.toContain("team will confirm");
      expect(copy).not.toContain("team check");
    }
    expect(UNVERIFIED_TIME_REPLY).toContain("booking page");
    expect(OWNER_TIME_HANDOFF_REPLY).toContain("booking page");
  });
});

describe("calendar-check regression: calendar requests, reschedule intents, owner schedule pastes", () => {
  const biz = "11111111-1111-4111-8111-111111111111";
  const LINK = "https://calendly.com/kypads/30min";
  const OPEN_EVIDENCE = {
    status: "open" as const,
    provider: "calendly",
    timezone: "America/Phoenix",
    slots: [{ startIso: "2026-11-21T15:00:00-07:00" }]
  };

  it("hands a calendar request the booking link instead of a denial", () => {
    // KYP A and A, Nov 2026: "Send me the calendar please" got "I can't
    // confirm that time" instead of the link. "Pick a time that works
    // for you" invites the lead to choose; it confirms no specific time.
    const handover = `Here is the calendar, pick a time that works for you: ${LINK}`;
    expect(replyNeedsAvailabilityCheck(handover, "Send me the calendar please")).toBe(false);
    expect(mightConfirmTime(handover, "Send me the calendar please")).toBe(false);
    expect(
      confirmationViolates(handover, "Send me the calendar please", [], "America/Phoenix", NOW)
    ).toBe(false);
    const applied = applyAvailabilityEvidence({
      reply: handover,
      customerText: "Send me the calendar please",
      evidence: OPEN_EVIDENCE,
      businessTimezone: "America/Phoenix",
      now: NOW
    });
    expect(applied.rewritten).toBe(false);
    expect(applied.reply).toBe(handover);
  });

  it("excludes invitation wording even when it names 'the time'", () => {
    // NCPO review, Nov 20 2026: "pick the time that works for you"
    // still counted as a confirmation, because DEFINITE_TIME_RE matches
    // "the time" and the "works for" branch fires. An invitation to
    // choose a time names no specific time, in all three copies (edge,
    // voice-bridge, chat worker). The earlier tests only covered "a time".
    const handovers = [
      `Here is the calendar, pick the time that works for you: ${LINK}`,
      `Choose the time that works for you: ${LINK}`,
      `Select the time that works for you: ${LINK}`,
      `You can grab the time that works for you: ${LINK}`,
      `Let me know the time that works for you: ${LINK}`
    ];
    for (const reply of handovers) {
      expect(replyNeedsAvailabilityCheck(reply, "Send me the calendar please")).toBe(false);
      expect(replyNeedsAvailabilityCheck(reply, "Hi")).toBe(false);
      expect(mightConfirmTime(reply, "Send me the calendar please")).toBe(false);
      expect(mightConfirmTime(reply, "Hi")).toBe(false);
      expect(
        confirmationViolates(reply, "Send me the calendar please", [], "America/Phoenix", NOW)
      ).toBe(false);
      const applied = applyAvailabilityEvidence({
        reply,
        customerText: "Send me the calendar please",
        evidence: OPEN_EVIDENCE,
        businessTimezone: "America/Phoenix",
        now: NOW
      });
      expect(applied.rewritten).toBe(false);
      expect(applied.reply).toBe(reply);
    }
    // A definite time subject that is not an invitation still affirms,
    // and a clock still names the slot even when the reply says "for you".
    expect(replyNeedsAvailabilityCheck("The time works for James.", "hello")).toBe(true);
    expect(replyNeedsAvailabilityCheck("That time is open.", "hello")).toBe(true);
    expect(
      replyNeedsAvailabilityCheck("5pm PST works for you.", "Send me the calendar for 5pm PST")
    ).toBe(true);
    expect(mightConfirmTime("The time works for James.", "hello")).toBe(true);
    expect(mightConfirmTime("5pm PST works for you.", "Send me the calendar for 5pm PST")).toBe(
      true
    );
  });

  it("runs no calendar lookup for a 'the time' invitation handover", async () => {
    const findSlots = vi.fn(async () => ({ ok: false, detail: "lookup_failed" }));
    const notifyTeam = vi.fn(async () => undefined);
    const handover = `Here is the calendar, pick the time that works for you: ${LINK}`;
    const calendar = await guardOutgoingTimeConfirmation(
      {
        businessId: biz,
        reply: handover,
        customerText: "Send me the calendar please",
        now: NOW,
        timezone: "America/Phoenix"
      },
      { findSlots, notifyTeam }
    );
    expect(calendar.rewritten).toBe(false);
    expect(calendar.reply).toBe(handover);
    expect(findSlots).not.toHaveBeenCalled();
    expect(notifyTeam).not.toHaveBeenCalled();
  });

  it("lets link-handover phrasings through even with no calendar intent in the turn", () => {
    // Layer 1 on its own: the bare word "time" is not a named clock.
    // A definite time subject ("The time works for James") still affirms.
    const handovers = [
      `Let me know what time works for you: ${LINK}`,
      `Book a time that works for you here: ${LINK}`,
      `Choose a time that works for you: ${LINK}`,
      `You can grab a time that works for you: ${LINK}`
    ];
    for (const reply of handovers) {
      expect(replyNeedsAvailabilityCheck(reply, "Hi")).toBe(false);
      expect(mightConfirmTime(reply, "Hi")).toBe(false);
    }
    expect(replyNeedsAvailabilityCheck("The time works for James.", "hello")).toBe(true);
    expect(replyNeedsAvailabilityCheck("That time is open.", "hello")).toBe(true);
    expect(replyNeedsAvailabilityCheck("5pm works for James.", "yes")).toBe(true);
    expect(replyNeedsAvailabilityCheck("5pm PST is available.", "yes")).toBe(true);
  });

  it("hands a reschedule intent the booking link instead of a denial", () => {
    // Duane, Nov 2026: "I will reschedule" got "I can't confirm that
    // time" instead of the link. A reschedule with no clock names no
    // specific time, so there is nothing to check.
    const handover = `No problem, here is the link to reschedule. Pick a time that works for you: ${LINK}`;
    expect(replyNeedsAvailabilityCheck(handover, "I will reschedule")).toBe(false);
    expect(mightConfirmTime(handover, "I will reschedule")).toBe(false);
    const applied = applyAvailabilityEvidence({
      reply: handover,
      customerText: "I will reschedule",
      evidence: OPEN_EVIDENCE,
      businessTimezone: "America/Phoenix",
      now: NOW
    });
    expect(applied.rewritten).toBe(false);
    expect(applied.reply).toBe(handover);
  });

  it("still checks a calendar request or reschedule that names a specific time", () => {
    expect(customerTurnRequestsReschedule("I will reschedule")).toBe(true);
    expect(customerTurnRequestsReschedule("I need to reschedule")).toBe(true);
    expect(customerTurnRequestsReschedule("Can we move my appointment?")).toBe(true);
    expect(customerTurnRequestsReschedule("I want to change my booking")).toBe(true);
    expect(customerTurnRequestsReschedule("Can I rebook for next week?")).toBe(true);
    expect(customerTurnRequestsReschedule("I will book")).toBe(false);
    expect(customerTurnRequestsReschedule("Send me the calendar please")).toBe(false);
    expect(customerTurnRequestsReschedule("That link will not book.")).toBe(false);
    // An explicit affirmation still triggers, even in a calendar or
    // reschedule turn: "That time works" is a real confirmation claim,
    // and the exemption is about history clocks, not about letting one
    // through unchecked (audit stack A). The link handover is what
    // passes through, never the denial.
    expect(
      replyNeedsAvailabilityCheck(
        "That time works, here is the calendar: https://calendly.com/kypads/30min",
        "Send me the calendar please"
      )
    ).toBe(true);
    expect(
      replyNeedsAvailabilityCheck(
        "That time works, here is the link to reschedule: https://calendly.com/kypads/30min",
        "I will reschedule"
      )
    ).toBe(true);
    expect(
      mightConfirmTime(
        "That time works, here is the calendar: https://calendly.com/kypads/30min",
        "Send me the calendar please"
      )
    ).toBe(true);
    // A reschedule is not a follow-up: the old clock must not name the
    // slot for a turn that abandons the earlier ask for a new time.
    expect(
      replyNeedsAvailabilityCheck(
        "Try this direct link instead: https://calendly.com/kypads/30min",
        "Perhaps 5pm PST?\nI need to reschedule, the link didn't work"
      )
    ).toBe(false);
    expect(
      mightConfirmTime(
        "Try this direct link instead: https://calendly.com/kypads/30min",
        "Perhaps 5pm PST?\nI need to reschedule, the link didn't work"
      )
    ).toBe(false);
    expect(
      replyNeedsAvailabilityCheck(
        "Thursday 5pm PST works for you.",
        "I need to reschedule to Thursday 5pm PST"
      )
    ).toBe(true);
    expect(
      replyNeedsAvailabilityCheck("5pm PST works for you.", "Send me the calendar for 5pm PST")
    ).toBe(true);
  });

  it("runs no calendar lookup for a calendar request or a reschedule intent", async () => {
    const findSlots = vi.fn(async () => ({ ok: false, detail: "lookup_failed" }));
    const notifyTeam = vi.fn(async () => undefined);
    const handover = `Here is the calendar, pick a time that works for you: ${LINK}`;
    const calendar = await guardOutgoingTimeConfirmation(
      {
        businessId: biz,
        reply: handover,
        customerText: "Send me the calendar please",
        now: NOW,
        timezone: "America/Phoenix"
      },
      { findSlots, notifyTeam }
    );
    expect(calendar.rewritten).toBe(false);
    expect(calendar.reply).toBe(handover);
    expect(findSlots).not.toHaveBeenCalled();
    expect(notifyTeam).not.toHaveBeenCalled();

    const reschedule = await guardOutgoingTimeConfirmation(
      {
        businessId: biz,
        reply: `No problem, here is the link to reschedule. Pick a time that works for you: ${LINK}`,
        customerText: "I will reschedule",
        now: NOW,
        timezone: "America/Phoenix"
      },
      { findSlots, notifyTeam }
    );
    expect(reschedule.rewritten).toBe(false);
    expect(findSlots).not.toHaveBeenCalled();
    expect(notifyTeam).not.toHaveBeenCalled();
  });
});

describe("box worker owner paste detector (outage fallback)", () => {
  // Mirror of the canonical guard's ownerTurnPastesSchedule: the worker
  // applies it only when the platform cannot answer, so a pasted
  // schedule is never denied as an unverified time during an outage.
  // A single window is one specific time, not a paste.
  it.each([
    ["a single window", "2-3pm works for Dave", false],
    ["a single clock", "Tell Dave that 5pm works for him", false],
    ["a day label naming one time", "Monday 5pm works for Dave", false],
    ["no clocks at all", "Tell Dave that works for him", false],
    ["two ranges", "2-3pm and 4-5pm work for Dave", true],
    ["a range plus another clock", "Ana 2-3pm, Ben 5pm", true],
    ["a range next to two day labels", "Mon and Tue: 2-3pm works for Dave", true],
    ["a single range next to one day label", "Monday 2-3pm works for Dave", false],
    ["a single range in a multi-line turn", "Here are the hours:\nAna 2-3pm\nCan you confirm?", true],
    [
      "a multi-line paste",
      "Here are the staff schedules:\nMon: Ana 9am-5pm, Ben 10am-6pm\nTue: Ana 9am-5pm\nCan you confirm the team is covered?",
      true
    ],
    [
      "a multi-line list",
      "Staff this week:\nMon: Ana 9am, Ben 10am\nTue: Ana 9am, Ben 10am\nAre we covered?",
      true
    ]
  ])("%s", (_label, text, expected) => {
    expect(ownerTurnPastesSchedule(text)).toBe(expected);
  });
});

describe("offerBody", () => {
  it("returns the text after an owner or staff prefix", () => {
    expect(offerBody("Owner: Tue 3pm")).toBe("Tue 3pm");
    expect(offerBody("staff :  9am ")).toBe("9am");
    expect(offerBody("owner:")).toBe("");
    expect(offerBody("owners: x")).toBeNull();
    expect(offerBody("owner: a\u2028b")).toBeNull();
  });

  it("parses the line-separator attack string in linear time", () => {
    const line = "owner:" + " ".repeat(50_000) + "x\u2028y";
    const started = performance.now();
    const out = offerBody(line);
    expect(performance.now() - started).toBeLessThan(50);
    expect(out).toBeNull();
  });
});
