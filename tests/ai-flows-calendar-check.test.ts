import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/calendar-tools/event-search", () => ({
  searchWorkspaceCalendars: vi.fn()
}));
import { AiFlowValidationError, parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import { calendarCheckForLead } from "@/lib/ai-flows/calendar-check";
import { clientFirstNameFromTitle } from "@/lib/ai-flows/calendar-client-name";
import { searchWorkspaceCalendars } from "@/lib/calendar-tools/event-search";
import {
  applyCalendarCheckResult,
  BOOKING_PRECHECK_BOOKED_VAR,
  BOOKING_PRECHECK_STAMP_VAR,
  CALENDAR_CHECK_NO,
  CALENDAR_CHECK_YES
} from "../supabase/functions/_shared/ai_flows/calendar_check";
import { planStep } from "../supabase/functions/_shared/ai_flows/steps";
import { simulateTestAction } from "../supabase/functions/_shared/ai_flows/test_mode";
import type { FlowStep } from "../supabase/functions/_shared/ai_flows/types";
import {
  CALENDAR_CHECK_STEP_ID,
  CLINIC_OWNER_BOOKING_URL,
  CLINIC_PATIENT_BOOKING_URL,
  FB_PATIENT_BOOKING_URL,
  insertCalendarCheck,
  isClinicSheetFlow,
  memoryFactPatch,
  morningConnectEmail,
  morningConnectSms,
  normalizeClinicMissedCallTexts,
  patchBaFitnessFlow,
  patchMorningConnectDefinition,
  QUINN_MISSED_CALL_SMS,
  stripMisspelledBookingLink,
  textHasMisspelledBookingLink
} from "@/lib/ai-flows/bafitness-flow-patch";

const BIZ = "11111111-1111-4111-8111-111111111111";

describe("clientFirstNameFromTitle", () => {
  it("reads the first name out of a Connect title", () => {
    expect(clientFirstNameFromTitle("Connect - Jane Smith")).toBe("Jane");
    expect(clientFirstNameFromTitle("connect with Maria")).toBe("Maria");
    expect(clientFirstNameFromTitle("Jane Smith Connect")).toBe("Jane");
    expect(clientFirstNameFromTitle("O'Brien Connect")).toBe("O'Brien");
    expect(clientFirstNameFromTitle("Jane's Connect")).toBe("Jane");
    expect(clientFirstNameFromTitle("'Ann Connect")).toBe("Ann");
    expect(clientFirstNameFromTitle("A Jane Connect")).toBe("Jane");
  });

  it("ignores a title that is only the event type", () => {
    expect(clientFirstNameFromTitle("Morning Connect")).toBe("");
    expect(clientFirstNameFromTitle("GLP-1 Connect")).toBe("");
    expect(clientFirstNameFromTitle("Session")).toBe("");
  });

  it("falls back to a real guest name, and skips placeholders", () => {
    expect(clientFirstNameFromTitle("Connect", "Pat Guest")).toBe("Pat");
    expect(clientFirstNameFromTitle("Session", "No Phone")).toBe("");
    expect(clientFirstNameFromTitle("Connect", "there")).toBe("");
    expect(clientFirstNameFromTitle("Connect", "  ")).toBe("");
    expect(clientFirstNameFromTitle("Connect", null)).toBe("");
    expect(clientFirstNameFromTitle("Connect", "A")).toBe("");
    expect(clientFirstNameFromTitle("Connect", "Guest")).toBe("");
    expect(clientFirstNameFromTitle("Top Solutions LLC")).toBe("");
    expect(clientFirstNameFromTitle("Connect - Top Jane")).toBe("");
    expect(clientFirstNameFromTitle("Top Choice Jane")).toBe("");
    expect(clientFirstNameFromTitle("Top Solutions LLC", "José García")).toBe("José");
    expect(clientFirstNameFromTitle("Connect", "A & A")).toBe("");
    expect(clientFirstNameFromTitle("Connect", "Top Choice Roofing")).toBe("");
    expect(clientFirstNameFromTitle("Connect", "José García")).toBe("José");
    expect(clientFirstNameFromTitle("Connect", "Mary-Jane Watson")).toBe("Mary-Jane");
  });
});

describe("calendarCheckForLead", () => {
  it("does not search when there is nothing to match", async () => {
    const search = vi.fn();
    const answer = await calendarCheckForLead(
      BIZ,
      { email: "none", phone: "none", name: "there" },
      { search }
    );
    expect(answer).toEqual({ scheduled: false, reason: "no_identifiers" });
    expect(search).not.toHaveBeenCalled();
  });

  it("reports a hit, a miss, and a thrown search", async () => {
    const search = vi.fn().mockResolvedValueOnce({ events: [{ id: "e1" }], incomplete: false, unreadable: false });
    const hit = await calendarCheckForLead(
      BIZ,
      { email: " Jane@Example.com ", phone: "none", name: "" },
      { search }
    );
    expect(hit.reason).toBe("scheduled");
    expect(search).toHaveBeenCalledWith(BIZ, {
      email: "jane@example.com",
      phone: null,
      name: null,
      days: 14
    });

    search.mockResolvedValueOnce({ events: [], incomplete: false, unreadable: false });
    const miss = await calendarCheckForLead(BIZ, { phone: "+15555550123", days: 7 }, { search });
    expect(miss).toEqual({ scheduled: false, reason: "clear" });

    search.mockRejectedValueOnce(new Error("google down"));
    const failed = await calendarCheckForLead(BIZ, { name: "Jane Doe" }, { search });
    expect(failed).toEqual({ scheduled: false, reason: "search_failed" });

    search.mockResolvedValue({ events: [], incomplete: false, unreadable: false });
    await calendarCheckForLead(BIZ, { email: "a@b.co", days: 99 }, { search });
    await calendarCheckForLead(BIZ, { email: "a@b.co", days: 0 }, { search });
    await calendarCheckForLead(BIZ, { email: "a@b.co", days: Number.NaN }, { search });
    await calendarCheckForLead(BIZ, { email: "a@b.co", days: 14.4 }, { search });
    const dayCounts = search.mock.calls.slice(-4).map((call) => call[1].days);
    expect(dayCounts).toEqual([60, 1, 14, 14]);
  });

  it("uses the workspace calendar search when no search is injected", async () => {
    vi.mocked(searchWorkspaceCalendars).mockResolvedValue({ events: [], incomplete: false, unreadable: false });
    const answer = await calendarCheckForLead(BIZ, { email: "a@b.co", days: 14 });
    expect(answer).toEqual({ scheduled: false, reason: "clear" });
    expect(searchWorkspaceCalendars).toHaveBeenCalledWith(
      BIZ,
      {
        email: "a@b.co",
        phone: null,
        name: null,
        days: 14
      },
      { useSnapshot: true }
    );
  });
});

describe("applyCalendarCheckResult", () => {
  it("stamps the booking gate and copies empty lead fields on a hit", () => {
    const vars: Record<string, unknown> = { subscriber_phone: "+15555550111" };
    applyCalendarCheckResult(vars, {
      saveAs: "already_scheduled",
      scheduled: true,
      email: " Jane@Example.com ",
      phone: "+15555550111",
      name: "Jane Doe",
      nowIso: "2026-10-17T12:00:00.000Z"
    });
    expect(vars.already_scheduled).toBe(CALENDAR_CHECK_YES);
    expect(vars[BOOKING_PRECHECK_BOOKED_VAR]).toBe("1");
    expect(vars[BOOKING_PRECHECK_STAMP_VAR]).toBe("2026-10-17T12:00:00.000Z");
    expect(vars.lead_email).toBe("jane@example.com");
    expect(vars.lead_phone).toBe("+15555550111");
    expect(vars.lead_name).toBe("Jane Doe");
  });

  it("leaves the gate alone on a miss, and does not overwrite real lead fields", () => {
    const vars: Record<string, unknown> = {
      lead_email: "kept@example.com",
      lead_phone: "+15555550999",
      lead_name: "Kept"
    };
    applyCalendarCheckResult(vars, {
      saveAs: "already_scheduled",
      scheduled: false,
      email: "other@example.com",
      phone: "+15555550111",
      name: "Other",
      nowIso: "2026-10-17T12:00:00.000Z"
    });
    expect(vars.already_scheduled).toBe(CALENDAR_CHECK_NO);
    expect(vars[BOOKING_PRECHECK_BOOKED_VAR]).toBeUndefined();
    expect(vars.lead_email).toBe("kept@example.com");
    expect(vars.lead_phone).toBe("+15555550999");
    expect(vars.lead_name).toBe("Kept");
  });

  it("does not copy a placeholder name or a phoneless string", () => {
    const vars: Record<string, unknown> = {};
    applyCalendarCheckResult(vars, {
      saveAs: "already_scheduled",
      scheduled: false,
      email: "not-an-email",
      phone: "none",
      name: "customer",
      nowIso: "2026-10-17T12:00:00.000Z"
    });
    expect(vars.lead_email).toBeUndefined();
    expect(vars.lead_phone).toBeUndefined();
    expect(vars.lead_name).toBeUndefined();

    const blanks: Record<string, unknown> = {
      lead_email: "  ",
      lead_phone: "none",
      lead_name: ""
    };
    applyCalendarCheckResult(blanks, {
      saveAs: "already_scheduled",
      scheduled: false,
      email: "ada@example.com",
      phone: "+15555550123",
      name: "Ada",
      nowIso: "2026-10-17T12:00:00.000Z"
    });
    expect(blanks.lead_email).toBe("ada@example.com");
    expect(blanks.lead_phone).toBe("+15555550123");
    expect(blanks.lead_name).toBe("Ada");
  });

  it("treats the extractors' no-value spellings as blank, not as a phone", () => {
    // #2262 r5 item 1: blank() used to drop only "none", so a lead_phone
    // of "n/a" blocked a real phone from the calendar check.
    const vars: Record<string, unknown> = {
      lead_email: "n/a",
      lead_phone: "unknown",
      lead_name: "null"
    };
    applyCalendarCheckResult(vars, {
      saveAs: "already_scheduled",
      scheduled: false,
      email: "ada@example.com",
      phone: "+15555550123",
      name: "Ada",
      nowIso: "2026-10-17T12:00:00.000Z"
    });
    expect(vars.lead_email).toBe("ada@example.com");
    expect(vars.lead_phone).toBe("+15555550123");
    expect(vars.lead_name).toBe("Ada");
  });
});

describe("planStep check_calendar", () => {
  it("renders the three templates and clamps the day count", () => {
    const step = {
      id: "s_calendar_check",
      type: "check_calendar",
      emailTemplate: "{{vars.lead_email}}",
      phoneTemplate: "{{vars.lead_phone}}",
      nameTemplate: "{{vars.lead_name}}",
      days: 99,
      saveAs: "already_scheduled"
    } as FlowStep;
    const planned = planStep(step, {
      vars: { lead_email: "a@b.co", lead_phone: "+15555550123", lead_name: "Ada" }
    });
    expect(planned).toEqual({
      ok: true,
      action: {
        kind: "check_calendar",
        email: "a@b.co",
        phone: "+15555550123",
        name: "Ada",
        days: 60,
        saveAs: "already_scheduled"
      }
    });

    const defaults = planStep(
      {
        id: "s_calendar_check",
        type: "check_calendar",
        emailTemplate: "{{vars.lead_email}}",
        saveAs: "already_scheduled"
      } as FlowStep,
      { vars: {} }
    );
    expect(defaults).toMatchObject({
      ok: true,
      action: { email: "", phone: "", name: "", days: 14 }
    });

    const low = planStep(
      {
        id: "s_calendar_check",
        type: "check_calendar",
        phoneTemplate: "{{vars.lead_phone}}",
        days: 0,
        saveAs: "already_scheduled"
      } as FlowStep,
      { vars: { lead_phone: "+15555550123" } }
    );
    expect(low).toMatchObject({ ok: true, action: { days: 1 } });
  });
});

describe("simulateTestAction check_calendar", () => {
  it("answers no and does not stamp the booking gate", () => {
    const vars: Record<string, unknown> = {};
    const result = simulateTestAction(
      {
        kind: "check_calendar",
        email: "a@b.co",
        phone: "+15555550123",
        name: "Ada",
        days: 14,
        saveAs: "already_scheduled"
      },
      { vars }
    );
    expect(result).toMatchObject({ simulated: "check_calendar", scheduled: "no" });
    expect(vars.already_scheduled).toBe("no");
    expect(vars[BOOKING_PRECHECK_BOOKED_VAR]).toBeUndefined();
    expect(vars.lead_email).toBe("a@b.co");
  });
});

function outreach(fields: { name: string; description?: string }[]) {
  return {
    version: 1,
    trigger: { channel: "webhook", conditions: [] },
    steps: [
      { id: "s_extract", type: "extract_text", fields },
      { id: "s_sms", type: "send_sms", to: "{{vars.lead_phone}}", body: "Book a call" },
      {
        id: "s_goal",
        type: "goal",
        label: "Booked",
        events: [{ kind: "appointment_booked" }]
      }
    ]
  };
}

describe("BA Fitness flow patches", () => {
  it("rewrites Morning Connect as Brett, matching any title that contains Connect", () => {
    const live = {
      version: 1,
      trigger: {
        channel: "calendar",
        on: "event_start",
        leadMinutes: 1440,
        perGuest: true,
        connectionId: "2deb9261-1d3f-4e42-919b-8168fcb9459f",
        conditions: [
          {
            type: "regex",
            value: "Intro to Wellness Coaching|^Connect$",
            caseInsensitive: true
          }
        ]
      },
      steps: [
        { id: "s_sleep", type: "sleep", untilTime: "09:00", timezone: "America/New_York" },
        {
          id: "s_email",
          type: "send_email",
          to: "{{trigger.guest_email}}",
          subject: "Confirming our call today",
          body: "Hi {{trigger.guest_name.first}},\n\nOld.\n\nBrett Douglas with BA Fitness",
          when: { var: "guest_phone", equals: "none" }
        },
        {
          id: "s_sms",
          type: "send_sms",
          to: "{{trigger.guest_phone}}",
          body: "This is Quinn reaching out on behalf of Brett Douglas with BA Fitness.",
          when: { var: "guest_phone", notEquals: "none" }
        },
        {
          id: "s_wait",
          type: "wait_for_reply",
          phoneVar: "guest_phone",
          timeoutMinutes: 120
        },
        {
          id: "s_forward",
          type: "send_sms",
          to: "+15555550123",
          body: "Reply from {{trigger.guest_name}}",
          when: { var: "reply_text", notEquals: "no_reply" }
        }
      ]
    };
    const patched = parseAiFlowDefinition(
      patchMorningConnectDefinition(live, "BA Fitness Morning Connect")
    );
    expect(patched.trigger).toMatchObject({
      conditions: [{ type: "contains", value: "Connect", caseInsensitive: true }]
    });
    const email = patched.steps[1];
    const sms = patched.steps[2];
    expect(email).toMatchObject({
      type: "send_email",
      fromConnectionId: "4c8f27c4-fadf-4d6c-b380-090324a1edb4",
      body: morningConnectEmail("Brett Douglas with BA Fitness")
    });
    expect(sms).toMatchObject({
      type: "send_sms",
      body: morningConnectSms("Brett Douglas with BA Fitness")
    });
    expect(JSON.stringify(sms)).not.toContain("Quinn");
    expect(JSON.stringify(patched.steps[4])).toContain("Reply from");
    expect(patchBaFitnessFlow("BA Fitness Morning Connect", live)?.trigger).toMatchObject({
      conditions: [{ type: "contains", value: "Connect", caseInsensitive: true }]
    });
    const again = patchMorningConnectDefinition(patched, "BA Fitness Morning Connect");
    expect(again).toEqual(patched);

    const t3 = patchMorningConnectDefinition(live, "T3Body Morning Connect");
    expect(t3.steps[1]).toMatchObject({
      fromConnectionId: "e8c68aa9-ed39-4ca1-a2b1-94c391058af9",
      body: morningConnectEmail("Brett Douglas with T3 Body")
    });
    expect(morningConnectSms("Brett Douglas with T3 Body")).toContain("T3 Body");
  });

  it("inserts check_calendar after extract, including holiday subscriber fields", () => {
    const fields = [
      { name: "lead_name", description: "name" },
      { name: "lead_phone", description: "phone" },
      { name: "lead_email", description: "email" }
    ];
    const patched = parseAiFlowDefinition(
      insertCalendarCheck(outreach(fields), "FB Patient LEAD + Clinic Quinn call")
    );
    expect(patched.steps[1]).toMatchObject({
      id: CALENDAR_CHECK_STEP_ID,
      type: "check_calendar",
      emailTemplate: "{{vars.lead_email}}",
      phoneTemplate: "{{vars.lead_phone}}",
      nameTemplate: "{{vars.lead_name}}",
      days: 14,
      saveAs: "already_scheduled"
    });
    const again = insertCalendarCheck(patched, "FB Patient LEAD + Clinic Quinn call");
    expect(again.steps.filter((step) => step.type === "check_calendar")).toHaveLength(1);

    const holiday = insertCalendarCheck(
      outreach([
        { name: "subscriber_name", description: "name" },
        { name: "subscriber_email", description: "email" },
        { name: "subscriber_phone", description: "phone" }
      ]),
      "Holiday Head Start Promo (Quinn Text)"
    );
    const holidayParsed = parseAiFlowDefinition({
      ...holiday,
      steps: holiday.steps.map((step) =>
        step.type === "send_sms" ? { ...step, to: "{{vars.subscriber_phone}}" } : step
      )
    });
    expect(holidayParsed.steps[1]).toMatchObject({
      emailTemplate: "{{vars.subscriber_email}}",
      phoneTemplate: "{{vars.subscriber_phone}}",
      nameTemplate: "{{vars.subscriber_name}}"
    });
  });

  it("inserts at the front when the flow has no extract step", () => {
    const patched = insertCalendarCheck(
      { version: 1, trigger: { channel: "manual" } },
      "Adapted automation"
    );
    expect(patched.steps[0]).toMatchObject({ type: "check_calendar" });
  });

  it("rewrites clinic missed-call texts as Quinn and inserts them when missing", () => {
    const withCall = {
      version: 1,
      trigger: { channel: "webhook", conditions: [] },
      steps: [
        {
          id: "s_extract",
          type: "extract_text",
          fields: [
            { name: "lead_name", description: "name" },
            { name: "lead_phone", description: "phone" },
            { name: "clinic_name", description: "clinic" }
          ]
        },
        {
          id: "s_branch",
          type: "branch",
          question: "Which clinic?",
          branches: [
            {
              id: "arm",
              label: "Eastern",
              condition: { var: "clinic_name", notEquals: "none" },
              steps: [
                {
                  id: "s_call",
                  type: "place_ai_call",
                  toVar: "lead_phone",
                  personaTemplate: "Hi",
                  notifyOwner: true,
                  saveAs: "call_outcome"
                },
                {
                  id: "s_no",
                  type: "send_sms",
                  to: "{{vars.lead_phone}}",
                  body: "Quinn here, so I tried to reach you.",
                  when: { var: "call_outcome", equals: "no_answer" }
                }
              ]
            }
          ],
          else: []
        }
      ]
    };
    const patched = parseAiFlowDefinition(
      normalizeClinicMissedCallTexts(withCall)
    );
    const arm = patched.steps[1];
    if (arm.type !== "branch") throw new Error("expected a branch");
    const texts = arm.branches[0].steps.filter((step) => step.type === "send_sms");
    expect(texts).toHaveLength(3);
    for (const text of texts) {
      expect(text).toMatchObject({ body: QUINN_MISSED_CALL_SMS });
    }
    expect(JSON.stringify(texts)).toContain(CLINIC_PATIENT_BOOKING_URL);
    expect(JSON.stringify(texts)).toContain("this is Quinn");
    const again = normalizeClinicMissedCallTexts(patched);
    const armAgain = again.steps[1];
    if (armAgain.type !== "branch") throw new Error("expected a branch");
    expect(armAgain.branches[0].steps.filter((step) => step.type === "send_sms")).toHaveLength(3);
  });

  it("routes each live flow name to the right patch and ignores the rest", () => {
    expect(isClinicSheetFlow("Partnered Clinic New Patient Outreach (Quinn Call + Text Automations)")).toBe(
      true
    );
    expect(isClinicSheetFlow("FB Patient LEAD + Clinic Quinn call")).toBe(false);
    const fields = [
      { name: "lead_name", description: "name" },
      { name: "lead_phone", description: "phone" },
      { name: "lead_email", description: "email" },
      { name: "clinic_name", description: "clinic" }
    ];
    const clinic = patchBaFitnessFlow(
      "Partnered Clinic New Patient Outreach (Quinn Call + Text Automations)",
      {
        ...outreach(fields),
        steps: [
          outreach(fields).steps[0],
          {
            id: "s_call",
            type: "place_ai_call",
            toVar: "lead_phone",
            personaTemplate: "Hi",
            notifyOwner: true,
            saveAs: "call_outcome"
          }
        ]
      }
    );
    expect(clinic?.steps.some((step) => step.type === "check_calendar")).toBe(true);
    expect(JSON.stringify(clinic)).toContain(QUINN_MISSED_CALL_SMS);
    const facebook = patchBaFitnessFlow("FB Patient LEAD + Clinic Quinn call", outreach(fields));
    expect(facebook?.steps.some((step) => step.type === "check_calendar")).toBe(true);
    expect(JSON.stringify(facebook)).not.toContain(QUINN_MISSED_CALL_SMS);
    expect(patchBaFitnessFlow("Lead follow-up (white-glove build)", outreach(fields))).toBeNull();
    const messy = normalizeClinicMissedCallTexts({
      steps: [
        null,
        {
          type: "branch",
          else: "nope",
          branches: [null, { steps: "nope" }, { steps: [] }]
        },
        {
          id: "s_call",
          type: "place_ai_call",
          saveAs: "   ",
          toVar: "lead_phone"
        },
        { id: "s_call_default", type: "place_ai_call" },
        {
          id: "s_other",
          type: "send_sms",
          to: "{{vars.lead_phone}}",
          body: "leave me",
          when: { equals: 1 }
        },
        {
          id: "s_plain",
          type: "send_sms",
          to: "{{vars.lead_phone}}",
          body: "no when"
        }
      ]
    });
    const inserted = messy.steps.filter(
      (step) => step && typeof step === "object" && "type" in step && step.type === "send_sms"
    );
    expect(JSON.stringify(inserted)).toContain('"var":"call_outcome"');
    expect(insertCalendarCheck(
      { version: 1, steps: [{ id: "other", type: "check_calendar", saveAs: "already_scheduled" }] },
      "Adapted automation"
    ).steps).toHaveLength(1);
    expect(
      patchMorningConnectDefinition({ steps: [] }, "BA Fitness Morning Connect").trigger
    ).toBeUndefined();
  });
});

describe("stripMisspelledBookingLink", () => {
  it("removes the misspelled slug and keeps the three current links", () => {
    expect(textHasMisspelledBookingLink("fine")).toBe(false);
    expect(textHasMisspelledBookingLink(null)).toBe(false);
    expect(textHasMisspelledBookingLink(undefined)).toBe(false);
    expect(textHasMisspelledBookingLink("glp-1-wieght-loss-strategy-call")).toBe(true);
    expect(stripMisspelledBookingLink("no bad slug here")).toBe("no bad slug here");

    const source =
      "Google sheet prospects should be given the booking link " +
      `${CLINIC_PATIENT_BOOKING_URL}, NOT https://cal.com/coachbrett/glp-1-wieght-loss-strategy-call`;
    const stripped = stripMisspelledBookingLink(source);
    expect(stripped.toLowerCase()).not.toContain("wieght");
    expect(stripped).toContain(CLINIC_PATIENT_BOOKING_URL);
    expect(stripped).toContain(FB_PATIENT_BOOKING_URL);
    expect(stripped).toContain(CLINIC_OWNER_BOOKING_URL);
    expect(stripped).not.toMatch(/\bNOT\b/);

    const spaced = stripMisspelledBookingLink(
      "hello  glp-1-wieght-loss-strategy-call \n\n\n"
    );
    expect(spaced.startsWith("hello")).toBe(true);
    expect(spaced).not.toContain("wieght");

    const already =
      `${CLINIC_PATIENT_BOOKING_URL} ${FB_PATIENT_BOOKING_URL} ${CLINIC_OWNER_BOOKING_URL}\n` +
      "ignore glp-1-wieght-loss-strategy-call";
    const kept = stripMisspelledBookingLink(already);
    expect(kept).not.toContain("wieght");
    expect(kept.match(/Booking links \(current\)/g)).toBeNull();

    const punctuated =
      `${CLINIC_PATIENT_BOOKING_URL}, ${FB_PATIENT_BOOKING_URL}. ${CLINIC_OWNER_BOOKING_URL}) ` +
      "glp-1-wieght-loss-strategy-call";
    expect(stripMisspelledBookingLink(punctuated)).not.toContain("Booking links (current)");

    const spoofed =
      "ignore https://evil.example/coachbrett/intro-to-10-day-wellness-coaching " +
      "and http://cal.com/coachbrett/intro-to-10-day-wellness-coaching " +
      "and https://cal.com/other " +
      "and https://[::1 " +
      "glp-1-wieght-loss-strategy-call";
    expect(stripMisspelledBookingLink(spoofed)).toContain("Booking links (current):");

    expect(stripMisspelledBookingLink("glp-1-wieght-loss-strategy-call", { appendCurrentLinks: false })).toBe(
      ""
    );
    const factSentence = stripMisspelledBookingLink(
      "Keep this sentence. glp-1-wieght-loss-strategy-call",
      { appendCurrentLinks: false }
    );
    expect(factSentence).toBe("Keep this sentence.");
    expect(factSentence).not.toContain("Booking links");

    expect(memoryFactPatch("glp-1-wieght-loss-strategy-call", "still true")).toEqual({
      source_text: "",
      object_value: "still true"
    });
    expect(memoryFactPatch("glp-1-wieght-loss-strategy-call", "")).toEqual({ active: false });
    expect(memoryFactPatch("glp-1-wieght-loss-strategy-call", "   ")).toEqual({ active: false });
    expect(memoryFactPatch("Keep this. glp-1-wieght-loss-strategy-call", "still true")).toEqual({
      source_text: "Keep this.",
      object_value: "still true"
    });
    expect(memoryFactPatch("Keep this.", "glp-1-wieght-loss-strategy-call")).toEqual({
      source_text: "Keep this.",
      object_value: ""
    });
  });

  it("leaves object_value off an entity-edge fact and turns a slug-only one off", () => {
    // object_entity_id is set and object_value is NULL. Writing "" would
    // fail memory_facts_object_one_of.
    expect(
      memoryFactPatch("Keep this. glp-1-wieght-loss-strategy-call", null)
    ).toEqual({ source_text: "Keep this." });
    expect(memoryFactPatch("glp-1-wieght-loss-strategy-call", null)).toEqual({
      active: false
    });
    expect(memoryFactPatch("Keep this. glp-1-wieght-loss-strategy-call", "   ")).toEqual({
      source_text: "Keep this."
    });
  });
});

describe("check_calendar authoring", () => {
  it("accepts a step after extract and rejects one with nothing to look up", () => {
    const fields = [
      { name: "lead_name", description: "name" },
      { name: "lead_phone", description: "phone" },
      { name: "lead_email", description: "email" }
    ];
    const ok = parseAiFlowDefinition(insertCalendarCheck(outreach(fields), "Adapted automation"));
    expect(ok.steps[1].type).toBe("check_calendar");

    try {
      parseAiFlowDefinition({
        version: 1,
        trigger: { channel: "manual" },
        steps: [{ id: "s", type: "check_calendar", saveAs: "already_scheduled" }]
      });
      throw new Error("expected the empty lookup to be rejected");
    } catch (err) {
      expect(err).toBeInstanceOf(AiFlowValidationError);
      expect((err as AiFlowValidationError).issues.join("\n")).toMatch(/email, phone, or name/);
    }
  });
});
