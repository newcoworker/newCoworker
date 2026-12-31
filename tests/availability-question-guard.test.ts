import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  availabilityQuestionRequestsMove,
  availabilityWindowIncludesSlot,
  customerTurnAsksAvailability,
  parseAvailabilityQuestionWindow,
  parseRequestedInstants,
  replyNeedsAvailabilityQuestionCheck
} from "../supabase/functions/_shared/availability_confirmation";
import { guardOutgoingTimeConfirmation } from "@/lib/calendar-tools/availability-guard";

const BIZ = "11111111-1111-4111-8111-111111111111";
const PHONE = "+16025550123";
const NOW = new Date("2026-12-23T20:40:00-07:00");
const ASK = "Thank you and I didn't see it in your schedule but you don't have anything available before Christmas?";
const HANDOFF = "James will follow up with you on the schedule.";
const LINK = "https://calendly.com/example/intro";
const RESCHEDULE = "https://calendly.com/reschedulings/example";

function deps(overrides: Record<string, unknown> = {}) {
  return {
    findSlots: vi.fn(async () => ({
      ok: true,
      data: {
        provider: "calendly",
        schedulingUrl: LINK,
        slots: [{ startIso: "2026-12-24T17:00:00.000Z" }]
      }
    })),
    nativeSlots: vi.fn(async () => ({ ok: true, slots: [], timezone: "America/Phoenix" })),
    businessTimezone: vi.fn(async () => "America/Phoenix"),
    schedulingLink: vi.fn(async () => ({ url: LINK })),
    notifyAvailabilityQuestion: vi.fn(async () => true),
    notifyTeam: vi.fn(async () => undefined),
    ...overrides
  };
}

async function run(
  overrides: Record<string, unknown> = {},
  depOverrides: Record<string, unknown> = {}
) {
  const injected = deps(depOverrides);
  const result = await guardOutgoingTimeConfirmation(
    {
      businessId: BIZ,
      reply: HANDOFF,
      customerText: "Anything available tomorrow?",
      now: NOW,
      timezone: "America/Phoenix",
      customerPhone: PHONE,
      leadLabel: "Example Lead",
      alertSinceIso: NOW.toISOString(),
      ...overrides
    } as never,
    injected as never
  );
  return { result, injected };
}

describe("availability question detection and windows", () => {
  it("recognizes the incident and ordinary availability asks", () => {
    expect(customerTurnAsksAvailability(ASK)).toBe(true);
    expect(customerTurnAsksAvailability("Do you have anything tomorrow?")).toBe(true);
    expect(customerTurnAsksAvailability("What times are open Friday?")).toBe(true);
    expect(customerTurnAsksAvailability("When is James available?")).toBe(true);
    expect(customerTurnAsksAvailability("Can I book something next week?")).toBe(true);
    expect(replyNeedsAvailabilityQuestionCheck(HANDOFF, ASK)).toBe(true);
    expect(replyNeedsAvailabilityQuestionCheck(`Book here: ${LINK}`, ASK)).toBe(false);
  });

  it("leaves non-availability messages alone", () => {
    expect(customerTurnAsksAvailability("Is this product available in stock?")).toBe(false);
    expect(customerTurnAsksAvailability("Thanks, that sounds good")).toBe(false);
    expect(customerTurnAsksAvailability("")).toBe(false);
    expect(replyNeedsAvailabilityQuestionCheck(HANDOFF, "What is the price?")).toBe(false);
    expect(replyNeedsAvailabilityQuestionCheck("Happy to help.", ASK)).toBe(false);
  });

  it("leaves before Christmas unverified in the final narrow rule", () => {
    expect(parseAvailabilityQuestionWindow(ASK, "America/Phoenix", NOW)).toMatchObject({
      status: "unverified",
      detail: "window_unclear",
      timezone: "America/Phoenix"
    });
  });

  it("parses only one clear date and leaves broader windows unverified", () => {
    for (const [text, label] of [
      ["Anything today?", "today"],
      ["Anything tomorrow?", "tomorrow"],
      ["Any openings Friday?", "on Friday"],
      ["Anything on December 29?", "on December 29"],
      ["Anything on 12/29?", "on December 29"]
    ] as const) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "ok",
        label
      });
    }
    for (const text of [
      "Anything tomorrow afternoon?",
      "Any openings Friday morning?",
      "Anything this weekend?",
      "Anything next weekend?",
      "Anything this week?",
      "Anything next week?",
      "Anything by 12/29?",
      "Anything after Christmas?",
      "Anything on Thanksgiving?",
      "Anything in the next few days?",
      "Any availability?"
    ]) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }
  });

  it("uses an explicit zone and fails unverified without one", () => {
    expect(
      parseAvailabilityQuestionWindow("Anything tomorrow PST?", null, NOW)
    ).toMatchObject({ status: "ok", timezone: "America/Los_Angeles" });
    expect(
      parseAvailabilityQuestionWindow("Anything tomorrow at 3pm PST?", null, NOW)
    ).toMatchObject({ status: "unverified", detail: "window_unclear" });
    expect(parseAvailabilityQuestionWindow("Anything tomorrow?", null, NOW)).toMatchObject({
      status: "unverified",
      detail: "timezone_unclear"
    });
    expect(
      parseAvailabilityQuestionWindow("Anything tomorrow at 3?", "America/Phoenix", NOW)
    ).toMatchObject({ status: "unverified", detail: "window_unclear" });
    expect(
      parseAvailabilityQuestionWindow("Anything before then?", "America/Phoenix", NOW)
    ).toMatchObject({ status: "unverified", detail: "window_unclear" });
  });

});

describe("availability question guard", () => {
  it("EN7 before Christmas sends the booking link only, with no calendar claim or alert", async () => {
    const { result, injected } = await run({ customerText: ASK });
    expect(result.availabilityQuestionOutcome).toBe("unverified");
    expect(result.reply).toContain(LINK);
    expect(result.reply.toLowerCase()).not.toContain("follow up");
    expect(result.reply.toLowerCase()).not.toContain("do not see an open");
    expect(injected.findSlots).not.toHaveBeenCalled();
    expect(injected.notifyAvailabilityQuestion).not.toHaveBeenCalled();
  });

  it("clear-date open slots send the link, no promise, no alert", async () => {
    const { result, injected } = await run();
    expect(result.availabilityQuestionOutcome).toBe("open");
    expect(result.reply).toContain(LINK);
    expect(result.reply.toLowerCase()).not.toContain("follow up");
    expect(injected.findSlots).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({
        earliest: "2026-12-24T07:00:00.000Z",
        latest: "2026-12-25T07:00:00.000Z",
        timezone: "America/Phoenix"
      })
    );
    expect(injected.notifyAvailabilityQuestion).not.toHaveBeenCalled();
  });

  it("no open slots sends owner reach-out and exactly one alert", async () => {
    const { result, injected } = await run(
      {},
      {
        findSlots: vi.fn(async () => ({
          ok: true,
          data: { provider: "calendly", schedulingUrl: LINK, slots: [] }
        }))
      }
    );
    expect(result.availabilityQuestionOutcome).toBe("none");
    expect(result.reply).toContain("owner will reach out");
    expect(result.availabilityQuestionAlertSent).toBe(true);
    expect(injected.notifyAvailabilityQuestion).toHaveBeenCalledTimes(1);
    expect(injected.notifyAvailabilityQuestion).toHaveBeenCalledWith(
      expect.objectContaining({
        leadLabel: "Example Lead",
        customerPhone: PHONE,
        windowLabel: "tomorrow"
      })
    );
  });

  it("lookup failure and no calendar never claim nothing is open", async () => {
    const failed = await run(
      {},
      { findSlots: vi.fn(async () => ({ ok: false, detail: "calendar_lookup_failed" })) }
    );
    expect(failed.result.availabilityQuestionOutcome).toBe("unverified");
    expect(failed.result.reply).toContain("can't confirm availability");
    expect(failed.result.reply).toContain(LINK);
    expect(failed.result.reply.toLowerCase()).not.toContain("do not see an open");

    const noCalendar = await run(
      {},
      {
        findSlots: vi.fn(async () => ({ ok: false, detail: "calendar_not_connected" })),
        nativeSlots: vi.fn(async () => ({ ok: false, detail: "native_unavailable" }))
      }
    );
    expect(noCalendar.result.availabilityQuestionOutcome).toBe("unverified");
    expect(noCalendar.result.reply).toContain(LINK);
  });

  it("native booking page slots can prove open and none inside its horizon", async () => {
    const open = await run(
      {},
      {
        findSlots: vi.fn(async () => ({ ok: false, detail: "calendar_not_connected" })),
        nativeSlots: vi.fn(async () => ({
          ok: true,
          timezone: "America/Phoenix",
          slots: [{ startIso: "2026-12-24T17:00:00.000Z" }]
        }))
      }
    );
    expect(open.result.availabilityQuestionOutcome).toBe("open");

    const none = await run(
      {},
      {
        findSlots: vi.fn(async () => ({ ok: false, detail: "calendar_not_connected" })),
        nativeSlots: vi.fn(async () => ({ ok: true, timezone: "America/Phoenix", slots: [] }))
      }
    );
    expect(none.result.availabilityQuestionOutcome).toBe("none");
  });

  it("unclear timezone is unverified with a link", async () => {
    const { result, injected } = await run(
      { timezone: null },
      { businessTimezone: vi.fn(async () => null) }
    );
    expect(result.availabilityQuestionOutcome).toBe("unverified");
    expect(result.reason).toContain("timezone_unclear");
    expect(result.reply).toContain(LINK);
    expect(injected.findSlots).not.toHaveBeenCalled();
  });

  it("model handoff without a check is forced through the calendar", async () => {
    const { result, injected } = await run({ reply: "Let me check and James will follow up." });
    expect(injected.findSlots).toHaveBeenCalledTimes(1);
    expect(result.reply).toContain(LINK);
  });

  it("non-availability and already-linked replies are unchanged", async () => {
    const nonAvail = await run({ customerText: "What is the price?", reply: HANDOFF });
    expect(nonAvail.result.reply).toBe(HANDOFF);
    expect(nonAvail.injected.findSlots).not.toHaveBeenCalled();

    const linked = await run({ reply: `You can book here: ${LINK}` });
    expect(linked.result.reply).toContain(LINK);
    expect(linked.injected.findSlots).not.toHaveBeenCalled();
  });

  it("blanket never-auto-reply instructions suppress, qualified rules do not", async () => {
    // Brian, Dec 30 2026: KYP's RULE ZERO stays exactly as James set
    // it; the booking-link behavior must not start replying there.
    for (const tenantInstructionText of [
      "Inbound texts get no AI reply. James answers them himself.",
      "RULE ZERO: inbound texts get no AI reply.",
      "Inbound texts never get an AI reply.",
      "No replies for inbound texts.",
      "Do not auto-reply to leads."
    ]) {
      const { result, injected } = await run({ tenantInstructionText });
      expect(result.suppressReply, tenantInstructionText).toBe(true);
      expect(result.reply, tenantInstructionText).toBe("");
      expect(result.availabilityQuestionOutcome, tenantInstructionText).toBe(
        "tenant_no_auto_reply"
      );
      expect(injected.findSlots, tenantInstructionText).not.toHaveBeenCalled();
    }
    // Even a model draft that already carries the booking link is
    // suppressed: the tenant said no auto-reply at all.
    const linked = await run({
      reply: `Book here: ${LINK}`,
      tenantInstructionText: "Inbound texts get no AI reply."
    });
    expect(linked.result.suppressReply).toBe(true);
    expect(linked.result.reply).toBe("");
    expect(linked.injected.findSlots).not.toHaveBeenCalled();
    // A negated booking-link instruction is not a mixed instruction:
    // the blanket ban still suppresses.
    const negatedLink = await run({
      tenantInstructionText: "Never send a booking link. Inbound texts get no AI reply."
    });
    expect(negatedLink.result.suppressReply).toBe(true);
    expect(negatedLink.injected.findSlots).not.toHaveBeenCalled();
    // Qualified rules never suppress: a time, topic, or condition
    // qualifier means the guard answers normally. The whole clause
    // must be the blanket ban, so any trailing condition (after
    // hours, weekends, existing clients, a topic) or a booking-link
    // instruction elsewhere in the instructions keeps the reply.
    for (const tenantInstructionText of [
      "After 9pm, do not reply to inbound texts unless the owner is away.",
      "Do not reply to inbound texts after 9pm.",
      "Do not reply to inbound texts about pricing.",
      "If customer texts are not clear, reply politely.",
      "Don't auto-reply after hours.",
      "Do not auto-reply to leads outside business hours.",
      "Do not auto-reply to leads on weekends.",
      "Don't reply to existing clients.",
      "Do not reply to inbound texts from existing clients.",
      "Inbound texts get no AI reply for pricing questions.",
      "Inbound texts get no AI reply. Always send the booking link to leads who ask about availability.",
      "Do not auto-reply to leads. Reply to availability questions with the booking link."
    ]) {
      const { result, injected } = await run({ tenantInstructionText });
      expect(result.suppressReply, tenantInstructionText).toBeUndefined();
      expect(result.availabilityQuestionOutcome, tenantInstructionText).toBe("open");
      expect(result.reply, tenantInstructionText).toContain(LINK);
      expect(injected.findSlots, tenantInstructionText).toHaveBeenCalledTimes(1);
    }
  });

  it("reschedule context prefers the per-booking link", async () => {
    const { result } = await run({
      customerText: `I need to reschedule. ${ASK}`,
      rescheduleUrl: RESCHEDULE
    });
    expect(result.reply).toContain(RESCHEDULE);
    expect(result.reply).not.toContain(LINK);
  });

  it("explicit tenant link preference wins over the provider link", async () => {
    const tenantLink = "https://calendly.com/example/preferred";
    const { result } = await run({
      tenantInstructionText: `Always send this booking link: ${tenantLink}`
    });
    expect(result.reply).toContain(tenantLink);
  });

  it("specific times are named only from returned slots when no link exists", async () => {
    const { result } = await run(
      {},
      {
        findSlots: vi.fn(async () => ({
          ok: true,
          data: { provider: "google", slots: [{ startIso: "2026-12-24T17:00:00.000Z" }] }
        })),
        schedulingLink: vi.fn(async () => null)
      }
    );
    expect(result.reply).toContain("Dec 24");
    expect(result.reply).toContain("10:00 AM");
    expect(result.reply).not.toContain("Dec 23");
  });
});

describe("sms worker wiring", () => {
  const worker = readFileSync(
    join(__dirname, "..", "supabase/functions/sms-inbound-worker/index.ts"),
    "utf8"
  );

  it("configured no-reply branches run before the guard", () => {
    expect(worker.indexOf("if (job.suppress_reply) {")).toBeLessThan(
      worker.indexOf("const guardedReply = await guardSmsReply")
    );
    expect(worker.indexOf("sms_reply_mode")).toBeLessThan(
      worker.indexOf("const guardedReply = await guardSmsReply")
    );
  });

  it("handled availability questions suppress reasoning escalation", () => {
    expect(worker).toContain("!availabilityQuestionHandled");
    expect(worker).toContain("tenant_no_auto_reply_availability_question");
    expect(worker).toContain("tenantInstructionsForbidAutoReply");
    expect(worker).toContain("replyNeedsAvailabilityQuestionCheck(reply, userText)");
  });
});

describe("availability question edge cases", () => {
  it("leaves holidays and segments unverified and parses explicit clear dates", () => {
    for (const text of [
      "Anything on 12/29/26?",
      "Anything on 29 December 2026?",
      "Anything next Wednesday?"
    ]) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW).status, text).toBe("ok");
    }
    for (const text of [
      "Anything before Christmas Eve?",
      "Anything on New Year's Eve?",
      "Anything on New Years Day?",
      "Anything on Halloween?",
      "Anything on Independence Day?",
      "Anything on Valentines Day?",
      "Anything before Thanksgiving?",
      "Anything on December 29, 2026 morning?",
      "Anything on February 30?",
      "Anything the day after tomorrow evening?",
      "Anything tonight?",
      "Anything this evening?"
    ]) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }
    expect(
      parseAvailabilityQuestionWindow("Anything on December 20, 2026?", "America/Phoenix", NOW)
    ).toMatchObject({ status: "unverified", detail: "window_past" });
    expect(
      parseAvailabilityQuestionWindow("Anything today at 9am?", "America/Phoenix", NOW)
    ).toMatchObject({ status: "unverified", detail: "window_unclear" });
    expect(
      parseAvailabilityQuestionWindow("Anything this morning?", "America/Phoenix", NOW)
    ).toMatchObject({ status: "unverified", detail: "window_unclear" });
  });

  it("leaves weekend and week windows unverified on any day", () => {
    const sunday = new Date("2026-12-27T12:00:00-07:00");
    const saturday = new Date("2026-12-26T12:00:00-07:00");
    for (const [text, now] of [
      ["Anything this weekend?", sunday],
      ["Anything next weekend?", saturday],
      ["Anything this week?", sunday],
      ["Anything next week?", sunday]
    ] as const) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", now), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }
  });

  it("link-only, business-hours, thrown, and native-thrown reads are unverified", async () => {
    for (const detail of ["setmore_link_only", "business_hours_only"]) {
      const { result } = await run(
        {},
        { findSlots: vi.fn(async () => ({ ok: true, detail, data: { bookingLink: LINK } })) }
      );
      expect(result.availabilityQuestionOutcome).toBe("unverified");
      expect(result.reply).toContain(LINK);
    }
    const thrown = await run(
      {},
      { findSlots: vi.fn(async () => { throw new Error("down"); }) }
    );
    expect(thrown.result.reason).toContain("lookup_threw");
    const nativeThrown = await run(
      {},
      {
        findSlots: vi.fn(async () => ({ ok: false, detail: "calendar_not_connected" })),
        nativeSlots: vi.fn(async () => { throw new Error("down"); })
      }
    );
    expect(nativeThrown.result.reason).toContain("native_lookup_threw");
  });

  it("native-horizon empty reads never claim none", async () => {
    const native = await run(
      { customerText: "Anything on January 29?" },
      {
        findSlots: vi.fn(async () => ({ ok: false, detail: "calendar_not_connected" })),
        nativeSlots: vi.fn(async () => ({ ok: true, slots: [] }))
      }
    );
    expect(native.result.availabilityQuestionOutcome).toBe("unverified");
  });

  it("falls back to a tenant named link and survives link and alert failures", async () => {
    const tenantLink = "https://calendly.com/example/named";
    const named = await run(
      { tenantInstructionText: `Booking link: ${tenantLink}` },
      {
        findSlots: vi.fn(async () => ({ ok: false, detail: "lookup_failed" })),
        schedulingLink: vi.fn(async () => { throw new Error("down"); })
      }
    );
    expect(named.result.reply).toContain(tenantLink);

    const noLink = await run(
      {},
      {
        findSlots: vi.fn(async () => ({ ok: false, detail: "lookup_failed" })),
        schedulingLink: vi.fn(async () => null)
      }
    );
    expect(noLink.result.reply).toContain("do not have a booking link");

    const alertFailed = await run(
      {},
      {
        findSlots: vi.fn(async () => ({ ok: true, data: { slots: [] } })),
        notifyAvailabilityQuestion: vi.fn(async () => { throw new Error("down"); })
      }
    );
    expect(alertFailed.result.availabilityQuestionOutcome).toBe("none");
    expect(alertFailed.result.availabilityQuestionAlertSent).toBe(false);
  });

  it("business timezone load failure is unverified, and slots sort", async () => {
    const noZone = await run(
      { timezone: null },
      { businessTimezone: vi.fn(async () => { throw new Error("down"); }) }
    );
    expect(noZone.result.reason).toContain("timezone_unclear");

    const sorted = await run(
      {},
      {
        findSlots: vi.fn(async () => ({
          ok: true,
          data: {
            slots: [
              { startIso: "2026-12-24T19:00:00.000Z" },
              { startIso: "2026-12-24T17:00:00.000Z" },
              { startIso: "not-a-date" }
            ]
          }
        })),
        schedulingLink: vi.fn(async () => null)
      }
    );
    expect(sorted.result.reply.indexOf("10:00 AM")).toBeLessThan(sorted.result.reply.indexOf("12:00 PM"));
  });
});

describe("availability question branch coverage", () => {
  it("generic booking links count and tenant link parsing ignores noise", async () => {
    expect(
      replyNeedsAvailabilityQuestionCheck(
        "James will follow up, or book here: https://example.com/schedule",
        ASK
      )
    ).toBe(false);
    const tenantLink = "https://calendly.com/example/named";
    const { result } = await run(
      {
        tenantInstructionText: [
          "Website: https://example.com/about",
          `Booking link: ${tenantLink}`,
          `Again: ${tenantLink}`
        ].join("\n")
      },
      {
        findSlots: vi.fn(async () => ({ ok: false })),
        schedulingLink: vi.fn(async () => { throw "down"; })
      }
    );
    expect(result.reply).toContain(tenantLink);
  });

  it("default clock, native detail, and non-Error alert failure", async () => {
    const future = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: HANDOFF,
        customerText: "Anything on January 1, 2099?",
        timezone: "America/Phoenix",
        customerPhone: PHONE
      },
      deps({
        findSlots: vi.fn(async () => ({
          ok: true,
          data: { schedulingUrl: LINK, slots: [{ startIso: "2099-01-01T17:00:00.000Z" }] }
        }))
      }) as never
    );
    expect(future.availabilityQuestionOutcome).toBe("open");

    const native = await run(
      {},
      {
        findSlots: vi.fn(async () => ({ ok: false, detail: "calendar_not_connected" })),
        nativeSlots: vi.fn(async () => ({ ok: false }))
      }
    );
    expect(native.result.reason).toContain("native_unavailable");

    const alert = await run(
      {},
      {
        findSlots: vi.fn(async () => ({ ok: true, data: { slots: [] } })),
        notifyAvailabilityQuestion: vi.fn(async () => { throw "down"; })
      }
    );
    expect(alert.result.availabilityQuestionAlertSent).toBe(false);
  });

  it("default timezone and scheduling link dependencies fail unverified", async () => {
    const result = await guardOutgoingTimeConfirmation(
      {
        businessId: BIZ,
        reply: HANDOFF,
        customerText: ASK,
        now: NOW,
        customerPhone: PHONE
      },
      {
        findSlots: vi.fn(async () => ({ ok: false, detail: "lookup_failed" }))
      } as never
    );
    expect(result.availabilityQuestionOutcome).toBe("unverified");
  });

  it("leaves Monday weekend, week, and Thanksgiving asks unverified", () => {
    const monday = new Date("2026-12-28T12:00:00-07:00");
    for (const text of ["Anything this weekend?", "Anything this week?"]) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", monday), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }
    expect(parseAvailabilityQuestionWindow("Anything on Thanksgiving?", "America/Phoenix", NOW)).toMatchObject({
      status: "unverified",
      detail: "window_unclear"
    });
  });
});

describe("availability question final branches", () => {
  it("handoff with a known booking link does not trigger", () => {
    expect(replyNeedsAvailabilityQuestionCheck(`James will follow up. Book here: ${LINK}`, ASK)).toBe(false);
  });

  it("handoff with only a non-booking link still triggers", () => {
    expect(
      replyNeedsAvailabilityQuestionCheck(
        "James will follow up. See https://example.com/about for details.",
        ASK
      )
    ).toBe(true);
    expect(
      replyNeedsAvailabilityQuestionCheck(
        "James will follow up. See https://example.com/about or https://example.com/reschedule",
        ASK
      )
    ).toBe(false);
  });

  it("before Thanksgiving in October stays unverified", () => {
    const october = new Date("2026-10-01T12:00:00-07:00");
    expect(
      parseAvailabilityQuestionWindow("Anything before Thanksgiving?", "America/Phoenix", october)
    ).toMatchObject({ status: "unverified", detail: "window_unclear" });
  });
});

describe("PR #2590 review fixes", () => {
  it("on a date starts at that day, so earlier slots do not count", async () => {
    const window = parseAvailabilityQuestionWindow(
      "Anything on December 29?",
      "America/Phoenix",
      NOW
    );
    expect(window).toMatchObject({ status: "ok", label: "on December 29" });
    if (window.status === "ok") {
      expect(new Date(window.earliestMs).toISOString()).toBe("2026-12-29T07:00:00.000Z");
      expect(new Date(window.latestMs).toISOString()).toBe("2026-12-30T07:00:00.000Z");
    }
    const earlierOnly = await run(
      { customerText: "Anything on December 29?" },
      {
        findSlots: vi.fn(async () => ({
          ok: true,
          data: { schedulingUrl: LINK, slots: [{ startIso: "2026-12-24T17:00:00.000Z" }] }
        }))
      }
    );
    expect(earlierOnly.result.availabilityQuestionOutcome).toBe("none");
    const onDate = await run(
      { customerText: "Anything on December 29?" },
      {
        findSlots: vi.fn(async () => ({
          ok: true,
          data: { schedulingUrl: LINK, slots: [{ startIso: "2026-12-29T17:00:00.000Z" }] }
        }))
      }
    );
    expect(onDate.result.availabilityQuestionOutcome).toBe("open");
  });

  it("relation and holiday asks stay unverified; one weekday stays clear", () => {
    for (const text of [
      "Anything before next Christmas?",
      "Anything before this Friday?",
      "Anything after next Friday?",
      "Anything on Christmas?",
      "Anything until Friday?",
      "Anything by Friday?",
      "Anything around Friday?"
    ]) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }
    expect(
      parseAvailabilityQuestionWindow("Anything on Friday?", "America/Phoenix", NOW)
    ).toMatchObject({ status: "ok", label: "on Friday" });
  });

  it("clock bounds and exact clocks stay unverified, never a checked window", () => {
    for (const text of [
      "Anything this week after 3pm?",
      "Anything tomorrow before 3pm?",
      "Anything Friday after 3pm?",
      "Anything this weekend before 12:30pm?",
      "Anything tomorrow afternoon before 3pm?",
      "Anything tomorrow morning after 10am?",
      "Anything tomorrow after 15:00?",
      "Anything tomorrow before 12:30am?",
      "Anything on December 29 after 3pm?",
      "Anything before Christmas after 3pm?",
      "Anything tomorrow at 3pm?",
      "Anything this week after 3?",
      "Anything after 3 tomorrow?",
      "Anything after 3 this week?",
      "Anything tomorrow after 3 o'clock?",
      "Anything before 3 tomorrow?",
      "Anything after 3:30 tomorrow?",
      "Anything after 3 on Friday?",
      "Anything after 3 Friday?",
      "Anything after 3 next week?",
      "Anything after 3 in the afternoon?",
      "Anything after 3 at night?",
      "Anything after 3 December 29?",
      "Anything after 3 12/29?",
      "Anything tomorrow morning after 5pm?",
      "Anything on December 20, 2026 after 3pm?",
      "Anything tomorrow after 13pm?",
      "Anything tomorrow after 15 people?",
      "Anything tomorrow after 3 kids get home?"
    ]) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }
    const clear = parseAvailabilityQuestionWindow(
      "Anything tomorrow?",
      "America/Phoenix",
      NOW
    );
    expect(clear).toMatchObject({ status: "ok", label: "tomorrow" });
    if (clear.status === "ok") {
      expect(availabilityWindowIncludesSlot(clear, clear.earliestMs)).toBe(true);
      expect(availabilityWindowIncludesSlot(clear, clear.latestMs)).toBe(false);
      expect(availabilityWindowIncludesSlot(clear, Number.NaN)).toBe(false);
    }
  });

  it("guard sends the booking link for a clock ask and never alerts", async () => {
    for (const customerText of [
      "Anything this week after 3pm?",
      "Anything tomorrow before 3pm?",
      "Anything tomorrow at 3pm?"
    ]) {
      const { result, injected } = await run({ customerText });
      expect(result.availabilityQuestionOutcome, customerText).toBe("unverified");
      expect(result.reply, customerText).toContain(LINK);
      expect(result.reply.toLowerCase(), customerText).not.toContain("do not see an open");
      expect(injected.findSlots, customerText).not.toHaveBeenCalled();
      expect(injected.notifyAvailabilityQuestion, customerText).not.toHaveBeenCalled();
    }
  });

  it("owner audience is never availability-question guarded; lead still is", async () => {
    const owner = await run({ audience: "owner" });
    expect(owner.result.reply).toBe(HANDOFF);
    expect(owner.result.availabilityQuestionOutcome).toBeUndefined();
    expect(owner.injected.findSlots).not.toHaveBeenCalled();
    expect(owner.injected.notifyAvailabilityQuestion).not.toHaveBeenCalled();
    const lead = await run({ audience: "lead" });
    expect(lead.result.availabilityQuestionOutcome).toBe("open");
    expect(lead.injected.findSlots).toHaveBeenCalledTimes(1);
  });

  it("move link decision reads the latest turn only", async () => {
    expect(
      availabilityQuestionRequestsMove(
        "I need to reschedule my appointment\nAnything available tomorrow?"
      )
    ).toBe(false);
    expect(
      availabilityQuestionRequestsMove(
        "Anything available tomorrow?\nI am rescheduling, anything open Friday?"
      )
    ).toBe(true);
    expect(availabilityQuestionRequestsMove("Can I move my appointment?")).toBe(true);
    expect(availabilityQuestionRequestsMove("Anything available tomorrow?")).toBe(false);
    // The shared matcher covers the guard's move wording, so the SMS
    // fallback picks the reschedule link for the same asks (Bugbot,
    // PR #2590).
    for (const text of [
      "I can't make my appointment, anything open tomorrow?",
      "I cannot make the appointment, anything open tomorrow?",
      "Can we push my appointment? Anything open tomorrow?",
      "Can we push it? Anything open tomorrow?",
      "Can we bump my appointment? Anything open tomorrow?",
      "I need a different time, anything open tomorrow?",
      "Something came up, anything open tomorrow?",
      "I need to cancel my appointment, anything open tomorrow?",
      "I can't do Friday, anything open tomorrow?"
    ]) {
      expect(availabilityQuestionRequestsMove(text), text).toBe(true);
    }
    for (const text of [
      "I can't make the payment for my appointment, anything open tomorrow?",
      "I can't make it work, anything open tomorrow?",
      "I need to cancel my subscription, anything open tomorrow?"
    ]) {
      expect(availabilityQuestionRequestsMove(text), text).toBe(false);
    }
    for (const customerText of [
      "I can't make my appointment, anything available before Christmas?",
      "Can we push my appointment? Anything available before Christmas?"
    ]) {
      const moveAsk = await run({ customerText, rescheduleUrl: RESCHEDULE });
      expect(moveAsk.result.reply, customerText).toContain(RESCHEDULE);
      expect(moveAsk.result.reply, customerText).not.toContain(LINK);
    }

    const newBooking = await run({
      customerText:
        "I need to reschedule my appointment\nAnything available before Christmas?",
      rescheduleUrl: RESCHEDULE
    });
    expect(newBooking.result.reply).toContain(LINK);
    expect(newBooking.result.reply).not.toContain(RESCHEDULE);

    const move = await run({
      customerText:
        "Anything available before Christmas?\nI need to reschedule, anything available before Christmas?",
      rescheduleUrl: RESCHEDULE
    });
    expect(move.result.reply).toContain(RESCHEDULE);
    expect(move.result.reply).not.toContain(LINK);
  });

  it("no booking link: move ask ends on reschedule link, new booking does not", async () => {
    const noBookingLink = {
      findSlots: vi.fn(async () => ({ ok: false, detail: "lookup_failed" })),
      schedulingLink: vi.fn(async () => null)
    };
    const move = await run(
      {
        customerText: "I need to reschedule, anything available before Christmas?",
        rescheduleUrl: RESCHEDULE
      },
      noBookingLink
    );
    expect(move.result.reply).toContain(RESCHEDULE);
    const newBooking = await run({ rescheduleUrl: RESCHEDULE }, noBookingLink);
    expect(newBooking.result.reply).not.toContain(RESCHEDULE);
    expect(newBooking.result.reply).toContain("do not have a booking link");
    const moveNoLink = await run(
      { customerText: "I need to reschedule, anything available before Christmas?" },
      noBookingLink
    );
    expect(moveNoLink.result.reply).toContain("do not have a booking link");
  });
});

describe("PR #2590 round: bare bounds and anything", () => {
  it("a bare hour bound is never dropped for a temporal phrase", () => {
    for (const text of [
      "Anything after 3 the day after tomorrow?",
      "Anything after 3 before Christmas?",
      "Anything after 3 by December 29?",
      "Anything by 3 on December 29?",
      "Anything after 3 Christmas?",
      "Anything before 3 Thanksgiving?",
      "Anything after 3 later today?",
      "Anything after 3 noon?",
      "Anything before 3 noon tomorrow?",
      "Anything by 3 tomorrow?",
      "Anything at 3 before Christmas?",
      "Anything around 3 on December 29?",
      "Anything around 3 tomorrow?",
      "Anything tomorrow after 4pm, before 3 the day after tomorrow?",
      "Anything tomorrow 3:30?"
    ]) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }
  });

  it("a relation before a quantity still leaves the window unverified", () => {
    for (const text of [
      "Anything tomorrow after 3 people?",
      "Anything tomorrow after 3 minutes?",
      "Anything tomorrow after 3 guests?",
      "Anything tomorrow after 3 dollars?",
      "Anything tomorrow after 3%?",
      "Anything tomorrow after 3.5 hours?",
      "Anything tomorrow by 3 minutes?",
      "Anything tomorrow after 3 people, after 4pm?"
    ]) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }
    expect(
      parseAvailabilityQuestionWindow(
        "Anything tomorrow after 3pm before 5pm?",
        "America/Phoenix",
        NOW
      )
    ).toMatchObject({ status: "unverified", detail: "window_unclear" });
    expect(
      parseAvailabilityQuestionWindow("Anything before Christmas at 3pm?", "America/Phoenix", NOW)
    ).toMatchObject({ status: "unverified", detail: "window_unclear" });
  });

  it("anything needs a real date/time or booking term", () => {
    for (const text of [
      "Can you do anything on the pricing?",
      "Is there anything by the pool?",
      "Anything on the menu?",
      "Anything before lunch?",
      "Anything after dinner?"
    ]) {
      expect(customerTurnAsksAvailability(text), text).toBe(false);
    }
    for (const text of [
      "Anything open tomorrow?",
      "Anything available?",
      "Anything open?",
      "Do you have anything tomorrow?",
      "Anything before Christmas?",
      "Anything on Friday?",
      "Anything by Friday?",
      "Anything after 3pm?",
      "Anything in the morning?",
      "Anything this weekend?",
      "Do you have anything at 3?",
      "Anything with a slot?",
      "Anything to book?",
      "Anything on the schedule?",
      "Any appointment time, anything?"
    ]) {
      expect(customerTurnAsksAvailability(text), text).toBe(true);
    }
  });

});

describe("PR #2590 round 4: fail-safe clock parsing", () => {
  it("an open-ended clock bound with no day stays unverified", () => {
    for (const text of ["Anything after 3pm?", "Anything before 3pm?"]) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }
  });

  it("an explicit HH:MM before a count noun is still a clock", () => {
    for (const text of ["the 3:30 appointment", "2:30 call", "10:00 session"]) {
      expect(parseRequestedInstants(text, "America/Phoenix", NOW).ambiguous, text).toBe(true);
    }
    expect(
      parseRequestedInstants("the 3:30pm appointment", "America/Phoenix", NOW).instants
    ).toHaveLength(1);
    expect(parseRequestedInstants("3 appointments", "America/Phoenix", NOW)).toMatchObject({
      ambiguous: false,
      instants: []
    });
  });

  it("anything beside a bare or HH:MM clock bound is an availability ask", () => {
    for (const text of [
      "Anything after 3?",
      "Anything after 3:30?",
      "Anything before 3?",
      "Anything by 3?",
      "Anything at 3:30?",
      "Anything 3-5pm?"
    ]) {
      expect(customerTurnAsksAvailability(text), text).toBe(true);
    }
    expect(customerTurnAsksAvailability("Can you do anything on the pricing?")).toBe(false);
  });

  it("a clock range is unverified, never a dropped start hour", () => {
    for (const text of [
      "Anything at 3-5pm?",
      "Anything after 3-5pm?",
      "Anything tomorrow 3-5pm?",
      "Anything 9am-5pm?"
    ]) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }
  });

});

describe("PR #2590 round 5: structural simplification", () => {
  it("a greeting is not the asked segment", () => {
    for (const greeting of ["Good morning", "Good afternoon", "Good evening"]) {
      expect(
        parseAvailabilityQuestionWindow(
          `${greeting}! Do you have anything tomorrow?`,
          "America/Phoenix",
          NOW
        ),
        greeting
      ).toMatchObject({ status: "ok", label: "tomorrow" });
      expect(customerTurnAsksAvailability(`${greeting}! Anything?`), greeting).toBe(false);
    }
    for (const text of [
      "Good morning! Anything tomorrow afternoon?",
      "Anything tomorrow morning?"
    ]) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }
  });

  it("quantity phrases are not availability asks", () => {
    for (const text of [
      "Anything after 3 people?",
      "Anything after 3 minutes?",
      "Anything at 3 people?",
      "Anything after 3-5 people?",
      "Anything 3-5 people?"
    ]) {
      expect(customerTurnAsksAvailability(text), text).toBe(false);
      expect(replyNeedsAvailabilityQuestionCheck(HANDOFF, text), text).toBe(false);
    }
    for (const text of [
      "Anything after 3?",
      "Anything after 3:30?",
      "Anything after 3:30 people?",
      "Anything after 3pm?"
    ]) {
      expect(customerTurnAsksAvailability(text), text).toBe(true);
    }
    expect(
      parseAvailabilityQuestionWindow("Anything tomorrow 3-5 people?", "America/Phoenix", NOW)
    ).toMatchObject({ status: "ok", label: "tomorrow" });
  });

  it("an impossible open-ended bound is unverified, never none", async () => {
    for (const text of [
      "Anything before 12am?",
      "Anything after 11:59pm?",
      "Anything tomorrow before 12am?",
      "Anything tomorrow after 11:59pm?"
    ]) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }
    for (const text of ["Anything after 11:58pm?", "Anything before 12:01am?"]) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }
    const { result, injected } = await run({ customerText: "Anything before 12am?" });
    expect(result.availabilityQuestionOutcome).toBe("unverified");
    expect(result.reply).toContain("can't confirm availability");
    expect(result.reply).toContain(LINK);
    expect(result.reply.toLowerCase()).not.toContain("do not see an open");
    expect(injected.findSlots).not.toHaveBeenCalled();
    expect(injected.notifyAvailabilityQuestion).not.toHaveBeenCalled();
  });

  it("24-hour and dash clock ranges are unverified", () => {
    for (const text of [
      "Anything after 15:00-16:00?",
      "Anything tomorrow 15:00-16:00?",
      "Anything tomorrow 15:00 to 16:00?",
      "Anything tomorrow 3 to 5pm?",
      "Anything tomorrow 3\u20135pm?",
      "Anything tomorrow 3\u20145pm?",
      "Anything tomorrow 15:00\u201316:00?",
      "Anything after 3-5?"
    ]) {
      expect(customerTurnAsksAvailability(text), text).toBe(true);
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }
  });

  it("two bounds, two exact clocks, and a repeated bound are unverified", () => {
    for (const text of [
      "Anything tomorrow after 3pm before 5pm?",
      "Anything tomorrow after 3pm after 5pm?",
      "Anything tomorrow after 3pm before 3pm?",
      "Anything tomorrow at 3pm or 5pm?"
    ]) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }
    expect(
      parseAvailabilityQuestionWindow(
        "Anything tomorrow after 3pm, after 3pm?",
        "America/Phoenix",
        NOW
      )
    ).toMatchObject({ status: "unverified", detail: "window_unclear" });
  });

  it("an exact clock outside a resolved day cue is unverified", () => {
    for (const text of [
      "Anything before Christmas at 3pm?",
      "Anything on December 29 at 3pm?",
      "Anything this week at 3pm?",
      "Anything this weekend at 3pm?",
      "Anything weekend at 3pm?",
      "Anything before Friday at 3pm?",
      "Anything before Christmas at 3?"
    ]) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }
    for (const text of ["Anything tomorrow at 3pm?", "Anything Friday at 3pm?"]) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }
  });

  it("open-ended after/before clock sends the link without a calendar claim", async () => {
    for (const customerText of ["Anything after 3pm?", "Anything before 3pm?"]) {
      const { result, injected } = await run({ customerText });
      expect(result.availabilityQuestionOutcome, customerText).toBe("unverified");
      expect(result.reply, customerText).toContain(LINK);
      expect(injected.findSlots, customerText).not.toHaveBeenCalled();
      expect(injected.notifyAvailabilityQuestion, customerText).not.toHaveBeenCalled();
    }
  });

  it("an explicit HH:MM before a count noun is still a clock", () => {
    for (const text of ["the 3:30 appointment", "2:30 call", "10:00 session"]) {
      expect(parseRequestedInstants(text, "America/Phoenix", NOW).ambiguous, text).toBe(true);
    }
    expect(
      parseRequestedInstants("the 3:30pm appointment", "America/Phoenix", NOW).instants
    ).toHaveLength(1);
  });
});

describe("PR #2590 round 6: greeting context and non-time ranges", () => {
  it("a greeting supplies context for an explicit ask, not a segment", () => {
    for (const greeting of ["Good morning", "Good afternoon", "Good evening"]) {
      for (const ask of ["any openings?", "what times are open?"]) {
        const text = `${greeting}, ${ask}`;
        expect(customerTurnAsksAvailability(text), text).toBe(true);
        expect(replyNeedsAvailabilityQuestionCheck(HANDOFF, text), text).toBe(true);
      }
      // The greeting alone still does not make "anything" an ask, and
      // it never narrows the window to that time of day.
      expect(customerTurnAsksAvailability(`${greeting}! Anything?`), greeting).toBe(false);
      expect(
        parseAvailabilityQuestionWindow(`${greeting}, any openings tomorrow?`, "America/Phoenix", NOW),
        greeting
      ).toMatchObject({ status: "ok", label: "tomorrow" });
      expect(
        parseAvailabilityQuestionWindow(`${greeting}, any openings?`, "America/Phoenix", NOW),
        greeting
      ).toMatchObject({ status: "unverified", detail: "window_unclear" });
    }
    expect(customerTurnAsksAvailability("Any openings?")).toBe(true);
    expect(customerTurnAsksAvailability("What times are open?")).toBe(true);
  });

  it("a non-time dash range keeps the clear day window", async () => {
    for (const text of [
      "Anything tomorrow for 4-6 people?",
      "Anything tomorrow for 2-3 kids?",
      "Anything tomorrow, party of 4-6?",
      "Anything tomorrow for 4-6?",
      "Anything tomorrow 3-5?",
      "Anything tomorrow between 2-3 kids?",
      "Anything tomorrow from 2 to 3 kids?",
      "Anything tomorrow for 4\u20136?"
    ]) {
      expect(customerTurnAsksAvailability(text), text).toBe(true);
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "ok",
        label: "tomorrow"
      });
    }
    const { result, injected } = await run({
      customerText: "Anything tomorrow for 4-6 people?"
    });
    expect(result.availabilityQuestionOutcome).toBe("open");
    expect(injected.findSlots).toHaveBeenCalled();
  });

  it("a time-looking dash range stays unverified, never none", async () => {
    for (const text of [
      "Anything tomorrow at 3-5?",
      "Anything tomorrow from 3-5?",
      "Anything tomorrow between 3-5?",
      "Anything tomorrow from 3 to 5?",
      "Anything tomorrow between 3 and 5?",
      "Anything tomorrow 3-5pm?",
      "Anything tomorrow 3pm-5?",
      "Anything tomorrow 15:00-16:00?",
      "Anything tomorrow 3:00-5:00?"
    ]) {
      expect(customerTurnAsksAvailability(text), text).toBe(true);
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }
    const { result, injected } = await run({
      customerText: "Anything tomorrow between 3-5?"
    });
    expect(result.availabilityQuestionOutcome).toBe("unverified");
    expect(result.reply).toContain("can't confirm availability");
    expect(result.reply.toLowerCase()).not.toContain("do not see an open");
    expect(injected.findSlots).not.toHaveBeenCalled();
  });
});

describe("PR #2590 round 7: greeting, relation ranges, by/around bounds", () => {
  it("a greeting word is never the time window for an availability ask", () => {
    for (const greeting of ["Good morning", "Good afternoon", "Good evening"]) {
      const talk = `${greeting}, are you available to talk?`;
      expect(customerTurnAsksAvailability(talk), talk).toBe(false);
      expect(replyNeedsAvailabilityQuestionCheck(HANDOFF, talk), talk).toBe(false);
      // The explicit ask still counts beside a greeting, and a real
      // segment word in the ask itself still names the window.
      expect(customerTurnAsksAvailability(`${greeting}, any openings?`), greeting).toBe(true);
    }
    expect(customerTurnAsksAvailability("Good morning, anything open tomorrow morning?")).toBe(
      true
    );
    expect(
      parseAvailabilityQuestionWindow(
        "Good morning, anything open tomorrow morning?",
        "America/Phoenix",
        NOW
      )
    ).toMatchObject({ status: "unverified", detail: "window_unclear" });
  });

  it("a bare range after until, during, or through stays unverified", async () => {
    for (const text of [
      "Anything tomorrow until 3-5?",
      "Anything tomorrow during 3-5?",
      "Anything tomorrow through 3-5?",
      "Anything tomorrow until 3 to 5?",
      "Anything tomorrow during 3 and 5?"
    ]) {
      expect(customerTurnAsksAvailability(text), text).toBe(true);
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }
    // Quantity ranges keep the clear day window unless a relation
    // word makes the ask unclear in the final narrow rule.
    for (const text of [
      "Anything tomorrow, party of 4-6?",
      "Anything tomorrow for 2-3 kids?",
      "Anything tomorrow between 2-3 kids?"
    ]) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "ok",
        label: "tomorrow"
      });
    }
    expect(
      parseAvailabilityQuestionWindow(
        "Anything tomorrow until 2-3 kids?",
        "America/Phoenix",
        NOW
      )
    ).toMatchObject({ status: "unverified", detail: "window_unclear" });
    const { result, injected } = await run({ customerText: "Anything tomorrow until 3-5?" });
    expect(result.availabilityQuestionOutcome).toBe("unverified");
    expect(result.reply.toLowerCase()).not.toContain("do not see an open");
    expect(injected.findSlots).not.toHaveBeenCalled();
    expect(injected.notifyAvailabilityQuestion).not.toHaveBeenCalled();
  });

  it("by a clock stays unverified and sends the booking link", async () => {
    expect(
      parseAvailabilityQuestionWindow("Anything tomorrow by 3pm?", "America/Phoenix", NOW)
    ).toMatchObject({ status: "unverified", detail: "window_unclear" });
    const { result, injected } = await run({ customerText: "Anything tomorrow by 3pm?" });
    expect(result.availabilityQuestionOutcome).toBe("unverified");
    expect(result.reply).toContain(LINK);
    expect(injected.findSlots).not.toHaveBeenCalled();
    expect(injected.notifyAvailabilityQuestion).not.toHaveBeenCalled();
  });

  it("around a clock stays unverified, never none", async () => {
    for (const text of ["Anything tomorrow around 3pm?", "Anything around 3pm?"]) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }
    const { result, injected } = await run({ customerText: "Anything tomorrow around 3pm?" });
    expect(result.availabilityQuestionOutcome).toBe("unverified");
    expect(result.reply).toContain("can't confirm availability");
    expect(result.reply.toLowerCase()).not.toContain("do not see an open");
    expect(injected.findSlots).not.toHaveBeenCalled();
    expect(injected.notifyAvailabilityQuestion).not.toHaveBeenCalled();
  });
});

describe("PR #2590 round 8: multiple distinct day cues", () => {
  it("does not pick one day when the ask names more than one", async () => {
    for (const text of [
      "Anything Friday or Saturday?",
      "Anything today or tomorrow?",
      "Anything this weekend or next week?",
      "Anything next weekend or this week?",
      "Anything this weekend or Monday?",
      "Anything next Friday or Friday?",
      "Anything the day after tomorrow or tomorrow?",
      "Anything tonight or tomorrow?"
    ]) {
      expect(customerTurnAsksAvailability(text), text).toBe(true);
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }

    const { result, injected } = await run({
      customerText: "Anything Friday or Saturday?"
    });
    expect(result.availabilityQuestionOutcome).toBe("unverified");
    expect(result.reply).toContain("can't confirm availability");
    expect(result.reply.toLowerCase()).not.toContain("do not see an open");
    expect(injected.findSlots).not.toHaveBeenCalled();
    expect(injected.notifyAvailabilityQuestion).not.toHaveBeenCalled();
  });

  it("keeps a single distinct day cue as a clear window", () => {
    for (const [text, label] of [
      ["Anything Friday?", "on Friday"],
      ["Anything tomorrow?", "tomorrow"],
      ["Anything on December 29?", "on December 29"]
    ] as const) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "ok",
        label
      });
    }
  });
});

describe("PR #2590 round 9: standalone availability and non-time objects", () => {
  it("counts a standalone business-time availability ask", () => {
    for (const text of [
      "Good morning, any availability?",
      "Hi, what is your availability?",
      "What's your availability?",
      "Any availability?",
      "Are you available?",
      "When are you available?",
      "Any openings?",
      "Any slots?",
      "Any appointments?",
      "Do you have any appointments?",
      "Do you have slots?",
      "Next available?",
      "Earliest opening?"
    ]) {
      expect(customerTurnAsksAvailability(text), text).toBe(true);
      expect(replyNeedsAvailabilityQuestionCheck(HANDOFF, text), text).toBe(true);
    }
  });

  it("counts available or availability beside a real clock or day", () => {
    for (const text of [
      "Are you available at 3pm?",
      "Availability after 3pm?",
      "Are you available today?",
      "Availability tomorrow?",
      "Are you available Friday?",
      "Availability on Friday?",
      "Are you available by Friday?",
      "Availability before tomorrow?",
      "Are you available this week?",
      "Availability this weekend?",
      "Are you available in the morning?",
      "Are you available by appointment?"
    ]) {
      expect(customerTurnAsksAvailability(text), text).toBe(true);
    }
  });

  it("never counts a bare relation or non-time object as booking context", () => {
    for (const text of [
      "Is this available on Amazon?",
      "Do you have availability on the 2nd floor?",
      "Is it available in blue?",
      "Is this available in stock?",
      "Availability by the pool?",
      "Are you available before lunch?",
      "Are you available after dinner?",
      "Anything available on Amazon?",
      "Do you have availability after 3 people?",
      "Good morning, are you available to talk?"
    ]) {
      expect(customerTurnAsksAvailability(text), text).toBe(false);
      expect(replyNeedsAvailabilityQuestionCheck(HANDOFF, text), text).toBe(false);
    }
  });
});

describe("PR #2590 round 10: narrow standalone asks and segment windows", () => {
  it("counts standalone availability only with no tail or a real time or booking tail", () => {
    for (const text of [
      "Any availability?",
      "Any availability tomorrow?",
      "What's your availability Friday?",
      "Do you have availability for an appointment?",
      "Next available?",
      "Next available appointment?",
      "Next available slot?",
      "Next available time?",
      "Next available opening?",
      "Next available day?",
      "Next available date?"
    ]) {
      expect(customerTurnAsksAvailability(text), text).toBe(true);
    }
  });

  it("does not count product, stock, size, color, or object tails", () => {
    for (const text of [
      "Any availability in blue?",
      "Any availability for the blue shirt?",
      "Any availability on Amazon?",
      "What's your availability for the product?",
      "Do you have availability in size 10?",
      "Do you have availability in stock?",
      "Next available size?",
      "Next available color?",
      "Next available product?",
      "Next available shirt?",
      "When is the shirt available?"
    ]) {
      expect(customerTurnAsksAvailability(text), text).toBe(false);
      expect(replyNeedsAvailabilityQuestionCheck(HANDOFF, text), text).toBe(false);
    }
  });

  it("leaves every holiday and segment window unverified", () => {
    for (const text of [
      "Any availability Christmas morning?",
      "Any availability this weekend morning?",
      "Any availability next week morning?",
      "Any availability before Christmas morning?",
      "Merry Christmas! Anything open tomorrow?",
      "Happy New Year, anything Friday?",
      "Anything before the next Christmas morning?",
      "Anything before new years day morning?",
      "Anything after valentines day evening?"
    ]) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }
  });
});

describe("PR #2590 round 11: conservative segment windows", () => {
  it("leaves greeting, multiple, and relation segment asks unverified", () => {
    for (const text of [
      "Good morning, anything Christmas Eve?",
      "Anything Christmas morning or evening?",
      "Anything after Friday afternoon?",
      "Anything by Friday morning?",
      "Anything before tomorrow morning?",
      "I prefer morning, anything Friday?",
      "I prefer morning, anything open?"
    ]) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }
  });
});

describe("PR #2590 round 12 final narrow clear-date rule", () => {
  it("checks only today, tomorrow, one weekday, or one specific date", async () => {
    for (const [text, label] of [
      ["Anything today?", "today"],
      ["Good morning, anything tomorrow?", "tomorrow"],
      ["Anything on Friday?", "on Friday"],
      ["Anything next Friday?", "on Friday"],
      ["Anything on December 29?", "on December 29"],
      ["Anything on 12/29/2026?", "on December 29"],
      ["Anything Friday, Friday?", "on Friday"]
    ] as const) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "ok",
        label
      });
    }
    for (const text of [
      "Anything on Friday morning?",
      "Anything morning of Christmas?",
      "Anything tomorrow in the morning?",
      "Anything in the morning tomorrow?",
      "Anything this evening?",
      "Anything in the evening?",
      "Anything Friday or Saturday?",
      "Anything today or tomorrow?",
      "Anything this weekend?",
      "Anything next week?",
      "Anything before Friday?",
      "Anything after Friday?",
      "Anything by Friday?",
      "Anything until Friday?",
      "Anything around Friday?",
      "Anything Friday 3-5pm?",
      "Any availability?"
    ]) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }

    const clearOpen = await run();
    expect(clearOpen.result.availabilityQuestionOutcome).toBe("open");
    expect(clearOpen.result.reply).toContain(LINK);
    expect(clearOpen.injected.notifyAvailabilityQuestion).not.toHaveBeenCalled();

    const clearNone = await run(
      {},
      {
        findSlots: vi.fn(async () => ({
          ok: true,
          data: { provider: "calendly", schedulingUrl: LINK, slots: [] }
        }))
      }
    );
    expect(clearNone.result.availabilityQuestionOutcome).toBe("none");
    expect(clearNone.result.reply).toContain("owner will reach out");
    expect(clearNone.injected.notifyAvailabilityQuestion).toHaveBeenCalledTimes(1);

    for (const customerText of [
      ASK,
      "Anything Friday morning?",
      "Anything Friday or Saturday?",
      "Anything this weekend?",
      "Anything next week?",
      "Anything tomorrow around 3pm?"
    ]) {
      const unclear = await run({ customerText });
      expect(unclear.result.availabilityQuestionOutcome, customerText).toBe("unverified");
      expect(unclear.result.reply, customerText).toContain(LINK);
      expect(unclear.result.reply.toLowerCase(), customerText).not.toContain(
        "do not see an open"
      );
      expect(unclear.injected.findSlots, customerText).not.toHaveBeenCalled();
      expect(unclear.injected.notifyAvailabilityQuestion, customerText).not.toHaveBeenCalled();
    }
  });
});

describe("PR #2590 round 12 followup: ranges, impossible dates, bare hour zones", () => {
  it("leaves day-first and partial date ranges and start forms unverified", async () => {
    for (const text of [
      "Anything 29-30 December?",
      "Anything 29\u201330 December?",
      "Anything 29 or 30 December?",
      "Anything 29 and 30 December?",
      "Anything 29 to 30 December?",
      "Anything 29 through 30 December?",
      "Anything between 29 and 30 December?",
      "Anything from 29 December?",
      "Anything 29th or 30th December?",
      "Anything 29 & 30 December?",
      "Anything 5 Jan - 7 Jan?",
      "Anything January 5 to January 7?",
      "Anything January 5 to 7?",
      "Anything January 5-7?",
      "Anything January 5\u20137?",
      "Anything January 5 or 7th?",
      "Anything January 5 and 7?",
      "Anything January 5 and/or 7?",
      "Anything January 5 & 7?",
      "Anything between January 5 and 7?",
      "Anything from January 5 until January 7?",
      "Anything from January 5?",
      "Anything January 5 through 7?",
      "Anything January 5 through January 7?",
      "Anything December 29, or 30th?",
      "Anything 12/29-30?",
      "Anything 12/29 to 30?",
      "Anything from 12/29?",
      "Anything from Friday?",
      "Anything through Friday?",
      "Anything Friday through Sunday?",
      "Anything between Friday and Sunday?",
      "Anything Friday the 25th or 26th?",
      "Anything on the 25th or 26th?",
      "Anything starting Friday?",
      "Anything starting December 29?",
      "Anything January 5, 6?",
      "Anything January 5, 6, or 7?",
      "Anything 5, 6 January?",
      "Anything December 29, 30?",
      "Anything 29, 30 December?",
      "Anything December 29 onward?",
      "Anything December 29 onwards?"
    ]) {
      expect(customerTurnAsksAvailability(text), text).toBe(true);
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }
    const { result, injected } = await run({ customerText: "Anything 29-30 December?" });
    expect(result.availabilityQuestionOutcome).toBe("unverified");
    expect(result.reply).toContain(LINK);
    expect(result.reply.toLowerCase()).not.toContain("do not see an open");
    expect(injected.findSlots).not.toHaveBeenCalled();
    expect(injected.notifyAvailabilityQuestion).not.toHaveBeenCalled();
  });

  it("keeps one clear date and quantity ranges clear", () => {
    for (const [text, label] of [
      ["Anything on 29 December?", "on December 29"],
      ["Anything on December 29 and I need a call?", "on December 29"],
      ["Anything tomorrow for 4-6 people?", "tomorrow"],
      ["Anything tomorrow from 2 to 3 kids?", "tomorrow"],
      ["Anything tomorrow between 2-3 kids?", "tomorrow"],
      ["Anything tomorrow, 4-6 people?", "tomorrow"],
      ["Anything tomorrow, 3 people?", "tomorrow"],
      ["Anything December 29, 2026?", "on December 29"]
    ] as const) {
      expect(customerTurnAsksAvailability(text), text).toBe(true);
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "ok",
        label
      });
    }
  });

  it("revalidates the resolved year and never throws on an impossible date", () => {
    for (const text of [
      "Anything on 29 February 2026?",
      "Anything on February 29, 2026?",
      "Anything on 2/29/26?",
      "Anything on April 31, 2027?",
      "Anything on 31 April 2027?",
      "Anything on February 30, 2028?"
    ]) {
      expect(() =>
        parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW)
      ).not.toThrow();
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }
    const january2026 = new Date("2026-01-05T12:00:00-07:00");
    const january2027 = new Date("2027-01-05T12:00:00-07:00");
    for (const now of [january2026, january2027]) {
      expect(
        parseAvailabilityQuestionWindow("Anything on February 29?", "America/Phoenix", now)
      ).toMatchObject({ status: "unverified", detail: "window_unclear" });
    }
    for (const text of [
      "Anything on 29 February 2028?",
      "Anything on February 29, 2028?",
      "Anything on 2/29/28?"
    ]) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "ok",
        label: "on February 29"
      });
    }
    const december2027 = new Date("2027-12-23T12:00:00-07:00");
    expect(
      parseAvailabilityQuestionWindow("Anything on February 29?", "America/Phoenix", december2027)
    ).toMatchObject({ status: "ok", label: "on February 29" });
  });

  it("treats a bare hour with a timezone abbreviation as a clock cue", () => {
    for (const zone of [
      "PST",
      "PDT",
      "MST",
      "MDT",
      "CST",
      "CDT",
      "EST",
      "EDT",
      "ET",
      "PT",
      "MT",
      "CT",
      "UTC",
      "GMT",
      "HKT"
    ]) {
      const text = `Anything tomorrow 3 ${zone}?`;
      expect(customerTurnAsksAvailability(text), text).toBe(true);
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }
    for (const text of [
      "Anything tomorrow 3PST?",
      "Anything tomorrow 15 PST?",
      "Anything tomorrow 3pm ET?",
      "Anything tomorrow 3 pacific?",
      "Anything tomorrow 3 eastern time?",
      "Anything tomorrow 3.30 PST?"
    ]) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }
    expect(customerTurnAsksAvailability("Anything 3 PST?")).toBe(true);
    expect(
      parseAvailabilityQuestionWindow("Anything 3 PST?", "America/Phoenix", NOW)
    ).toMatchObject({ status: "unverified", detail: "window_unclear" });
  });

  it("keeps a clear date with a zone and zone-letter words clear", () => {
    for (const [text, label] of [
      ["Anything tomorrow PST?", "tomorrow"],
      ["Anything on December 19 PST?", "on December 19"],
      ["Anything on December 29 PST?", "on December 29"],
      ["Anything on 12/19 PST?", "on December 19"],
      ["Anything tomorrow for 3 upstairs rooms?", "tomorrow"]
    ] as const) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "ok",
        label
      });
    }
  });
});

describe("PR #2590 round 13 false-positive narrowing", () => {
  it("does not read a number plus verb may as the month May", () => {
    for (const text of [
      "Anything 2 may be free?",
      "Anything 2 May be free?",
      "Anything 2 MAY be free?",
      "Anything 2 May please?",
      "Anything 2-3 may be free?",
      "Anything 2nd of may?",
      "Anything 2 in may be free?"
    ]) {
      expect(customerTurnAsksAvailability(text), text).toBe(false);
    }
    expect(customerTurnAsksAvailability("Anything tomorrow, 2 may be free?")).toBe(true);
    expect(
      parseAvailabilityQuestionWindow(
        "Anything tomorrow, 2 may be free?",
        "America/Phoenix",
        NOW
      )
    ).toMatchObject({ status: "ok", label: "tomorrow" });
  });

  it("keeps only clear capitalized day-first May dates", () => {
    for (const text of [
      "Anything 2 May?",
      "Anything 2 May, please?",
      "Anything 2 May 2027?",
      "Anything 2nd of May?",
      "Anything 2 in May?"
    ]) {
      expect(customerTurnAsksAvailability(text), text).toBe(true);
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "ok",
        label: "on May 2"
      });
    }
    expect(customerTurnAsksAvailability("Anything 2-3 May?")).toBe(true);
    expect(
      parseAvailabilityQuestionWindow("Anything 2-3 May?", "America/Phoenix", NOW)
    ).toMatchObject({ status: "unverified", detail: "window_unclear" });
  });

  it("never treats an ordinal range before a place or rank noun as a date", () => {
    for (const noun of ["floor", "place", "row", "grade", "level", "unit", "suite", "apt"]) {
      const text = `Anything on the 3rd or 4th ${noun}?`;
      expect(customerTurnAsksAvailability(text), text).toBe(false);
    }
    expect(customerTurnAsksAvailability("Anything on the 3rd or 4th floors?")).toBe(false);
    expect(customerTurnAsksAvailability("Anything on the 3rd or 4th?")).toBe(true);
    expect(
      parseAvailabilityQuestionWindow("Anything on the 3rd or 4th?", "America/Phoenix", NOW)
    ).toMatchObject({ status: "unverified", detail: "window_unclear" });
    expect(
      parseAvailabilityQuestionWindow(
        "Anything tomorrow on the 3rd or 4th floor?",
        "America/Phoenix",
        NOW
      )
    ).toMatchObject({ status: "ok", label: "tomorrow" });
  });
});

describe("PR #2590 round 14 masked May and timezone narrowing", () => {
  it("never lets a masked number plus May collapse to another single day", () => {
    for (const text of [
      "Anything tomorrow, 2 May please?",
      "Anything tomorrow or 2 May please?",
      "Anything Friday, 2 may please?",
      "Anything tomorrow, 2 MAY please?",
      "Anything tomorrow, 2nd of may?",
      "Anything 2 May or tomorrow?"
    ]) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "unverified",
        detail: "window_unclear"
      });
    }
    for (const text of [
      "Anything tomorrow, 2 may be free?",
      "Anything tomorrow, 2 May be free?",
      "Anything tomorrow, 2 MAY have openings?",
      "Anything Friday, 2 may have openings?"
    ]) {
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "ok"
      });
    }
  });

  it("keeps a timezone after day-first May as the same clear date", () => {
    for (const [text, timezone] of [
      ["Anything 2 May PST?", "America/Los_Angeles"],
      ["Anything 2 May, PST?", "America/Los_Angeles"],
      ["Anything 2 May pacific time?", "America/Los_Angeles"],
      ["Anything 2 May eastern time?", "America/New_York"],
      ["Anything 2nd of May PST?", "America/Los_Angeles"],
      ["Anything 2 in May PST?", "America/Los_Angeles"],
      ["Anything 2 May 2027 PST?", "America/Los_Angeles"]
    ] as const) {
      expect(customerTurnAsksAvailability(text), text).toBe(true);
      expect(parseAvailabilityQuestionWindow(text, "America/Phoenix", NOW), text).toMatchObject({
        status: "ok",
        label: "on May 2",
        timezone
      });
    }
  });

  it("collapses repeated whitespace before May date parsing", () => {
    const clear = `Anything 2${" ".repeat(200)}May\t PST?`;
    expect(customerTurnAsksAvailability(clear)).toBe(true);
    expect(parseAvailabilityQuestionWindow(clear, "America/Phoenix", NOW)).toMatchObject({
      status: "ok",
      label: "on May 2",
      timezone: "America/Los_Angeles"
    });
    const verb = `Anything tomorrow, 2${" ".repeat(200)}may\t be free?`;
    expect(parseAvailabilityQuestionWindow(verb, "America/Phoenix", NOW)).toMatchObject({
      status: "ok",
      label: "tomorrow"
    });
  });
});
