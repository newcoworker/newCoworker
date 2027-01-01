import { describe, expect, it, vi } from "vitest";
import { SALES_MODE_BRAND } from "@/lib/sales-mode/brand";
import { siteUrl } from "@/lib/marketing/site-url";
import { HQ_BUSINESS_ID } from "@/lib/vps/shared-hardware";
import {
  HQ_QUESTIONNAIRE_PATH,
  HQ_QUIET_HOURS,
  HQ_SIGNUP_PATH,
  cadenceFromSettings,
  hqDecayCadence,
  parseLeadFollowUpCadence
} from "@/lib/follow-up/cadence";
import { FLOW_TIMEZONE_LAST_RESORT } from "../supabase/functions/_shared/flow_timezone_fallback";
import {
  DECAY_DELAYS,
  FIRST_WEEK_DELAYS,
  RESPONSE_PAUSE_TRIGGER_VAR,
  RESPONSE_PAUSE_VAR,
  WAIT_SEQUENCE_PAUSE_VAR,
  buildLeadFollowUpCadence,
  cadenceGreetingName,
  cadenceRecordedPause,
  cadenceIdempotencySuffix,
  cadenceProblems,
  continueAfterCadenceSend,
  decideFollowUp,
  defaultFirstWeekCadence,
  emptyCadenceState,
  followUpHumanReplied,
  followUpLatestReplyNotInterested,
  followUpWaitSequenceReplyHold,
  NURTURE_DEFAULT_PAUSE_DAYS,
  pauseOnResponseDays,
  readCadenceState,
  readResponsePauseMs,
  readResponsePauseTrigger,
  responsePauseStampFromMs,
  responsePauseStartedAtMs,
  responsePauseUntilMs,
  usableEmail,
  usablePhone,
  writeCadenceState,
  writeResponsePauseMs,
  writeResponsePauseTrigger,
  type CadenceFacts,
  type CadenceRuntimeState,
  type LeadFollowUpCadence
} from "../supabase/functions/_shared/follow_up_cadence";

const SIGNUP = siteUrl(HQ_SIGNUP_PATH);
const QUESTIONNAIRE = siteUrl(HQ_QUESTIONNAIRE_PATH);

function gaps(delays: readonly number[]): number[] {
  const out: number[] = [];
  let prev = 0;
  for (const delay of delays) {
    out.push(delay - prev);
    prev = delay;
  }
  return out;
}

function facts(over: Partial<CadenceFacts> = {}): CadenceFacts {
  return {
    nowMs: Date.parse("2026-06-15T22:00:00.000Z"),
    hasPhone: true,
    hasEmail: true,
    connected: false,
    humanReplied: false,
    optedOut: false,
    pausedUntilMs: 0,
    leadName: "Sam",
    ...over
  };
}

function state(over: Partial<CadenceRuntimeState> = {}): CadenceRuntimeState {
  return { ...emptyCadenceState(), ...over };
}

describe("HQ decay schedule", () => {
  const cadence = hqDecayCadence();

  it("is 24 touches over the decaying delays, SMS then email", () => {
    expect(cadence.preset).toBe("decay_until_stop");
    expect(cadence.smsAtAnchor).toBe(true);
    expect(cadence.quietHours).toEqual(HQ_QUIET_HOURS);
    expect(cadence.touches).toHaveLength(24);
    expect(cadence.touches.map((t) => t.delayMinutes)).toEqual([...DECAY_DELAYS]);
    expect(cadence.touches.map((t) => t.channel)).toEqual(
      DECAY_DELAYS.map((_, i) => (i % 2 === 0 ? "sms" : "email"))
    );
    const gapList = gaps(DECAY_DELAYS);
    for (let i = 1; i < gapList.length; i += 1) {
      expect(gapList[i]).toBeGreaterThanOrEqual(gapList[i - 1]);
    }
    expect(Math.max(...gapList)).toBe(14 * 24 * 60);
    expect(cadenceProblems(cadence)).toEqual([]);
  });

  it("keeps the questionnaire and signup wording, and never pitches a call", () => {
    const first = cadence.touches[0];
    expect(first.delayMinutes).toBe(180);
    expect(first.channel).toBe("sms");
    expect(first.smsBody).toContain(SIGNUP);
    expect(first.smsBody).not.toContain("Reply STOP to opt out.");
    expect(first.smsBody).toContain("Brian");
    expect(first.smsBody).toContain(SALES_MODE_BRAND);
    expect(first.smsBody).toContain("{{vars.lead_first_name}}");
    expect(first.smsBody).not.toMatch(/discovery-call|\/book\//);
    const onboard = cadence.touches[2];
    expect(onboard.channel).toBe("sms");
    expect(onboard.smsBody).toContain(QUESTIONNAIRE);
    expect(onboard.smsBody).toContain("AI coworker");
    expect(cadence.touches[4].smsBody).toContain("Signup takes a few minutes");
    expect(cadence.touches[6].smsBody).toContain("still glad you asked");
    expect(cadence.openingEmail?.body).toContain(QUESTIONNAIRE);
    expect(cadence.openingEmail?.body).toContain("say stop");
    const blob = JSON.stringify(cadence);
    expect(blob).not.toMatch(/discovery-call|\/book\/|enquir|AI receptionist|\u2014/);
  });
});

describe("builders", () => {
  it("builds the first week when no links are saved", () => {
    const cadence = defaultFirstWeekCadence({ timezone: "America/Chicago", brand: "Northwind" });
    expect(cadence.preset).toBe("first_week");
    expect(cadence.touches.map((t) => t.delayMinutes)).toEqual([...FIRST_WEEK_DELAYS]);
    expect(cadence.touches[0].smsBody).toContain("Northwind");
    expect(cadence.touches[0].smsBody).not.toMatch(/https?:/);
    expect(cadence.touches[0].smsBody).not.toContain("Reply STOP to opt out.");
    expect(cadence.quietHours.timezone).toBe("America/Chicago");
    expect(cadenceProblems(cadence)).toEqual([]);
  });

  it("falls back to a usable brand, sender, and timezone", () => {
    const blank = defaultFirstWeekCadence({ timezone: "  ", brand: "  " });
    expect(blank.touches[0].smsBody).toContain("it's us from us");
    expect(blank.quietHours.timezone).toBe(FLOW_TIMEZONE_LAST_RESORT);
    const signupOnly = buildLeadFollowUpCadence({
      preset: "first_week",
      brand: "Northwind",
      senderFirstName: "Ada",
      signupUrl: "https://example.com/signup",
      onboardingUrl: "",
      quietHours: HQ_QUIET_HOURS,
      nameVar: "lead_name"
    });
    expect(signupOnly.touches[0].smsBody).toContain("{{vars.lead_name}}");
    expect(signupOnly.touches[0].smsBody).toContain("https://example.com/signup");
    expect(signupOnly.touches[2].smsBody).not.toContain("questionnaire");
    expect(signupOnly.touches[2].smsBody).toContain("sign up");
    const onboardOnly = buildLeadFollowUpCadence({
      preset: "first_week",
      brand: "Northwind",
      senderFirstName: "Ada",
      signupUrl: "",
      onboardingUrl: "https://example.com/onboard",
      quietHours: HQ_QUIET_HOURS
    });
    expect(onboardOnly.touches[0].smsBody).toContain("onboarding questionnaire");
    expect(onboardOnly.touches[0].smsBody).toContain("https://example.com/onboard");
    expect(onboardOnly.openingEmail?.body).toContain("https://example.com/onboard");
  });
});

describe("cadenceFromSettings", () => {
  it("keeps HQ decay copy even when the form posts other links", () => {
    const saved = cadenceFromSettings({
      businessId: HQ_BUSINESS_ID,
      preset: "decay_until_stop",
      brand: "Other",
      senderFirstName: "Pat",
      signupUrl: "https://evil.example/signup",
      onboardingUrl: "https://evil.example/onboard",
      quietHours: HQ_QUIET_HOURS
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    expect(saved.cadence.touches[0].smsBody).toContain("Brian");
    expect(saved.cadence.touches[0].smsBody).toContain(SIGNUP);
    expect(saved.cadence.touches[0].smsBody).not.toContain("evil.example");
  });

  it("uses the form for every other save, and rejects quiet hours outside A2P", () => {
    const other = cadenceFromSettings({
      businessId: "00000000-0000-4000-8000-000000000001",
      preset: "decay_until_stop",
      brand: "Northwind",
      senderFirstName: "Ada",
      signupUrl: "https://northwind.example/signup",
      onboardingUrl: "https://northwind.example/onboard",
      quietHours: HQ_QUIET_HOURS
    });
    expect(other.ok).toBe(true);
    if (!other.ok) return;
    expect(other.cadence.touches[0].smsBody).toContain("Ada");
    expect(other.cadence.touches[0].smsBody).toContain("https://northwind.example/signup");
    expect(other.cadence.touches[0].smsBody).not.toContain("Brian");

    const hqWeek = cadenceFromSettings({
      businessId: HQ_BUSINESS_ID,
      preset: "first_week",
      brand: SALES_MODE_BRAND,
      senderFirstName: "Sam",
      signupUrl: SIGNUP,
      onboardingUrl: QUESTIONNAIRE,
      quietHours: HQ_QUIET_HOURS
    });
    expect(hqWeek.ok).toBe(true);
    if (!hqWeek.ok) return;
    expect(hqWeek.cadence.touches).toHaveLength(8);
    expect(hqWeek.cadence.touches[0].smsBody).toContain("Sam");

    const bad = cadenceFromSettings({
      businessId: "00000000-0000-4000-8000-000000000001",
      preset: "first_week",
      brand: "Northwind",
      senderFirstName: "Ada",
      signupUrl: "",
      onboardingUrl: "",
      quietHours: { timezone: "America/Phoenix", resumeAt: "07:00", noSendAfter: "22:00" }
    });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.errors.join(" ")).toMatch(/08:00/);
    expect(bad.errors.join(" ")).toMatch(/21:00/);
  });
});

describe("cadenceProblems", () => {
  const base = defaultFirstWeekCadence({ timezone: "America/Phoenix", brand: "Northwind" });

  function withTouches(
    delays: number[],
    channels: Array<"sms" | "email">,
    extra: Partial<LeadFollowUpCadence> = {}
  ): LeadFollowUpCadence {
    return {
      ...base,
      ...extra,
      touches: delays.map((delayMinutes, i) => ({
        ...base.touches[i % base.touches.length],
        delayMinutes,
        channel: channels[i]
      }))
    };
  }

  it("rejects schedules that bunch up, shrink, or run past the night", () => {
    expect(cadenceProblems(null)).toEqual(["Schedule must be an object."]);
    expect(cadenceProblems({ ...base, version: 2 }).join(" ")).toMatch(/version/);
    expect(cadenceProblems({ ...base, preset: "weekly" }).join(" ")).toMatch(/preset/);
    expect(cadenceProblems({ ...base, quietHours: null }).join(" ")).toMatch(/quiet hours/i);
    expect(
      cadenceProblems({
        ...base,
        quietHours: { timezone: "  ", resumeAt: "8:00", noSendAfter: "25:99" }
      }).join(" ")
    ).toMatch(/timezone/);
    expect(
      cadenceProblems({
        ...base,
        quietHours: { timezone: "America/Phoenix", resumeAt: "22:00", noSendAfter: "20:00" }
      }).join(" ")
    ).toMatch(/cover the night/);
    expect(cadenceProblems({ ...base, smsAtAnchor: "yes" }).join(" ")).toMatch(/already went out/);
    expect(cadenceProblems({ ...base, openingEmail: undefined }).join(" ")).toMatch(/opening email/i);
    expect(cadenceProblems({ ...base, openingEmail: { subject: "", body: "" } }).join(" ")).toMatch(
      /subject/
    );
    expect(cadenceProblems({ ...base, touches: [] }).join(" ")).toMatch(/at least one/);
    expect(cadenceProblems({ ...base, touches: null }).join(" ")).toMatch(/at least one/);
    expect(cadenceProblems({ ...base, touches: Array.from({ length: 31 }, () => ({})) }).join(" ")).toMatch(
      /30/
    );
    expect(cadenceProblems({ ...base, touches: [{}] }).join(" ")).toMatch(/missing a delay/);
    expect(cadenceProblems({ ...base, touches: [null] }).join(" ")).toMatch(/missing a delay/);
    expect(
      cadenceProblems({
        ...base,
        quietHours: { timezone: "America/Phoenix", resumeAt: 800, noSendAfter: 2000 }
      }).join(" ")
    ).toMatch(/HH:MM/);
    const blankSubject = withTouches([180], ["sms"]);
    blankSubject.touches[0].emailSubject = "  ";
    expect(cadenceProblems(blankSubject).join(" ")).toMatch(/subject/);
    const brokenDelay = withTouches([180], ["sms"]);
    brokenDelay.touches[0].delayMinutes = 1.5;
    expect(cadenceProblems(brokenDelay).join(" ")).toMatch(/whole number/);
    expect(cadenceProblems(withTouches([180, 100], ["sms", "email"])).join(" ")).toMatch(/later than/);
    expect(cadenceProblems(withTouches([180, 180 + 15 * 24 * 60], ["sms", "email"])).join(" ")).toMatch(
      /14 days/
    );
    expect(cadenceProblems(withTouches([1000, 1100], ["sms", "email"])).join(" ")).toMatch(
      /more frequent/
    );
    expect(cadenceProblems(withTouches([180, 600], ["sms", "sms"])).join(" ")).toMatch(/20 hours/);
    expect(cadenceProblems(withTouches([180, 600], ["sms", "sms"])).join(" ")).toMatch(/two texts/);
    expect(cadenceProblems(withTouches([100, 200], ["email", "email"])).join(" ")).toMatch(/12 hours/);
    const noAnchor = withTouches([60, 120], ["sms", "sms"], { smsAtAnchor: false });
    expect(cadenceProblems(noAnchor).join(" ")).toMatch(/20 hours/);
    const dash = withTouches([180], ["sms"]);
    dash.touches[0].emailSubject = "Hello \u2014 there";
    expect(cadenceProblems(dash).join(" ")).toMatch(/house style/);
    const enDash = withTouches([180], ["sms"]);
    enDash.touches[0].smsBody = `${base.touches[0].smsBody} \u2013`;
    expect(cadenceProblems(enDash).join(" ")).toMatch(/house style/);
    const enquiry = withTouches([180], ["sms"]);
    enquiry.touches[0].smsBody = `${base.touches[0].smsBody} enquiry`;
    expect(cadenceProblems(enquiry).join(" ")).toMatch(/enquiry/);
    const receptionist = withTouches([180], ["sms"]);
    receptionist.touches[0].smsBody = `${base.touches[0].smsBody} AI receptionist`;
    expect(cadenceProblems(receptionist).join(" ")).toMatch(/AI receptionist/);
    const phone = withTouches([180], ["sms"]);
    phone.touches[0].smsBody = `${base.touches[0].smsBody} 555-123-4567`;
    expect(cadenceProblems(phone).join(" ")).toMatch(/phone number/);
    const noStop = withTouches([180], ["sms"]);
    noStop.touches[0].smsBody = "Hello there.";
    expect(cadenceProblems(noStop)).toEqual([]);
    const noSay = withTouches([180], ["email"]);
    noSay.touches[0].emailBody = "Hello there";
    expect(cadenceProblems(noSay).join(" ")).toMatch(/say stop/);
    const nullOpening = { ...base, openingEmail: null };
    expect(cadenceProblems(nullOpening)).toEqual([]);
    expect(parseLeadFollowUpCadence(nullOpening)?.openingEmail).toBeNull();
    expect(parseLeadFollowUpCadence({ ...base, extra: true })).toMatchObject({ preset: "first_week" });
    expect(parseLeadFollowUpCadence({ version: 1 })).toBeNull();
  });
});

describe("decideFollowUp", () => {
  const cadence = hqDecayCadence();
  const anchor = Date.parse("2026-06-15T22:00:00.000Z");

  it("stops immediately for a connection, a reply, an opt-out, or nobody to reach", () => {
    expect(decideFollowUp({ cadence, state: state(), facts: facts({ connected: true }) }).action).toBe(
      "done"
    );
    expect(
      decideFollowUp({ cadence, state: state(), facts: facts({ humanReplied: true }) })
    ).toMatchObject({ action: "done", reason: "human_replied" });
    expect(decideFollowUp({ cadence, state: state(), facts: facts({ optedOut: true }) })).toMatchObject({
      action: "done",
      reason: "opted_out"
    });
    expect(
      decideFollowUp({
        cadence,
        state: state(),
        facts: facts({ hasPhone: false, hasEmail: false })
      })
    ).toMatchObject({ action: "done", reason: "no_channel" });
  });

  it("defers through quiet hours without advancing, and stamps the anchor", () => {
    const night = Date.parse("2026-06-16T05:00:00.000Z");
    const decision = decideFollowUp({
      cadence,
      state: state(),
      facts: facts({ nowMs: night })
    });
    expect(decision).toMatchObject({
      action: "defer",
      reason: "quiet",
      resumeAtMs: Date.parse("2026-06-16T15:00:00.000Z")
    });
    if (decision.action !== "defer") return;
    expect(decision.state.index).toBe(0);
    expect(decision.state.anchorMs).toBe(night);
    const again = decideFollowUp({
      cadence,
      state: state({ anchorMs: anchor }),
      facts: facts({ nowMs: night })
    });
    if (again.action !== "defer") throw new Error("expected quiet defer");
    expect(again.state.anchorMs).toBe(anchor);
  });

  it("sends the day-0 text at three hours, then waits for the next touch", () => {
    const now = anchor + 180 * 60_000;
    const sent = decideFollowUp({
      cadence,
      state: state({ anchorMs: anchor }),
      facts: facts({ nowMs: now, leadName: "Sam {x}" })
    });
    expect(sent.action).toBe("send_sms");
    if (sent.action !== "send_sms") return;
    expect(sent.body).toContain("Sam x");
    expect(sent.body).toContain(SIGNUP);
    expect(sent.state.index).toBe(1);
    expect(sent.state.smsCount).toBe(1);
    const early = decideFollowUp({
      cadence,
      state: state({ anchorMs: anchor }),
      facts: facts({ nowMs: anchor + 60 * 60_000 })
    });
    expect(early).toMatchObject({ action: "defer", reason: "next_touch" });
    const quietDue = decideFollowUp({
      cadence,
      state: state({ anchorMs: Date.parse("2026-06-16T01:00:00.000Z") }),
      facts: facts({ nowMs: Date.parse("2026-06-16T01:01:00.000Z") })
    });
    expect(quietDue).toMatchObject({
      action: "defer",
      reason: "next_touch",
      resumeAtMs: Date.parse("2026-06-16T15:00:00.000Z")
    });
  });

  it("emails an email-only lead the questionnaire first, then keeps the gap", () => {
    const opening = decideFollowUp({
      cadence,
      state: state(),
      facts: facts({ hasPhone: false, leadName: "none" })
    });
    expect(opening.action).toBe("send_email");
    if (opening.action !== "send_email") return;
    expect(opening.body).toContain("there");
    expect(opening.body).toContain(QUESTIONNAIRE);
    expect(opening.state.openingEmailSent).toBe(true);
    expect(opening.state.index).toBe(0);
    const tooSoon = decideFollowUp({
      cadence,
      state: opening.state,
      facts: facts({ hasPhone: false, nowMs: anchor + 180 * 60_000 })
    });
    expect(tooSoon).toMatchObject({ action: "defer", reason: "gap" });
    const later = decideFollowUp({
      cadence,
      state: opening.state,
      facts: facts({ hasPhone: false, nowMs: anchor + 20 * 60 * 60_000 })
    });
    expect(later.action).toBe("send_email");
    if (later.action !== "send_email") return;
    expect(later.state.index).toBe(1);
  });

  it("uses the channel the lead actually has, and waits out a short gap", () => {
    const phoneOnly = decideFollowUp({
      cadence,
      state: state({
        anchorMs: anchor,
        index: 1,
        smsCount: 1,
        lastSmsMs: anchor + 180 * 60_000
      }),
      facts: facts({ hasEmail: false, nowMs: anchor + 1440 * 60_000 })
    });
    expect(phoneOnly.action).toBe("send_sms");

    const smsTooSoon = decideFollowUp({
      cadence,
      state: state({
        anchorMs: anchor - 3 * 24 * 60 * 60_000,
        index: 2,
        smsCount: 1,
        lastSmsMs: anchor
      }),
      facts: facts({ hasEmail: true, nowMs: anchor + 60 * 60_000, leadName: "" })
    });
    expect(smsTooSoon.action).toBe("send_email");
    if (smsTooSoon.action !== "send_email") return;
    expect(smsTooSoon.body).toContain("there");

    const noEmail = decideFollowUp({
      cadence,
      state: state({
        anchorMs: anchor - 3 * 24 * 60 * 60_000,
        index: 2,
        smsCount: 1,
        lastSmsMs: anchor
      }),
      facts: facts({ hasEmail: false, nowMs: anchor + 60 * 60_000 })
    });
    expect(noEmail).toMatchObject({ action: "defer", reason: "gap" });

    const emailSooner = decideFollowUp({
      cadence,
      state: state({
        anchorMs: anchor - 3 * 24 * 60 * 60_000,
        index: 2,
        smsCount: 2,
        lastSmsMs: anchor,
        lastEmailMs: anchor
      }),
      facts: facts({ nowMs: anchor + 60 * 60_000 })
    });
    expect(emailSooner).toMatchObject({ action: "defer", reason: "gap" });

    const switched = decideFollowUp({
      cadence,
      state: state({
        anchorMs: anchor - 3 * 24 * 60 * 60_000,
        index: 1,
        smsCount: 1,
        lastSmsMs: anchor - 21 * 60 * 60_000,
        lastEmailMs: anchor
      }),
      facts: facts({ nowMs: anchor + 60 * 60_000 })
    });
    expect(switched.action).toBe("send_sms");

    const waitForSms = decideFollowUp({
      cadence,
      state: state({
        anchorMs: anchor - 3 * 24 * 60 * 60_000,
        index: 1,
        smsCount: 1,
        lastSmsMs: anchor + 30 * 60_000 - 19.5 * 60 * 60_000,
        lastEmailMs: anchor
      }),
      facts: facts({ nowMs: anchor + 30 * 60_000 })
    });
    expect(waitForSms).toMatchObject({ action: "defer", reason: "gap" });
    if (waitForSms.action !== "defer") return;
    expect(waitForSms.resumeAtMs).toBeLessThan(anchor + 12 * 60 * 60_000);

    const heldOpening = decideFollowUp({
      cadence,
      state: state({ anchorMs: anchor, lastEmailMs: anchor }),
      facts: facts({ hasPhone: false, nowMs: anchor + 60 * 60_000 })
    });
    expect(heldOpening).toMatchObject({ action: "defer", reason: "gap" });

    const noOpening = { ...cadence, openingEmail: null };
    const straight = decideFollowUp({
      cadence: noOpening,
      state: state({ anchorMs: anchor }),
      facts: facts({ hasPhone: false, nowMs: anchor + 180 * 60_000 })
    });
    expect(straight.action).toBe("send_email");
    if (straight.action !== "send_email") return;
    expect(straight.state.index).toBe(1);

    const burst = decideFollowUp({
      cadence,
      state: state({
        anchorMs: anchor,
        index: 0,
        smsCount: 1,
        lastSmsMs: anchor
      }),
      facts: facts({ hasEmail: false, nowMs: anchor + 17 * 60 * 60_000 })
    });
    expect(burst).toMatchObject({ action: "defer", reason: "gap" });
    if (burst.action === "defer") {
      expect(burst.resumeAtMs).toBe(anchor + 24 * 60 * 60_000);
    }

    const done = decideFollowUp({
      cadence,
      state: state({ anchorMs: anchor, index: cadence.touches.length, openingEmailSent: true }),
      facts: facts({ hasPhone: false })
    });
    expect(done).toMatchObject({ action: "done", reason: "complete" });
  });
});

describe("pause on response", () => {
  const cadence = hqDecayCadence();
  const anchor = Date.parse("2026-06-15T22:00:00.000Z");
  // One touch already sent, the next (an email) is pending.
  const sentOne = () =>
    state({ anchorMs: anchor, index: 1, smsCount: 1, lastSmsMs: anchor + 180 * 60_000 });

  it("defers while the pause runs, without advancing or resending", () => {
    const pausedUntil = anchor + 5 * 24 * 60 * 60_000;
    const decision = decideFollowUp({
      cadence,
      state: sentOne(),
      facts: facts({ nowMs: anchor + 24 * 60 * 60_000, pausedUntilMs: pausedUntil })
    });
    expect(decision).toMatchObject({
      action: "defer",
      reason: "paused",
      resumeAtMs: pausedUntil
    });
    if (decision.action !== "defer") return;
    expect(decision.state.index).toBe(1);
    expect(decision.state.smsCount).toBe(1);
  });

  it("a live pause beats the reply check: the reply defers, it does not end the series", () => {
    const decision = decideFollowUp({
      cadence,
      state: sentOne(),
      facts: facts({
        nowMs: anchor + 24 * 60 * 60_000,
        humanReplied: true,
        pausedUntilMs: anchor + 5 * 24 * 60 * 60_000
      })
    });
    expect(decision).toMatchObject({ action: "defer", reason: "paused" });
  });

  it("an opt-out during a live pause finishes as opted_out, it does not defer", () => {
    // The opt-out check runs before the pause check: a STOP that lands
    // mid-pause ends the series instead of parking it until the pause end.
    // The worker builds these facts from the live opt-out list plus the
    // recorded pause var (see followUpCadenceStep).
    const decision = decideFollowUp({
      cadence,
      state: sentOne(),
      facts: facts({
        nowMs: anchor + 24 * 60 * 60_000,
        optedOut: true,
        pausedUntilMs: anchor + 5 * 24 * 60 * 60_000
      })
    });
    expect(decision).toMatchObject({ action: "done", reason: "opted_out" });
  });

  it("pushes a pause that ends in quiet hours to the morning resume", () => {
    const decision = decideFollowUp({
      cadence,
      state: sentOne(),
      facts: facts({
        nowMs: Date.parse("2026-06-16T04:00:00.000Z"),
        pausedUntilMs: Date.parse("2026-06-16T05:00:00.000Z")
      })
    });
    expect(decision).toMatchObject({
      action: "defer",
      reason: "paused",
      resumeAtMs: Date.parse("2026-06-16T15:00:00.000Z")
    });
    if (decision.action !== "defer") return;
    expect(decision.state.index).toBe(1);
  });

  it("resumes at the next pending step once the pause ends, with the same idempotency key", () => {
    const pausedUntil = anchor + 5 * 24 * 60 * 60_000;
    const resumed = decideFollowUp({
      cadence,
      state: sentOne(),
      facts: facts({ nowMs: pausedUntil + 60 * 60_000, pausedUntilMs: pausedUntil })
    });
    expect(resumed.action).toBe("send_email");
    if (resumed.action !== "send_email") return;
    expect(resumed.body).toContain(SIGNUP);
    expect(resumed.state.index).toBe(2);
    // The resumed touch keeps the key it would have had with no pause, so
    // a retry after the resume cannot send it twice.
    expect(cadenceIdempotencySuffix(sentOne(), resumed)).toBe("t1");
  });

  it("an expired pause with no reply since is the same as no pause", () => {
    const pausedUntil = anchor + 5 * 24 * 60 * 60_000;
    const decision = decideFollowUp({
      cadence,
      state: sentOne(),
      facts: facts({ nowMs: pausedUntil + 60 * 60_000, pausedUntilMs: pausedUntil })
    });
    expect(decision.action).toBe("send_email");
  });

  it("a reply during the pause is seen at the pause end: it defers and extends from the wake, it does not send", () => {
    // The opening reply pauses the series for 5 days; a second reply lands
    // mid-pause, but the inbound extension misses, so the recorded pause
    // var still ends at the original pause end. The worker wakes there.
    const dayMs = 24 * 60 * 60_000;
    const openingReplyAt = anchor + 3 * 60 * 60_000;
    const recordedPauseUntilMs = openingReplyAt + 5 * dayMs;
    const midPauseReplyAt = openingReplyAt + 2 * dayMs;
    const wakeMs = recordedPauseUntilMs;
    // followUpCadenceStep reads replies after the pause start, not the
    // pause end: the mid-pause reply is after the start, so it counts.
    const replySinceMs = Math.max(
      anchor,
      responsePauseStartedAtMs(recordedPauseUntilMs, 5)
    );
    expect(replySinceMs).toBe(openingReplyAt);
    const humanReplied = midPauseReplyAt > replySinceMs;
    expect(humanReplied).toBe(true);
    // The old cutoff hid the reply: it falls before the pause end.
    expect(midPauseReplyAt > Math.max(anchor, recordedPauseUntilMs)).toBe(false);
    // The step extends the pause from this wake, and the decision defers
    // on it instead of sending the next touch.
    const pausedUntilMs = Math.max(recordedPauseUntilMs, responsePauseUntilMs(wakeMs, 5));
    expect(pausedUntilMs).toBe(wakeMs + 5 * dayMs);
    const decision = decideFollowUp({
      cadence,
      state: sentOne(),
      facts: facts({ nowMs: wakeMs, humanReplied, pausedUntilMs })
    });
    expect(decision).toMatchObject({
      action: "defer",
      reason: "paused",
      resumeAtMs: wakeMs + 5 * dayMs
    });
    if (decision.action !== "defer") return;
    expect(decision.state.index).toBe(1);
  });

  it("only the reply that opened the pause exists: it resumes and sends the next touch, with no infinite pause", () => {
    // The opening reply was inserted just before the inbound write stamped
    // the pause end, so it falls before the pause start and stays excluded.
    const dayMs = 24 * 60 * 60_000;
    const openingReplyAt = anchor + 3 * 60 * 60_000;
    const recordedPauseUntilMs = openingReplyAt + 60_000 + 5 * dayMs;
    const replySinceMs = Math.max(
      anchor,
      responsePauseStartedAtMs(recordedPauseUntilMs, 5)
    );
    expect(replySinceMs).toBe(openingReplyAt + 60_000);
    expect(openingReplyAt > replySinceMs).toBe(false);
    const wakeMs = recordedPauseUntilMs + 60 * 60_000;
    const resumed = decideFollowUp({
      cadence,
      state: sentOne(),
      facts: facts({ nowMs: wakeMs, humanReplied: false, pausedUntilMs: recordedPauseUntilMs })
    });
    expect(resumed.action).toBe("send_email");
    if (resumed.action !== "send_email") return;
    expect(resumed.body).toContain(SIGNUP);
    expect(resumed.state.index).toBe(2);
    expect(cadenceIdempotencySuffix(sentOne(), resumed)).toBe("t1");
    // The next wake reads the same recorded pause var, and the opening
    // reply is still before the pause start, so the series never re-pauses
    // on it.
    const again = decideFollowUp({
      cadence,
      state: resumed.state,
      facts: facts({
        nowMs: wakeMs + 60 * 60_000,
        humanReplied: false,
        pausedUntilMs: recordedPauseUntilMs
      })
    });
    expect(again).not.toMatchObject({ action: "defer", reason: "paused" });
  });

  it("derives the pause start from the pause end and the days", () => {
    const dayMs = 24 * 60 * 60_000;
    expect(responsePauseStartedAtMs(anchor + 5 * dayMs, 5)).toBe(anchor);
    expect(responsePauseStartedAtMs(anchor + 5 * dayMs, null)).toBe(0);
    expect(responsePauseStartedAtMs(0, 5)).toBe(0);
  });

  it("round-trips the pause var and validates the days", () => {
    const vars: Record<string, unknown> = {};
    expect(readResponsePauseMs(vars)).toBe(0);
    writeResponsePauseMs(vars, anchor + 5 * 24 * 60 * 60_000);
    expect(readResponsePauseMs(vars)).toBe(anchor + 5 * 24 * 60 * 60_000);
    expect(responsePauseUntilMs(anchor, 5)).toBe(anchor + 5 * 24 * 60 * 60_000);
    expect(pauseOnResponseDays({ pauseOnResponse: { days: 5 } })).toBe(5);
    expect(pauseOnResponseDays({ pauseOnResponse: { days: 0 } })).toBeNull();
    expect(pauseOnResponseDays({ pauseOnResponse: { days: 31 } })).toBeNull();
    expect(pauseOnResponseDays({ pauseOnResponse: { days: "5" } })).toBeNull();
    expect(pauseOnResponseDays({ pauseOnResponse: "5" })).toBeNull();
    expect(pauseOnResponseDays({ pauseOnResponse: null })).toBeNull();
    expect(pauseOnResponseDays({ stopOnResponse: true })).toBeNull();
    expect(pauseOnResponseDays(undefined)).toBeNull();
  });
});

type FakeReplyRow = Record<string, unknown>;

/**
 * In-memory PostgREST stand-in with real filter semantics for the shapes
 * followUpHumanReplied uses: eq / ilike / gt / neq, limit, maybeSingle.
 * ilike is an exact case-insensitive match here: emailIlikePattern adds no
 * % wildcards, it only escapes %, _ and backslash, so the pattern unescapes
 * to the address itself. The businesses row answers the residency lookup
 * (supabase mode) so the email path reads the central table, as in prod for
 * a non-vps tenant. `overrides` forces one table's terminal result (an
 * error, or a null page) so the lookup's throw and fallback paths are
 * reachable. `is` / `not` / `order` exist only for the gateway-token
 * lookup the vps path runs (revoked_at null, deployed_at set, newest first).
 */
function makeReplyDb(
  tables: Record<string, FakeReplyRow[]>,
  overrides: Record<string, { data?: unknown; error?: unknown }> = {}
) {
  type Filter = {
    op: "eq" | "neq" | "gt" | "ilike" | "is" | "not";
    column: string;
    value: unknown;
  };
  const calls: Array<{ table: string; name: string; args: unknown[] }> = [];
  const from = (table: string) => {
    const filters: Filter[] = [];
    let limit: number | null = null;
    let order: { column: string; ascending: boolean } | null = null;
    const override = overrides[table];
    const run = () => {
      let rows = [...(tables[table] ?? [])];
      for (const f of filters) {
        rows = rows.filter((row) => {
          const v = row[f.column];
          if (f.op === "eq") return v === f.value;
          if (f.op === "neq") return v !== f.value;
          if (f.op === "is") return v === f.value;
          if (f.op === "not") return v !== f.value;
          if (f.op === "gt") {
            return typeof v === "string" && typeof f.value === "string" && v > f.value;
          }
          if (f.op === "ilike") {
            const pattern = String(f.value).replace(/\\([%_\\])/g, "$1");
            return typeof v === "string" && v.toLowerCase() === pattern.toLowerCase();
          }
          return true;
        });
      }
      if (order) {
        const { column, ascending } = order;
        rows = [...rows].sort((a, b) => {
          const av = String(a[column] ?? "");
          const bv = String(b[column] ?? "");
          return ascending ? (av < bv ? -1 : av > bv ? 1 : 0) : av > bv ? -1 : av < bv ? 1 : 0;
        });
      }
      if (limit !== null) rows = rows.slice(0, limit);
      return rows;
    };
    const builder: Record<string, unknown> = {};
    builder["select"] = (...args: unknown[]) => {
      calls.push({ table, name: "select", args });
      return builder;
    };
    builder["eq"] = (column: string, value: unknown) => {
      calls.push({ table, name: "eq", args: [column, value] });
      filters.push({ op: "eq", column, value });
      return builder;
    };
    builder["neq"] = (column: string, value: unknown) => {
      calls.push({ table, name: "neq", args: [column, value] });
      filters.push({ op: "neq", column, value });
      return builder;
    };
    builder["gt"] = (column: string, value: unknown) => {
      calls.push({ table, name: "gt", args: [column, value] });
      filters.push({ op: "gt", column, value });
      return builder;
    };
    builder["ilike"] = (column: string, value: unknown) => {
      calls.push({ table, name: "ilike", args: [column, value] });
      filters.push({ op: "ilike", column, value });
      return builder;
    };
    builder["is"] = (column: string, value: unknown) => {
      calls.push({ table, name: "is", args: [column, value] });
      filters.push({ op: "is", column, value });
      return builder;
    };
    builder["not"] = (column: string, _op: string, value: unknown) => {
      calls.push({ table, name: "not", args: [column, _op, value] });
      filters.push({ op: "not", column, value });
      return builder;
    };
    builder["order"] = (column: string, opts: { ascending: boolean }) => {
      calls.push({ table, name: "order", args: [column, opts] });
      order = { column, ascending: opts.ascending };
      return builder;
    };
    builder["limit"] = (n: number) => {
      calls.push({ table, name: "limit", args: [n] });
      limit = n;
      return builder;
    };
    builder["maybeSingle"] = async () => {
      if (override) return { data: override.data ?? null, error: override.error ?? null };
      return { data: run()[0] ?? null, error: null };
    };
    builder["then"] = (resolve: (v: unknown) => unknown) => {
      if (override) {
        return Promise.resolve({
          data: override.data ?? null,
          error: override.error ?? null
        }).then(resolve);
      }
      return Promise.resolve({ data: run(), error: null }).then(resolve);
    };
    return builder;
  };
  return { db: { from }, calls };
}

const REPLY_BIZ = "11111111-1111-4111-8111-111111111111";
const REPLY_PHONE = "+16025550111";
const REPLY_EMAIL = "sam@example.com";

function smsRow(id: string, createdAtMs: number) {
  return {
    id,
    business_id: REPLY_BIZ,
    customer_e164: REPLY_PHONE,
    created_at: new Date(createdAtMs).toISOString()
  };
}

function emailRow(id: string, createdAtMs: number, from = REPLY_EMAIL) {
  return {
    id,
    business_id: REPLY_BIZ,
    direction: "inbound",
    from_email: from,
    created_at: new Date(createdAtMs).toISOString()
  };
}

/** An SMS row carrying a Telnyx webhook envelope for the reply text. */
function smsPayloadRow(id: string, createdAtMs: number, text: string) {
  return {
    id,
    business_id: REPLY_BIZ,
    customer_e164: REPLY_PHONE,
    created_at: new Date(createdAtMs).toISOString(),
    payload: { data: { payload: { text } } }
  };
}

/** An email row carrying the body preview the classifier reads. */
function emailPreviewRow(id: string, createdAtMs: number, bodyPreview: string | null) {
  return { ...emailRow(id, createdAtMs), body_preview: bodyPreview };
}

function replyDb(
  sms: FakeReplyRow[] = [],
  email: FakeReplyRow[] = [],
  overrides: Record<string, { data?: unknown; error?: unknown }> = {}
) {
  return makeReplyDb(
    {
      businesses: [{ id: REPLY_BIZ, data_residency_mode: "supabase" }],
      sms_inbound_jobs: sms,
      email_log: email
    },
    overrides
  );
}

// A vps tenant: the email path reads from their box through the gateway,
// never the central table. A separate business id keeps the residency mode
// cache (30s, per business) from handing this test the supabase mode an
// earlier test cached for REPLY_BIZ.
const REPLY_BIZ_VPS = "22222222-2222-4222-8222-222222222222";

function vpsReplyDb() {
  return makeReplyDb({
    businesses: [{ id: REPLY_BIZ_VPS, data_residency_mode: "vps" }],
    vps_gateway_tokens: [
      {
        business_id: REPLY_BIZ_VPS,
        token: "tok-1",
        revoked_at: null,
        deployed_at: "2026-06-01T00:00:00.000Z",
        created_at: "2026-06-01T00:00:00.000Z"
      }
    ],
    sms_inbound_jobs: [],
    email_log: []
  });
}

/** Stand in for the tenant's box: answers the gateway select with `rows`. */
function stubGateway(rows: Array<Record<string, unknown>>) {
  const calls: Array<{ url: string; body: unknown }> = [];
  const fetchMock = vi.fn(async (url: string, init: { body?: string }) => {
    calls.push({ url, body: init.body ? (JSON.parse(init.body) as unknown) : null });
    return { ok: true, json: async () => ({ ok: true, rows }) };
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, calls };
}

describe("pause trigger: the opening reply is excluded by its row id", () => {
  const dayMs = 24 * 60 * 60_000;
  const anchor = Date.parse("2026-06-15T22:00:00.000Z");
  // One touch already sent, the next (an email) is pending.
  const sentOne = () =>
    state({ anchorMs: anchor, index: 1, smsCount: 1, lastSmsMs: anchor + 180 * 60_000 });
  // The opening reply arrives 3h after the anchor; the pause is stamped 60s
  // later, so the pause starts at the stamp. The opening row itself is
  // inserted AFTER the stamp (the old write order): its created_at is past
  // the pause start, so only the recorded trigger id can exclude it.
  const openingReplyAt = anchor + 3 * 60 * 60_000;
  const pauseWriteAt = openingReplyAt + 60_000;
  const recordedPauseUntilMs = pauseWriteAt + 5 * dayMs;
  const cutoffMs = Math.max(anchor, responsePauseStartedAtMs(recordedPauseUntilMs, 5));
  const wakeMs = recordedPauseUntilMs + 60 * 60_000;

  it("the pause start is the stamp, and the late opening row falls after it", () => {
    expect(cutoffMs).toBe(pauseWriteAt);
    expect(pauseWriteAt + 30_000 > cutoffMs).toBe(true);
  });

  it("a late-inserted opening SMS reply is excluded by its trigger id", async () => {
    const { db, calls } = replyDb([smsRow("sms-opening", pauseWriteAt + 30_000)]);
    const found = await followUpHumanReplied(
      db,
      REPLY_BIZ,
      REPLY_PHONE,
      REPLY_EMAIL,
      cutoffMs,
      { sms: "sms-opening" }
    );
    expect(found).toBeNull();
    expect(
      calls.some(
        (c) =>
          c.table === "sms_inbound_jobs" &&
          c.name === "neq" &&
          c.args[0] === "id" &&
          c.args[1] === "sms-opening"
      )
    ).toBe(true);
  });

  it("the same late SMS insert counts without a trigger (the pre-trigger behavior)", async () => {
    const { db } = replyDb([smsRow("sms-opening", pauseWriteAt + 30_000)]);
    expect(await followUpHumanReplied(db, REPLY_BIZ, REPLY_PHONE, REPLY_EMAIL, cutoffMs)).toEqual({
      channel: "sms",
      id: "sms-opening",
      createdAtMs: pauseWriteAt + 30_000
    });
  });

  it("a late-inserted opening email reply is excluded by its trigger id", async () => {
    const { db, calls } = replyDb([], [emailRow("email-opening", pauseWriteAt + 30_000)]);
    const found = await followUpHumanReplied(
      db,
      REPLY_BIZ,
      null,
      REPLY_EMAIL,
      cutoffMs,
      { email: "email-opening" }
    );
    expect(found).toBeNull();
    expect(
      calls.some(
        (c) =>
          c.table === "email_log" &&
          c.name === "neq" &&
          c.args[0] === "id" &&
          c.args[1] === "email-opening"
      )
    ).toBe(true);
  });

  it("the same late email insert counts without a trigger", async () => {
    const { db } = replyDb([], [emailRow("email-opening", pauseWriteAt + 30_000)]);
    expect(await followUpHumanReplied(db, REPLY_BIZ, null, REPLY_EMAIL, cutoffMs)).toEqual({
      channel: "email",
      id: "email-opening",
      createdAtMs: pauseWriteAt + 30_000
    });
  });

  it("a genuinely new reply mid-pause still counts, trigger or not", async () => {
    const { db } = replyDb([
      smsRow("sms-opening", pauseWriteAt + 30_000),
      smsRow("sms-second", openingReplyAt + 2 * dayMs)
    ]);
    expect(
      await followUpHumanReplied(db, REPLY_BIZ, REPLY_PHONE, REPLY_EMAIL, cutoffMs, {
        sms: "sms-opening"
      })
    ).toEqual({ channel: "sms", id: "sms-second", createdAtMs: openingReplyAt + 2 * dayMs });
  });

  it("a reply from before the pause never counts", async () => {
    const { db } = replyDb([smsRow("sms-old", anchor - 60 * 60_000)]);
    expect(
      await followUpHumanReplied(db, REPLY_BIZ, REPLY_PHONE, REPLY_EMAIL, cutoffMs, {})
    ).toBeNull();
    expect(await followUpHumanReplied(db, REPLY_BIZ, REPLY_PHONE, REPLY_EMAIL, cutoffMs)).toBeNull();
  });

  it("trigger helpers round-trip, merge across channels, and ignore junk", () => {
    const vars: Record<string, unknown> = {};
    expect(readResponsePauseTrigger(vars)).toEqual({});
    writeResponsePauseTrigger(vars, "sms", "sms-opening");
    expect(readResponsePauseTrigger(vars)).toEqual({ sms: "sms-opening" });
    expect(vars[RESPONSE_PAUSE_TRIGGER_VAR]).toBe(JSON.stringify({ sms: "sms-opening" }));
    writeResponsePauseTrigger(vars, "email", "email-opening");
    expect(readResponsePauseTrigger(vars)).toEqual({
      sms: "sms-opening",
      email: "email-opening"
    });
    // An empty id records nothing; a later id on the same channel replaces.
    writeResponsePauseTrigger(vars, "sms", "");
    expect(readResponsePauseTrigger(vars)).toEqual({
      sms: "sms-opening",
      email: "email-opening"
    });
    writeResponsePauseTrigger(vars, "sms", "sms-second");
    expect(readResponsePauseTrigger(vars)).toEqual({
      sms: "sms-second",
      email: "email-opening"
    });
    vars[RESPONSE_PAUSE_TRIGGER_VAR] = "not json";
    expect(readResponsePauseTrigger(vars)).toEqual({});
    vars[RESPONSE_PAUSE_TRIGGER_VAR] = "null";
    expect(readResponsePauseTrigger(vars)).toEqual({});
    vars[RESPONSE_PAUSE_TRIGGER_VAR] = "5";
    expect(readResponsePauseTrigger(vars)).toEqual({});
    vars[RESPONSE_PAUSE_TRIGGER_VAR] = JSON.stringify({ sms: 42, email: null, other: "x" });
    expect(readResponsePauseTrigger(vars)).toEqual({});
    vars[RESPONSE_PAUSE_TRIGGER_VAR] = JSON.stringify({ sms: "sms-only" });
    expect(readResponsePauseTrigger(vars)).toEqual({ sms: "sms-only" });
  });

  it("wake at the original pause end sends the next touch: one reply, one 5-day pause", async () => {
    const cadence = hqDecayCadence();
    const vars: Record<string, unknown> = {};
    writeResponsePauseMs(vars, recordedPauseUntilMs);
    writeResponsePauseTrigger(vars, "sms", "sms-opening");
    const { db } = replyDb([smsRow("sms-opening", pauseWriteAt + 30_000)]);
    // The step's backstop lookup, with the trigger the inbound write recorded.
    const found = await followUpHumanReplied(
      db,
      REPLY_BIZ,
      REPLY_PHONE,
      REPLY_EMAIL,
      cutoffMs,
      readResponsePauseTrigger(vars)
    );
    expect(found).toBeNull();
    // Nothing found, so the step stamps nothing new: the pause still ends
    // at the original end, and the decision sends the next touch.
    const resumed = decideFollowUp({
      cadence,
      state: sentOne(),
      facts: facts({
        nowMs: wakeMs,
        humanReplied: found !== null,
        pausedUntilMs: recordedPauseUntilMs
      })
    });
    expect(resumed.action).toBe("send_email");
    if (resumed.action !== "send_email") return;
    expect(resumed.body).toContain(SIGNUP);
    expect(resumed.state.index).toBe(2);
    expect(cadenceIdempotencySuffix(sentOne(), resumed)).toBe("t1");
  });

  it("without the trigger the same wake re-pauses: the 10-day bug, reproduced", async () => {
    const cadence = hqDecayCadence();
    const vars: Record<string, unknown> = {};
    writeResponsePauseMs(vars, recordedPauseUntilMs);
    const { db } = replyDb([smsRow("sms-opening", pauseWriteAt + 30_000)]);
    const found = await followUpHumanReplied(
      db,
      REPLY_BIZ,
      REPLY_PHONE,
      REPLY_EMAIL,
      cutoffMs,
      readResponsePauseTrigger(vars)
    );
    expect(found).toEqual({
      channel: "sms",
      id: "sms-opening",
      createdAtMs: pauseWriteAt + 30_000
    });
    // The step extends the pause from the reply's created_at, not this
    // wake, so the decision defers on the new pause instead of sending
    // the next touch. The new pause ends ~30s past the recorded end, so
    // the wake here is just before the recorded end, still inside it.
    if (!found) throw new Error("expected the opening reply");
    const pausedUntilMs = Math.max(
      recordedPauseUntilMs,
      responsePauseUntilMs(found.createdAtMs, 5)
    );
    expect(pausedUntilMs).toBe(recordedPauseUntilMs + 30_000);
    const earlyWakeMs = recordedPauseUntilMs - 60_000;
    const deferred = decideFollowUp({
      cadence,
      state: sentOne(),
      facts: facts({ nowMs: earlyWakeMs, humanReplied: found !== null, pausedUntilMs })
    });
    expect(deferred).toMatchObject({
      action: "defer",
      reason: "paused",
      resumeAtMs: recordedPauseUntilMs + 30_000
    });
    if (deferred.action !== "defer") return;
    expect(deferred.state.index).toBe(1);
  });

  it("a wake days after the reply pauses from the reply, not the wake", async () => {
    // Round 18, item 7: the backstop pause starts at the reply's
    // created_at, so a run that wakes days late does not stretch the
    // pause by those days.
    const lateWakeMs = recordedPauseUntilMs + 3 * dayMs;
    const { db } = replyDb([smsRow("sms-opening", pauseWriteAt + 30_000)]);
    const found = await followUpHumanReplied(db, REPLY_BIZ, REPLY_PHONE, REPLY_EMAIL, cutoffMs, {});
    expect(found).toEqual({ channel: "sms", id: "sms-opening", createdAtMs: pauseWriteAt + 30_000 });
    if (!found) throw new Error("expected the opening reply");
    // The pause runs 5 days from the reply, not from the late wake: it
    // ends ~30s past the recorded end, not 3 days past it.
    const pausedUntilMs = Math.max(
      recordedPauseUntilMs,
      responsePauseUntilMs(found.createdAtMs, 5)
    );
    expect(pausedUntilMs).toBe(recordedPauseUntilMs + 30_000);
    expect(pausedUntilMs).toBeLessThan(lateWakeMs);
  });

  it("a reply row with no usable created_at reads as 0", async () => {
    // Round 18, item 7: createdAtMs is 0 when the row carries none or
    // junk, so the backstop falls back to the wake for that reply.
    const { db } = replyDb([
      {
        id: "sms-junk",
        business_id: REPLY_BIZ,
        customer_e164: REPLY_PHONE,
        created_at: "not a date"
      }
    ]);
    expect(await followUpHumanReplied(db, REPLY_BIZ, REPLY_PHONE, REPLY_EMAIL, cutoffMs, {})).toEqual(
      { channel: "sms", id: "sms-junk", createdAtMs: 0 }
    );
    const vps = vpsReplyDb();
    try {
      const noDate = stubGateway([{ id: "email-vps-nodate" }]);
      expect(
        await followUpHumanReplied(vps.db, REPLY_BIZ_VPS, null, REPLY_EMAIL, cutoffMs, {})
      ).toEqual({ channel: "email", id: "email-vps-nodate", createdAtMs: 0 });
      expect(noDate.fetchMock).toHaveBeenCalledTimes(1);
      const emptyDate = stubGateway([{ id: "email-vps-empty", created_at: "" }]);
      expect(
        await followUpHumanReplied(vps.db, REPLY_BIZ_VPS, null, REPLY_EMAIL, cutoffMs, {})
      ).toEqual({ channel: "email", id: "email-vps-empty", createdAtMs: 0 });
      expect(emptyDate.fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("wake at the original pause end sends the next touch on the email path too", async () => {
    const cadence = hqDecayCadence();
    const vars: Record<string, unknown> = {};
    writeResponsePauseMs(vars, recordedPauseUntilMs);
    writeResponsePauseTrigger(vars, "email", "email-opening");
    const { db } = replyDb([], [emailRow("email-opening", pauseWriteAt + 30_000)]);
    const found = await followUpHumanReplied(
      db,
      REPLY_BIZ,
      null,
      REPLY_EMAIL,
      cutoffMs,
      readResponsePauseTrigger(vars)
    );
    expect(found).toBeNull();
    const resumed = decideFollowUp({
      cadence,
      state: sentOne(),
      facts: facts({
        nowMs: wakeMs,
        humanReplied: found !== null,
        pausedUntilMs: recordedPauseUntilMs
      })
    });
    expect(resumed.action).toBe("send_email");
    if (resumed.action !== "send_email") return;
    expect(resumed.state.index).toBe(2);
  });

  it("a lookup error throws so the run retries instead of texting", async () => {
    const smsDown = replyDb([], [], { sms_inbound_jobs: { error: { message: "sms down" } } });
    await expect(
      followUpHumanReplied(smsDown.db, REPLY_BIZ, REPLY_PHONE, REPLY_EMAIL, cutoffMs)
    ).rejects.toThrow("follow-up reply lookup: sms down");
    const emailDown = replyDb([], [], { email_log: { error: { message: "email down" } } });
    await expect(
      followUpHumanReplied(emailDown.db, REPLY_BIZ, null, REPLY_EMAIL, cutoffMs)
    ).rejects.toThrow("follow-up email reply lookup: email down");
  });

  it("a null page reads as no reply", async () => {
    const smsNull = replyDb([], [], { sms_inbound_jobs: { data: null } });
    expect(
      await followUpHumanReplied(smsNull.db, REPLY_BIZ, REPLY_PHONE, REPLY_EMAIL, cutoffMs)
    ).toBeNull();
    const emailNull = replyDb([], [], { email_log: { data: null } });
    expect(
      await followUpHumanReplied(emailNull.db, REPLY_BIZ, null, REPLY_EMAIL, cutoffMs)
    ).toBeNull();
  });

  it("no email on file skips the email lookup", async () => {
    const { db } = replyDb([]);
    expect(await followUpHumanReplied(db, REPLY_BIZ, REPLY_PHONE, "", cutoffMs)).toBeNull();
  });

  it("a vps tenant reads the reply from their box, not the central table", async () => {
    const { db } = vpsReplyDb();
    const gateway = stubGateway([
      { id: "email-vps", created_at: new Date(pauseWriteAt + 30_000).toISOString() }
    ]);
    try {
      const found = await followUpHumanReplied(
        db,
        REPLY_BIZ_VPS,
        null,
        REPLY_EMAIL,
        cutoffMs,
        {}
      );
      expect(found).toEqual({
        channel: "email",
        id: "email-vps",
        createdAtMs: pauseWriteAt + 30_000
      });
      expect(gateway.fetchMock).toHaveBeenCalledTimes(1);
      expect(gateway.calls[0]?.url).toContain("/v1/select");
      const sent = gateway.calls[0]?.body as { table?: string; filters?: unknown[] };
      expect(sent.table).toBe("email_log");
      expect(
        (sent.filters ?? []).some(
          (f) => (f as { column?: string }).column === "id"
        )
      ).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a vps tenant excludes the trigger row by id in the gateway request", async () => {
    const { db } = vpsReplyDb();
    // The gateway applies the filters: with the trigger excluded it returns
    // no rows, so the opening reply does not count as a new reply.
    const gateway = stubGateway([]);
    try {
      const found = await followUpHumanReplied(
        db,
        REPLY_BIZ_VPS,
        null,
        REPLY_EMAIL,
        cutoffMs,
        { email: "email-opening" }
      );
      expect(found).toBeNull();
      const sent = gateway.calls[0]?.body as { filters?: Array<Record<string, unknown>> };
      expect(sent.filters).toContainEqual({ column: "id", op: "neq", value: "email-opening" });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("o6i7: followUpHumanReplied returns the newest reply across channels", () => {
  const dayMs = 24 * 60 * 60_000;
  const anchor = Date.parse("2026-06-15T22:00:00.000Z");
  const oldAt = anchor + 60 * 60_000;
  const freshAt = anchor + 2 * dayMs;

  it("an old and a fresh SMS: the newest wins even when the mock returns the old one first", async () => {
    // The lookup used limit(1) with no ordering, so the row the store
    // returned first won: an old reply could stand in for a fresh one
    // and nurture could send right after the lead answered.
    const { db, calls } = replyDb([smsRow("sms-old", oldAt), smsRow("sms-fresh", freshAt)]);
    expect(await followUpHumanReplied(db, REPLY_BIZ, REPLY_PHONE, REPLY_EMAIL, anchor)).toEqual({
      channel: "sms",
      id: "sms-fresh",
      createdAtMs: freshAt
    });
    expect(
      calls.some(
        (c) =>
          c.table === "sms_inbound_jobs" &&
          c.name === "order" &&
          c.args[0] === "created_at" &&
          (c.args[1] as { ascending: boolean }).ascending === false
      )
    ).toBe(true);
  });

  it("an older SMS with a newer email: the email wins", async () => {
    // SMS was checked first and returned at once, so a newer email
    // reply never counted.
    const { db } = replyDb([smsRow("sms-old", oldAt)], [emailRow("email-new", freshAt)]);
    expect(await followUpHumanReplied(db, REPLY_BIZ, REPLY_PHONE, REPLY_EMAIL, anchor)).toEqual({
      channel: "email",
      id: "email-new",
      createdAtMs: freshAt
    });
  });

  it("a same-instant SMS and email tie goes to the SMS", async () => {
    // Same tie-break as the not-interested classifier: the SMS wins.
    const { db } = replyDb([smsRow("sms-tie", freshAt)], [emailRow("email-tie", freshAt)]);
    expect(await followUpHumanReplied(db, REPLY_BIZ, REPLY_PHONE, REPLY_EMAIL, anchor)).toEqual({
      channel: "sms",
      id: "sms-tie",
      createdAtMs: freshAt
    });
  });

  it("a vps tenant orders the box read newest-first too", async () => {
    const { db } = vpsReplyDb();
    const gateway = stubGateway([
      { id: "email-vps", created_at: new Date(freshAt).toISOString() }
    ]);
    try {
      expect(
        await followUpHumanReplied(db, REPLY_BIZ_VPS, null, REPLY_EMAIL, anchor, {})
      ).toEqual({ channel: "email", id: "email-vps", createdAtMs: freshAt });
      const sent = gateway.calls[0]?.body as { order?: Array<Record<string, unknown>> };
      expect(sent.order).toEqual([{ column: "created_at", ascending: false }]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("o6i3/o5mi: the backstop stamps a finite pause from the wake", () => {
  const dayMs = 24 * 60 * 60_000;
  const anchor = Date.parse("2026-06-15T22:00:00.000Z");
  const replyAt = anchor + 2 * 60 * 60_000;
  const pauseDays = 5;
  // A finite pauseOnResponse cadence, one touch already sent.
  const sentOne = () =>
    state({ anchorMs: anchor, index: 1, smsCount: 1, lastSmsMs: anchor + 180 * 60_000 });

  it("the stamp helper measures nurture from the reply and a finite flow from the wake", () => {
    expect(responsePauseStampFromMs(true, replyAt, replyAt + 10 * dayMs)).toBe(replyAt);
    expect(responsePauseStampFromMs(true, 0, replyAt + 10 * dayMs)).toBe(replyAt + 10 * dayMs);
    expect(responsePauseStampFromMs(false, replyAt, replyAt + 10 * dayMs)).toBe(
      replyAt + 10 * dayMs
    );
    expect(responsePauseStampFromMs(false, 0, replyAt + 10 * dayMs)).toBe(replyAt + 10 * dayMs);
  });

  it("a late wake on a finite pauseOnResponse flow defers as paused, on the decision itself", async () => {
    // The reply is 10 days old, older than the 5-day pause, and no
    // pause was ever stamped. A reply-anchored stamp would already be
    // expired at this wake, so the series would end as human_replied.
    // The wake-anchored stamp still defers for the full pause.
    const cadence = hqDecayCadence();
    const wakeMs = replyAt + 10 * dayMs;
    const { db } = replyDb([smsRow("sms-old", replyAt)]);
    const found = await followUpHumanReplied(db, REPLY_BIZ, REPLY_PHONE, REPLY_EMAIL, anchor, {});
    expect(found).toEqual({ channel: "sms", id: "sms-old", createdAtMs: replyAt });
    if (!found) throw new Error("expected the old reply");
    const pausedUntilMs = Math.max(
      0,
      responsePauseUntilMs(responsePauseStampFromMs(false, found.createdAtMs, wakeMs), pauseDays)
    );
    expect(pausedUntilMs).toBe(wakeMs + pauseDays * dayMs);
    const deferred = decideFollowUp({
      cadence,
      state: sentOne(),
      facts: facts({
        nowMs: wakeMs,
        humanReplied: found !== null,
        humanReplyAtMs: found.createdAtMs,
        pausedUntilMs,
        pauseDays
      })
    });
    expect(deferred).toMatchObject({ action: "defer", reason: "paused" });
    if (deferred.action !== "defer") return;
    expect(deferred.resumeAtMs).toBe(pausedUntilMs);
    expect(deferred.state.index).toBe(1);
    // The contrast: stamped from the reply, the pause already ended,
    // so the same wake ends the series as human_replied instead.
    const replyAnchoredMs = responsePauseUntilMs(found.createdAtMs, pauseDays);
    expect(replyAnchoredMs).toBeLessThan(wakeMs);
    expect(
      decideFollowUp({
        cadence,
        state: sentOne(),
        facts: facts({
          nowMs: wakeMs,
          humanReplied: true,
          humanReplyAtMs: found.createdAtMs,
          pausedUntilMs: replyAnchoredMs,
          pauseDays
        })
      })
    ).toMatchObject({ action: "done", reason: "human_replied" });
  });
});

describe("nurture pause: the opening reply does not count again after the pause", () => {
  const dayMs = 24 * 60 * 60_000;
  const anchor = Date.parse("2026-06-15T22:00:00.000Z");
  // A nurture flow sets no pauseOnResponse, so the backstop stamps the
  // pause with the 5-day nurture default. The opening reply arrives 2h
  // after the anchor; the pause is stamped at the next wake, 1h later.
  // No trigger is recorded (a pause stamped before triggers were kept),
  // so the time cutoff is the only guard: it must be the pause start.
  const openingReplyAt = anchor + 2 * 60 * 60_000;
  const pauseWriteAt = openingReplyAt + 60 * 60_000;
  const recordedPauseUntilMs = pauseWriteAt + 5 * dayMs;

  it("the effective nurture days put the pause start at the stamp", () => {
    expect(responsePauseStartedAtMs(recordedPauseUntilMs, NURTURE_DEFAULT_PAUSE_DAYS)).toBe(
      pauseWriteAt
    );
    expect(responsePauseStartedAtMs(recordedPauseUntilMs, null)).toBe(0);
  });

  it("the opening reply is not found at the pause-end wake", async () => {
    const { db } = replyDb([smsRow("sms-opening", openingReplyAt)]);
    const cutoffMs = Math.max(
      anchor,
      responsePauseStartedAtMs(recordedPauseUntilMs, NURTURE_DEFAULT_PAUSE_DAYS)
    );
    expect(
      await followUpHumanReplied(db, REPLY_BIZ, REPLY_PHONE, REPLY_EMAIL, cutoffMs, {})
    ).toBeNull();
  });

  it("the same reply counts again when the cutoff uses the flow-only days", async () => {
    // The bug mode, pinned so the contrast is explicit: with the flow-only
    // days (null, no pauseOnResponse) the cutoff is 0, the opener counts
    // again, and the series re-pauses forever instead of resuming.
    const { db } = replyDb([smsRow("sms-opening", openingReplyAt)]);
    const cutoffMs = Math.max(anchor, responsePauseStartedAtMs(recordedPauseUntilMs, null));
    expect(
      await followUpHumanReplied(db, REPLY_BIZ, REPLY_PHONE, REPLY_EMAIL, cutoffMs, {})
    ).toEqual({ channel: "sms", id: "sms-opening", createdAtMs: openingReplyAt });
  });
});

describe("latest reply classification: only the newer reply counts", () => {
  const anchor = Date.parse("2026-06-15T22:00:00.000Z");
  const hour = 60 * 60_000;
  const check = (db: unknown, dial: string | null = REPLY_PHONE, email = REPLY_EMAIL) =>
    followUpLatestReplyNotInterested(
      db as never,
      REPLY_BIZ,
      dial,
      email,
      anchor
    );

  it("a refusal by text followed by re-engaging by email is not a refusal", async () => {
    // Round 18, item 5: only the newer reply classifies. The older text
    // refusal must not end the series once the lead re-engages by email.
    const { db } = replyDb(
      [smsPayloadRow("sms-refusal", anchor + hour, "Stop texting me, I am not interested")],
      [emailPreviewRow("email-warm", anchor + 2 * hour, "Sounds great, let's talk Tuesday.")]
    );
    expect(await check(db)).toBe(false);
  });

  it("a re-engagement by text followed by a refusal by email is a refusal", async () => {
    const { db } = replyDb(
      [smsPayloadRow("sms-warm", anchor + hour, "Sounds great, let's talk Tuesday.")],
      [emailPreviewRow("email-refusal", anchor + 2 * hour, "Please unsubscribe me.")]
    );
    expect(await check(db)).toBe(true);
  });

  it("a refusal by text alone is a refusal", async () => {
    const { db } = replyDb([
      smsPayloadRow("sms-refusal", anchor + hour, "Stop texting me, I am not interested")
    ]);
    expect(await check(db)).toBe(true);
  });

  it("a refusal by email alone is a refusal", async () => {
    const { db } = replyDb(
      [],
      [emailPreviewRow("email-refusal", anchor + hour, "Please unsubscribe me.")]
    );
    expect(await check(db)).toBe(true);
  });

  it("a warm reply alone is not a refusal", async () => {
    const { db } = replyDb(
      [smsPayloadRow("sms-warm", anchor + hour, "Sounds great, let's talk Tuesday.")],
      [emailPreviewRow("email-warm", anchor + 2 * hour, "Yes, Tuesday works for me.")]
    );
    expect(await check(db)).toBe(false);
  });

  it("no replies is not a refusal", async () => {
    const { db } = replyDb([]);
    expect(await check(db)).toBe(false);
  });

  it("on a tie the SMS wins", async () => {
    const refusalSms = replyDb(
      [smsPayloadRow("sms-refusal", anchor + hour, "Stop texting me, I am not interested")],
      [emailPreviewRow("email-warm", anchor + hour, "Sounds great, let's talk Tuesday.")]
    );
    expect(await check(refusalSms.db)).toBe(true);
    const refusalEmail = replyDb(
      [smsPayloadRow("sms-warm", anchor + hour, "Sounds great, let's talk Tuesday.")],
      [emailPreviewRow("email-refusal", anchor + hour, "Please unsubscribe me.")]
    );
    expect(await check(refusalEmail.db)).toBe(false);
  });

  it("skips the SMS lookup with no dial, and the email lookup with no email", async () => {
    const { db } = replyDb(
      [smsPayloadRow("sms-refusal", anchor + hour, "Stop texting me, I am not interested")],
      [emailPreviewRow("email-refusal", anchor + 2 * hour, "Please unsubscribe me.")]
    );
    expect(await check(db, null)).toBe(true);
    expect(await check(db, REPLY_PHONE, "")).toBe(true);
  });

  it("a reply row with no payload does not count", async () => {
    const { db } = replyDb(
      [smsRow("sms-nopayload", anchor + hour)],
      [emailPreviewRow("email-warm", anchor + 2 * hour, "Sounds great, let's talk Tuesday.")]
    );
    expect(await check(db)).toBe(false);
  });

  it("an email preview of null reads as no reply", async () => {
    const { db } = replyDb([], [emailPreviewRow("email-null", anchor + hour, null)]);
    expect(await check(db)).toBe(false);
  });

  it("a null page reads as no reply", async () => {
    const smsNull = replyDb([], [], { sms_inbound_jobs: { data: null } });
    expect(await check(smsNull.db)).toBe(false);
    const emailNull = replyDb([], [], { email_log: { data: null } });
    expect(await check(emailNull.db)).toBe(false);
  });

  it("a lookup error throws so the run retries instead of texting", async () => {
    const smsDown = replyDb([], [], { sms_inbound_jobs: { error: { message: "sms down" } } });
    await expect(check(smsDown.db)).rejects.toThrow("follow-up reply text lookup: sms down");
    const emailDown = replyDb([], [], { email_log: { error: { message: "email down" } } });
    await expect(check(emailDown.db)).rejects.toThrow("follow-up email reply lookup: email down");
  });

  it("a vps tenant reads the latest email from their box, not the central table", async () => {
    const { db } = vpsReplyDb();
    try {
      const refusal = stubGateway([
        {
          id: "email-vps-refusal",
          created_at: new Date(anchor + hour).toISOString(),
          body_preview: "Please unsubscribe me."
        }
      ]);
      expect(
        await followUpLatestReplyNotInterested(db, REPLY_BIZ_VPS, null, REPLY_EMAIL, anchor)
      ).toBe(true);
      expect(refusal.fetchMock).toHaveBeenCalledTimes(1);
      const empty = stubGateway([]);
      expect(
        await followUpLatestReplyNotInterested(db, REPLY_BIZ_VPS, null, REPLY_EMAIL, anchor)
      ).toBe(false);
      expect(empty.fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("runtime state and contact checks", () => {
  it("round-trips the counters and ignores junk", () => {
    const vars: Record<string, string> = {};
    writeCadenceState(vars, "s_cadence", {
      index: 3,
      anchorMs: 10,
      openingEmailSent: true,
      smsCount: 2,
      lastSmsMs: 40,
      lastEmailMs: null,
      rotation: 0,
      nurtureOwner: null,
      nurtureTagPresent: null,
      lastNurtureMessage: null
    });
    expect(readCadenceState(vars, "s_cadence")).toMatchObject({
      index: 3,
      anchorMs: 10,
      openingEmailSent: true,
      smsCount: 2,
      lastSmsMs: 40,
      lastEmailMs: null
    });
    writeCadenceState(vars, "s_cadence", {
      ...emptyCadenceState(),
      lastEmailMs: 50
    });
    expect(readCadenceState(vars, "s_cadence").lastEmailMs).toBe(50);
    writeCadenceState(vars, "s_cadence", emptyCadenceState());
    expect(vars.__fu_s_cadence_last_sms).toBeUndefined();
    expect(readCadenceState({ __fu_s_cadence_index: 4, __fu_s_cadence_open_email: 1 }, "s_cadence").index).toBe(
      4
    );
    expect(
      readCadenceState(
        {
          __fu_s_cadence_index: "nope",
          __fu_s_cadence_anchor: -5,
          __fu_s_cadence_last_sms: "",
          __fu_s_cadence_last_email: "0"
        },
        "s_cadence"
      )
    ).toMatchObject({ index: 0, anchorMs: 0, lastSmsMs: null, lastEmailMs: null });
  });

  it("accepts a real phone or email and rejects the empty sentinels", () => {
    expect(usablePhone("+1 (602) 555-0100")).toBe(true);
    expect(usablePhone("none")).toBe(false);
    expect(usablePhone("")).toBe(false);
    expect(usablePhone("123")).toBe(false);
    expect(usablePhone("1234567890123456")).toBe(false);
    expect(usableEmail("Lead <a@example.com>".includes("@") ? "a@example.com" : "")).toBe(true);
    expect(usableEmail("none")).toBe(false);
    expect(usableEmail("not-an-email")).toBe(false);
    expect(usableEmail("")).toBe(false);
  });
});

describe("cadence send identity", () => {
  const cadence = hqDecayCadence();
  const anchor = Date.parse("2026-06-15T22:00:00.000Z");

  it("keeps one key per touch, with a separate key for the opening email", () => {
    const prior = state();
    const opening = decideFollowUp({
      cadence,
      state: prior,
      facts: facts({ hasPhone: false })
    });
    expect(opening.action).toBe("send_email");
    if (opening.action !== "send_email") return;
    expect(cadenceIdempotencySuffix(prior, opening)).toBe("open");

    const smsPrior = state({ anchorMs: anchor });
    expect(
      cadenceIdempotencySuffix(smsPrior, {
        action: "send_sms",
        body: "hi",
        state: state({ index: 1, anchorMs: anchor, smsCount: 1 })
      })
    ).toBe("t0");

    const again = state({ index: 2, openingEmailSent: true });
    expect(
      cadenceIdempotencySuffix(again, {
        action: "send_email",
        subject: "s",
        body: "b",
        state: state({ index: 3, openingEmailSent: true })
      })
    ).toBe("t2");
    expect(
      cadenceIdempotencySuffix(state({ index: 2 }), {
        action: "send_email",
        subject: "s",
        body: "b",
        state: state({ index: 2, openingEmailSent: false })
      })
    ).toBe("t2");
    expect(
      cadenceIdempotencySuffix(state({ index: 2 }), {
        action: "send_email",
        subject: "s",
        body: "b",
        state: state({ index: 4, openingEmailSent: true })
      })
    ).toBe("t2");
  });

  it("uses the first name, then the first word of the full name", () => {
    expect(cadenceGreetingName(" Ada ", "Lane")).toBe("Ada");
    expect(cadenceGreetingName("", "Ada Lane")).toBe("Ada");
    expect(cadenceGreetingName("none", "{Ada} Lane")).toBe("Ada");
    expect(cadenceGreetingName("NONE", "none")).toBe("");
    expect(cadenceGreetingName("  ", "")).toBe("");
    expect(cadenceGreetingName("none", "  ")).toBe("");
    expect(cadenceGreetingName("Top", "Ada Lane")).toBe("Ada");
    expect(cadenceGreetingName("A", "A & A")).toBe("");
    expect(cadenceGreetingName("", "Top Choice Roofing")).toBe("");
    expect(cadenceGreetingName("María", "María de la Cruz")).toBe("María");
  });
});

describe("continueAfterCadenceSend", () => {
  const cadence = hqDecayCadence();
  const anchor = Date.parse("2026-06-15T22:00:00.000Z");
  const facts = {
    nowMs: anchor,
    hasPhone: true,
    hasEmail: true,
    connected: false,
    humanReplied: false,
    optedOut: false,
    pausedUntilMs: 0,
    leadName: "Ada"
  };

  it("does not advance a failed send, and ends the series on opt-out", () => {
    const sentState = { ...emptyCadenceState(), anchorMs: anchor, index: 1 };
    expect(
      continueAfterCadenceSend({ cadence, sentState, facts, status: "failed" })
    ).toEqual({ kind: "retry" });
    expect(
      continueAfterCadenceSend({ cadence, sentState, facts, status: "opted_out" })
    ).toEqual({ kind: "finish", reason: "opted_out", state: sentState });
  });

  it("waits a minute when the next touch is also due, without counting that touch", () => {
    const now = anchor + 2880 * 60_000;
    const afterSms = {
      ...emptyCadenceState(),
      anchorMs: anchor,
      index: 1,
      smsCount: 1,
      lastSmsMs: now
    };
    const burstEmail = continueAfterCadenceSend({
      cadence,
      sentState: afterSms,
      facts: { ...facts, nowMs: now },
      status: "sent"
    });
    expect(burstEmail).toMatchObject({
      kind: "defer",
      reason: "burst",
      resumeAtMs: now + 60_000,
      state: afterSms
    });

    const afterEmail = {
      ...afterSms,
      index: 2,
      lastEmailMs: now,
      lastSmsMs: anchor + 180 * 60_000
    };
    const burstSms = continueAfterCadenceSend({
      cadence,
      sentState: afterEmail,
      facts: { ...facts, nowMs: now },
      status: "skipped"
    });
    expect(burstSms).toMatchObject({ kind: "defer", reason: "burst", state: afterEmail });
  });

  it("parks until the next touch, and finishes when the schedule is done", () => {
    const now = anchor + 180 * 60_000;
    const afterFirst = {
      ...emptyCadenceState(),
      anchorMs: anchor,
      index: 1,
      smsCount: 1,
      lastSmsMs: now
    };
    const parked = continueAfterCadenceSend({
      cadence,
      sentState: afterFirst,
      facts: { ...facts, nowMs: now },
      status: "sent"
    });
    expect(parked).toMatchObject({ kind: "defer", reason: "next_touch" });

    const done = continueAfterCadenceSend({
      cadence,
      sentState: {
        ...emptyCadenceState(),
        anchorMs: anchor,
        index: cadence.touches.length,
        openingEmailSent: true
      },
      facts: { ...facts, hasPhone: false, nowMs: now },
      status: "sent"
    });
    expect(done).toMatchObject({ kind: "finish", reason: "complete" });
  });
});

describe("wait-sequence hold backstop and held cadence (round 3)", () => {
  const dayMs = 24 * 60 * 60_000;
  const now = Date.parse("2026-06-20T22:00:00.000Z");

  it("re-reads the latest substantive SMS reply, skipping digit and tapback replies", async () => {
    const replyAt = now - 60_000;
    const { db } = replyDb([
      smsPayloadRow("job-substantive", replyAt, "We are away for the holidays"),
      smsPayloadRow("job-digit", now - 30_000, "1"),
      smsPayloadRow("job-tapback", now - 10_000, 'Liked "Your intro call is still open"')
    ]);
    expect(
      await followUpWaitSequenceReplyHold(db, REPLY_BIZ, REPLY_PHONE, "", now - dayMs, now)
    ).toEqual({
      untilMs: replyAt + 5 * dayMs,
      channel: "sms",
      id: "job-substantive",
      replyAtMs: replyAt,
      leadIdentity: REPLY_PHONE
    });
  });

  it("a reply at or before the run start, or older than the window, holds nothing", async () => {
    const runStart = now - 2 * dayMs;
    const { db } = replyDb([
      smsPayloadRow("job-trigger", runStart - 60_000, "Hi, tell me more"),
      smsPayloadRow("job-old", now - 6 * dayMs, "An older substantive reply")
    ]);
    expect(
      await followUpWaitSequenceReplyHold(db, REPLY_BIZ, REPLY_PHONE, "", runStart, now)
    ).toBeNull();
    // No identity at all: no lookup, no hold.
    expect(await followUpWaitSequenceReplyHold(db, REPLY_BIZ, null, "", 0, now)).toBeNull();
  });

  it("an email reply holds too, and the later channel wins", async () => {
    const smsAt = now - 2 * 60_000;
    const emailAt = now - 60_000;
    const { db } = replyDb(
      [smsPayloadRow("job-sms", smsAt, "Back next week")],
      [emailPreviewRow("log-email", emailAt, "Back next week, thanks")]
    );
    expect(
      await followUpWaitSequenceReplyHold(db, REPLY_BIZ, REPLY_PHONE, REPLY_EMAIL, 0, now)
    ).toMatchObject({ channel: "email", id: "log-email", untilMs: emailAt + 5 * dayMs });

    const tie = replyDb(
      [smsPayloadRow("job-sms", emailAt, "Back next week")],
      [emailPreviewRow("log-email", emailAt, "Back next week, thanks")]
    );
    expect(
      await followUpWaitSequenceReplyHold(tie.db, REPLY_BIZ, REPLY_PHONE, REPLY_EMAIL, 0, now)
    ).toMatchObject({ channel: "sms", id: "job-sms" });
  });

  it("a vps tenant email reply is read from the box", async () => {
    const emailAt = now - 60_000;
    const { db } = vpsReplyDb();
    const gateway = stubGateway([
      {
        id: "log-vps",
        created_at: new Date(emailAt).toISOString(),
        body_preview: "Away until Monday"
      }
    ]);
    try {
      expect(
        await followUpWaitSequenceReplyHold(db, REPLY_BIZ_VPS, null, REPLY_EMAIL, 0, now)
      ).toMatchObject({ channel: "email", id: "log-vps", untilMs: emailAt + 5 * dayMs });
      expect(gateway.calls).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a lookup failure throws so the run retries instead of sending the nudge", async () => {
    const smsDown = replyDb([], [], {
      sms_inbound_jobs: { data: null, error: { message: "sms down" } }
    });
    await expect(
      followUpWaitSequenceReplyHold(smsDown.db, REPLY_BIZ, REPLY_PHONE, "", 0, now)
    ).rejects.toThrow("sms down");
    const emailDown = replyDb([], [], {
      email_log: { data: null, error: { message: "email down" } }
    });
    await expect(
      followUpWaitSequenceReplyHold(emailDown.db, REPLY_BIZ, null, REPLY_EMAIL, 0, now)
    ).rejects.toThrow("email down");
  });

  it("junk rows and null pages hold nothing", async () => {
    const junk = replyDb(
      [
        { ...smsRow("job-junk-date", now), created_at: "junk", payload: { text: "Hello there" } },
        { ...smsPayloadRow("job-no-payload", now - 1000, "Hello there"), payload: null },
        { ...smsPayloadRow("job-bad-id", now - 2000, "Hello there"), id: 7 },
        { ...smsPayloadRow("job-empty-id", now - 3000, "Hello there"), id: "" }
      ],
      [
        { ...emailPreviewRow("log-junk-date", now, "Hello there"), created_at: "junk" },
        { ...emailPreviewRow("log-no-body", now - 1000, null), body_preview: 7 },
        { ...emailPreviewRow("log-bad-id", now - 2000, "Hello there"), id: 7 }
      ]
    );
    expect(
      await followUpWaitSequenceReplyHold(junk.db, REPLY_BIZ, REPLY_PHONE, REPLY_EMAIL, 0, now)
    ).toBeNull();
    const nullPages = replyDb([], [], {
      sms_inbound_jobs: { data: null, error: null },
      email_log: { data: null, error: null }
    });
    expect(
      await followUpWaitSequenceReplyHold(
        nullPages.db,
        REPLY_BIZ,
        REPLY_PHONE,
        REPLY_EMAIL,
        0,
        now
      )
    ).toBeNull();
  });

  it("the cadence step honors the wait-sequence var as a pause and resumes after it", () => {
    const replyAt = now - dayMs;
    const waitUntil = replyAt + 5 * dayMs;
    const vars = { [WAIT_SEQUENCE_PAUSE_VAR]: String(waitUntil) };
    const recorded = cadenceRecordedPause(vars, null);
    expect(recorded.pausedUntilMs).toBe(waitUntil);
    // The reply cutoff is the hold start, so the opening reply (excluded
    // by its recorded trigger id as well) cannot end the series as
    // human_replied when the held cadence wakes.
    expect(recorded.replyCutoffMs).toBe(replyAt);

    const cadence = hqDecayCadence();
    const anchor = now - 3 * dayMs;
    const held = decideFollowUp({
      cadence,
      state: state({ anchorMs: anchor, index: 1, smsCount: 1, lastSmsMs: anchor }),
      facts: facts({ nowMs: now, humanReplied: true, pausedUntilMs: recorded.pausedUntilMs })
    });
    expect(held).toMatchObject({ action: "defer", reason: "paused" });
    const resumed = decideFollowUp({
      cadence,
      state: state({ anchorMs: anchor, index: 1, smsCount: 1, lastSmsMs: anchor }),
      facts: facts({
        nowMs: waitUntil + 60 * 60_000,
        humanReplied: false,
        pausedUntilMs: recorded.pausedUntilMs
      })
    });
    expect(resumed.action).not.toBe("done");
  });

  it("explicit and wait pauses combine by the later end and the later cutoff", () => {
    const explicitUntil = now + 2 * dayMs;
    const waitUntil = now + 4 * dayMs;
    const both = cadenceRecordedPause(
      {
        [RESPONSE_PAUSE_VAR]: String(explicitUntil),
        [WAIT_SEQUENCE_PAUSE_VAR]: String(waitUntil)
      },
      3
    );
    expect(both.pausedUntilMs).toBe(waitUntil);
    expect(both.replyCutoffMs).toBe(waitUntil - 5 * dayMs);
    expect(cadenceRecordedPause({}, null)).toEqual({ pausedUntilMs: 0, replyCutoffMs: 0 });
    const explicitOnly = cadenceRecordedPause(
      { [RESPONSE_PAUSE_VAR]: String(explicitUntil) },
      3
    );
    expect(explicitOnly).toEqual({
      pausedUntilMs: explicitUntil,
      replyCutoffMs: explicitUntil - 3 * dayMs
    });
  });
});
