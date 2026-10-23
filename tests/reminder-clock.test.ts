/**
 * Calendar reminder clocks. The Oct 23 2026 HQ reminder said "a couple of
 * hours" at 9:08 AM MST for a 10:30 AM call: 82 minutes, not two hours.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { planStep } from "../supabase/functions/_shared/ai_flows/steps";
import { renderTemplate } from "../supabase/functions/_shared/ai_flows/engine";
import {
  applyCoupleOfHours,
  reminderScopeForTemplate
} from "../supabase/functions/_shared/ai_flows/reminder_clock";

function phraseOf(scope: Record<string, unknown>, nowMs: number): string | null {
  return reminderScopeForTemplate("in a couple of hours", scope, nowMs)?.phrase ?? null;
}

function localClock(scope: Record<string, unknown>, nowMs: number): string | null {
  const hooked = reminderScopeForTemplate("{{trigger.starts_at_local}}", scope, nowMs);
  const trigger = hooked?.scope.trigger as Record<string, unknown> | undefined;
  const clock = trigger?.starts_at_local;
  return typeof clock === "string" ? clock : null;
}
import type { FlowStep } from "../supabase/functions/_shared/ai_flows/types";

const NOW = Date.parse("2026-10-23T16:08:00.000Z");
const START = "2026-10-23T17:30:00.000Z";

afterEach(() => {
  vi.useRealTimers();
});

describe("callWhenFromScope", () => {
  const phoenix = { businessTimezone: "America/Phoenix", trigger: { starts_at: START } };

  it("says 80 minutes at 10:30 AM in Phoenix for the HQ incident", () => {
    expect(phraseOf(phoenix, NOW)).toBe("in about 80 minutes, at 10:30 AM");
    expect(localClock(phoenix, NOW)).toBe("10:30 AM");
    expect(phraseOf(phoenix, NOW)).not.toMatch(/\u202f/);
  });

  it("lets the invitee timezone beat the business zone", () => {
    expect(
      phraseOf(
        {
          businessTimezone: "America/Phoenix",
          trigger: {
            starts_at: START,
            windowText: "title: Discovery\ninvitee timezone: Europe/London\n"
          }
        },
        NOW
      )
    ).toBe("in about 80 minutes, at 6:30 PM");
  });

  it("uses the event zone when the invitee line is missing or unusable", () => {
    expect(
      localClock(
        {
          businessTimezone: "America/Phoenix",
          trigger: { starts_at: START, event_timezone: "America/Denver" }
        },
        NOW
      )
    ).toBe("11:30 AM");
    expect(
      localClock(
        {
          businessTimezone: "America/Phoenix",
          trigger: {
            starts_at: START,
            event_timezone: "UTC",
            windowText: "invitee timezone: Not/AZone"
          }
        },
        NOW
      )
    ).toBe("10:30 AM");
  });

  it("skips UTC and a bad business zone, and then prints no clock", () => {
    const ready = {
      businessTimezone: "Etc/UTC",
      trigger: { starts_at: START, event_timezone: "GMT", windowText: 12 }
    };
    expect(phraseOf(ready, NOW)).toBe("in about 80 minutes");
    expect(localClock(ready, NOW)).toBeNull();
    expect(
      phraseOf(
        {
          businessTimezone: "America/Phoenix",
          trigger: { starts_at: START, windowText: "title: Discovery", event_timezone: "  " }
        },
        NOW
      )
    ).toBe("in about 80 minutes, at 10:30 AM");
  });

  it("rounds the relative phrase", () => {
    const at = (minutes: number) =>
      phraseOf({ trigger: { starts_at: new Date(NOW + minutes * 60000).toISOString() } }, NOW);
    expect(at(0)).toBe("now");
    expect(at(-15)).toBe("now");
    expect(at(-16)).toBeNull();
    expect(at(1)).toBe("in about a minute");
    expect(at(7)).toBe("in 7 minutes");
    expect(at(8)).toBe("in about 10 minutes");
    expect(at(58)).toBe("in about 1 hour");
    expect(at(60)).toBe("in about 1 hour");
    expect(at(82)).toBe("in about 80 minutes");
    expect(at(100)).toBe("in about 100 minutes");
    expect(at(110)).toBe("in about 2 hours");
    expect(at(120)).toBe("in about 2 hours");
  });

  it("returns null without a usable start", () => {
    expect(phraseOf({}, NOW)).toBeNull();
    expect(phraseOf({ trigger: { starts_at: "   " } }, NOW)).toBeNull();
    expect(phraseOf({ trigger: { starts_at: "nope" } }, NOW)).toBeNull();
    expect(phraseOf({ trigger: { starts_at: 5 } }, NOW)).toBeNull();
    expect(phraseOf({ trigger: "nope" }, NOW)).toBeNull();
  });

  it("adds the clock to a send that is happening now", () => {
    expect(
      phraseOf(
        {
          businessTimezone: "America/Phoenix",
          trigger: { starts_at: new Date(NOW).toISOString() }
        },
        NOW
      )
    ).toBe("now, at 9:08 AM");
  });
});

describe("reminderScopeForTemplate", () => {
  it("leaves the scope alone when there is nothing to say", () => {
    const original = { trigger: { from: "x" }, vars: { a: 1 } };
    expect(reminderScopeForTemplate("hello", original, NOW)).toBeNull();
    expect(reminderScopeForTemplate("coming up {{trigger.call_when}}", original, NOW)).toBeNull();
    expect(original).toEqual({ trigger: { from: "x" }, vars: { a: 1 } });
  });

  it("copies call_when onto a render scope without mutating the run", () => {
    const original = {
      businessTimezone: "America/Phoenix",
      trigger: { starts_at: START, from: "owner@biz.com" }
    };
    const hooked = reminderScopeForTemplate("{{trigger.call_when}}", original, NOW);
    expect(hooked?.phrase).toBe("in about 80 minutes, at 10:30 AM");
    expect(hooked?.scope).not.toBe(original);
    expect(original.trigger).toEqual({ starts_at: START, from: "owner@biz.com" });
    expect(hooked?.scope.trigger).toMatchObject({
      call_when: "in about 80 minutes, at 10:30 AM",
      starts_at_local: "10:30 AM",
      from: "owner@biz.com"
    });
  });

  it("omits the local clock when no zone is usable", () => {
    const hooked = reminderScopeForTemplate("{{trigger.call_when}}", { trigger: { starts_at: START } }, NOW);
    expect(hooked?.scope.trigger).toEqual({
      starts_at: START,
      call_when: "in about 80 minutes"
    });
    expect(hooked?.scope.trigger).not.toHaveProperty("starts_at_local");
  });

  it("builds a render scope only when the template mentions the clock and a phrase exists", () => {
    const ready = {
      businessTimezone: "America/Phoenix",
      trigger: { starts_at: START }
    };
    expect(reminderScopeForTemplate("See you soon", ready, NOW)).toBeNull();
    expect(reminderScopeForTemplate("within a couple of hours", ready, NOW)).toBeNull();
    expect(reminderScopeForTemplate("in a couple of hours", ready, NOW)?.phrase).toBe(
      "in about 80 minutes, at 10:30 AM"
    );
  });
});

describe("applyCoupleOfHours", () => {
  it("replaces every fixed phrase and leaves other copy alone", () => {
    const phrase = "in about 80 minutes, at 10:30 AM";
    expect(applyCoupleOfHours("no time here", null)).toBe("no time here");
    expect(applyCoupleOfHours("In a couple of hours. Then in a couple of hours", phrase)).toBe(
      `${phrase}. Then ${phrase}`
    );
    expect(applyCoupleOfHours("within a couple of hours", phrase)).toBe("within a couple of hours");
  });
});

describe("renderTemplate and planStep", () => {
  it("rewrites a stored reminder and fills the placeholder", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const ready = {
      businessTimezone: "America/Phoenix",
      trigger: { starts_at: START },
      vars: { name: "" }
    };
    expect(renderTemplate("coming up in a couple of hours", ready)).toBe(
      "coming up in about 80 minutes, at 10:30 AM"
    );
    expect(renderTemplate("coming up {{trigger.call_when}}", ready)).toBe(
      "coming up in about 80 minutes, at 10:30 AM"
    );
    expect(renderTemplate("at {{trigger.starts_at_local}}", ready)).toBe("at 10:30 AM");
    expect(renderTemplate("See you {{trigger.call_when}}", ready, { collapseEmpty: true })).toBe(
      "See you in about 80 minutes, at 10:30 AM"
    );
    expect(
      renderTemplate("Hi {{vars.name}} in a couple of hours", ready, { collapseEmpty: true })
    ).toBe("Hi in about 80 minutes, at 10:30 AM");
    expect(renderTemplate("in a couple of hours", { trigger: {} })).toBe("in a couple of hours");

    const sms = planStep(
      {
        id: "s",
        type: "send_sms",
        to: "+15032894970",
        body: "Your discovery call is coming up in a couple of hours."
      } as FlowStep,
      ready
    );
    expect(sms.ok && sms.action.kind === "send_sms" && sms.action.body).toBe(
      "Your discovery call is coming up in about 80 minutes, at 10:30 AM."
    );
    expect(ready.trigger).toEqual({ starts_at: START });

    const untouched = planStep(
      {
        id: "s2",
        type: "send_sms",
        to: "+15032894970",
        body: "Hi there"
      } as FlowStep,
      ready
    );
    expect(untouched.ok && untouched.action.kind === "send_sms" && untouched.action.body).toBe(
      "Hi there"
    );

    const email = planStep(
      {
        id: "e",
        type: "send_email",
        to: "fred@example.com",
        subject: "Reminder",
        body: "Your discovery call is coming up in a couple of hours."
      } as FlowStep,
      { ...ready, trigger: { ...ready.trigger, from: "lead@example.com" } }
    );
    expect(email.ok && email.action.kind === "send_email" && email.action.body).toContain(
      "in about 80 minutes, at 10:30 AM"
    );
  });
});
