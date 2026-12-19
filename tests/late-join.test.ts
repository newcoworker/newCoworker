import { describe, expect, it } from "vitest";
import {
  inboundAsksLateJoin,
  lateJoinDecision,
  lateJoinNeedsCalendarCheck,
  lateJoinRewriteReply,
  replyAffirmsLateJoin,
  replyInvitesImmediateJoin
} from "../supabase/functions/_shared/late_join.ts";

describe("late-join detector", () => {
  it.each([
    "is it too late to jump on now?",
    "can I still join?",
    "running late, can I join now?",
    "sorry I'm late, is the call still on?",
    "can we hop on now?"
  ])("detects inbound %s", (text) => {
    expect(inboundAsksLateJoin(text)).toBe(true);
  });

  it.each([
    "No worries at all, jump on in: https://zoom.example.com/j/123",
    "Hop on now with this meeting link",
    "Go ahead and join https://meet.example.com/abc"
  ])("detects reply %s", (text) => {
    expect(replyInvitesImmediateJoin(text)).toBe(true);
  });

  it("leaves ordinary replies alone", () => {
    expect(inboundAsksLateJoin("I will be 5 mins late")).toBe(false);
    expect(inboundAsksLateJoin("")).toBe(false);
    expect(replyInvitesImmediateJoin("")).toBe(false);
    expect(replyInvitesImmediateJoin("Thanks, see you tomorrow.")).toBe(false);
    expect(
      lateJoinNeedsCalendarCheck({
        customerText: "Thanks for the update",
        reply: "Anytime."
      })
    ).toBe(false);
  });
});

describe("replyAffirmsLateJoin", () => {
  it.each([
    "Yes!",
    "Yes, absolutely, go ahead.",
    "No worries at all, jump on in: https://zoom.example.com/j/123",
    "Of course, the meeting is still going, come join us whenever you are ready",
    "Yes, come on in, everyone is still waiting for you",
    "Yes, we are still on, come in whenever you are ready to go",
    "Come on in, everyone is still waiting for you right now",
    "The meeting is still going strong right now",
    // Inviting the lead in now wins over a callback mention later in the
    // same reply: the calendar check must still run.
    "Come on in, we are still here. I will call you later about the paperwork.",
    "Yes, come in now and I will ring you later about the forms"
  ])("affirms %s", (text) => {
    expect(replyAffirmsLateJoin(text)).toBe(true);
  });

  it.each([
    "",
    "No worries, let's reschedule for tomorrow.",
    "Sure, what time tomorrow works for you?",
    "Yes, we already wrapped up, but I can talk tomorrow.",
    "Sorry, the call already ended. Yes, let's book another time.",
    "Yes, that works for me, I will send the paperwork over this afternoon.",
    "Yes, I will call you in a few minutes about the paperwork",
    "Yes, I will call you back about the meeting notes from today",
    "Sure, let me call you later today about that paperwork",
    "Yes, I will call you back",
    // Status wording plus a callback promise is not a join approval:
    // only an actual invitation to come in wins over the callback.
    "Still on hold, call you back in a bit.",
    "We are still waiting here, I will call you back about it.",
    "Still here for now, let me call you later today.",
    // Ongoing-future wording is not a join approval.
    "We are still going to review the contract this afternoon.",
    "Yes, we are still going to send the paperwork this afternoon.",
    "The meeting moved to the big room upstairs for today."
  ])("does not affirm %s", (text) => {
    expect(replyAffirmsLateJoin(text)).toBe(false);
  });
});

describe("late-join decision", () => {
  const now = new Date("2026-12-18T18:29:00.000Z");

  it("rewrites when the next event starts in 1 minute", () => {
    expect(
      lateJoinDecision({
        now,
        evidence: {
          readable: true,
          contactMeetingActive: true,
          nextEventStartsAt: "2026-12-18T18:30:00.000Z"
        }
      })
    ).toEqual({ allowed: false, reason: "late_join_next_event_soon" });
  });

  it("allows when the meeting is active and nothing starts soon", () => {
    expect(
      lateJoinDecision({
        now,
        evidence: {
          readable: true,
          contactMeetingActive: true,
          nextEventStartsAt: "2026-12-18T19:30:00.000Z"
        }
      })
    ).toEqual({ allowed: true, reason: "late_join_meeting_active" });
  });

  it("allows when no next event is reported at all", () => {
    expect(
      lateJoinDecision({
        now,
        evidence: { readable: true, contactMeetingActive: true }
      })
    ).toEqual({ allowed: true, reason: "late_join_meeting_active" });
  });

  it("rewrites when the contact meeting is not active", () => {
    expect(
      lateJoinDecision({
        now,
        evidence: { readable: true, contactMeetingActive: false }
      })
    ).toEqual({ allowed: false, reason: "late_join_meeting_not_active" });
  });

  it("fails closed when the calendar cannot be read", () => {
    expect(
      lateJoinDecision({
        now,
        evidence: { readable: false, contactMeetingActive: false }
      })
    ).toEqual({ allowed: false, reason: "late_join_calendar_unreadable" });
    expect(lateJoinRewriteReply()).toContain("reschedule");
    expect(lateJoinRewriteReply("https://book.example.com/test")).toContain(
      "https://book.example.com/test"
    );
  });
});
