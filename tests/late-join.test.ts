import { describe, expect, it } from "vitest";
import {
  inboundAsksLateJoin,
  lateJoinDecision,
  lateJoinNeedsCalendarCheck,
  lateJoinRewriteReply,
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
