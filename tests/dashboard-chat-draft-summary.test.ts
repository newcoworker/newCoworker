/**
 * Deterministic draft summary (src/lib/dashboard-chat/draft-summary.ts):
 * trigger, each step, and send times, generated from the definition.
 * BA Fitness, Nov 21 2026: the fallback was a bare "Done, I've prepared
 * a draft" line, so the owner had to ask what the draft does and when it
 * sends, and that re-ask ran out of budget.
 */
import { describe, expect, it } from "vitest";

import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import type { AiFlowDefinition } from "@/lib/ai-flows/schema";
import { describeAiFlowDraft } from "@/lib/dashboard-chat/draft-summary";

describe("describeAiFlowDraft", () => {
  it("lists a schedule trigger, each step, and the send times", () => {
    const definition = parseAiFlowDefinition({
      version: 1,
      trigger: {
        channel: "schedule",
        time: "09:00",
        timezone: "America/Phoenix",
        daysOfWeek: [1, 2, 3, 4, 5]
      },
      steps: [
        { id: "s1", type: "send_sms", to: "+14805551234", body: "Hi, this is BA Fitness." },
        { id: "s2", type: "sleep", minutes: 120 },
        {
          id: "s3",
          type: "send_email",
          to: "lead@example.com",
          subject: "Your intro",
          body: "Come in for a tour."
        },
        { id: "s4", type: "notify_owner", message: "A new lead came in." },
        { id: "s5", type: "approval_gate", prompt: "Approve the intro text?" },
        { id: "s6", type: "check_calendar", days: 7, nameTemplate: "Pat Example", saveAs: "has_booking" }
      ]
    });
    const summary = describeAiFlowDraft(definition);
    expect(summary).toContain("Trigger: Daily at 9:00 AM America/Phoenix (Mon, Tue, Wed, Thu, Fri).");
    expect(summary).toContain('1. Send a text to +14805551234: "Hi, this is BA Fitness."');
    expect(summary).toContain("2. Wait 120 minutes.");
    expect(summary).toContain('3. Send an email to lead@example.com: "Your intro"');
    expect(summary).toContain('4. Notify the owner: "A new lead came in."');
    expect(summary).toContain('5. Wait for approval: "Approve the intro text?"');
    expect(summary).toContain("6. Check the calendar for an existing booking for Pat Example (next 7 days).");
  });

  it("renders a wait-for-reply step", () => {
    const definition = {
      version: 1,
      trigger: { channel: "manual" },
      steps: [{ id: "s1", type: "wait_for_reply", phoneVar: "lead_phone", timeoutMinutes: 60 }]
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(definition)).toContain("1. Wait up to 60 minutes for a reply.");
  });

  it("renders a follow-up cadence step", () => {
    const definition = {
      version: 1,
      trigger: { channel: "manual" },
      steps: [
        { id: "s1", type: "follow_up_cadence", source: "stored", phoneVar: "lead_phone" },
        { id: "s2", type: "follow_up_cadence", source: "inline", phoneVar: "lead_phone" }
      ]
    } as AiFlowDefinition;
    const summary = describeAiFlowDraft(definition);
    expect(summary).toContain("1. Run the follow-up cadence (business schedule).");
    expect(summary).toContain("2. Run the follow-up cadence (inline schedule).");
  });

  it("renders an interval schedule trigger and a wait-until step", () => {
    const definition = {
      version: 1,
      trigger: { channel: "schedule", everyMinutes: 60 },
      steps: [{ id: "s1", type: "sleep", untilTime: "17:30", timezone: "America/Phoenix" }]
    } as AiFlowDefinition;
    const summary = describeAiFlowDraft(definition);
    expect(summary).toContain("Trigger: Every 60 minutes.");
    expect(summary).toContain("1. Wait until 5:30 PM America/Phoenix.");
  });

  it("renders manual, sms, and other triggers", () => {
    const manual = { version: 1, trigger: { channel: "manual" }, steps: [] } as AiFlowDefinition;
    expect(describeAiFlowDraft(manual)).toContain("Trigger: Manual only (Run now button).");
    const sms = {
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(sms)).toContain("Trigger: When a text message arrives.");
  });

  it("renders whatsapp, lead-owner notify, and AI call steps", () => {
    const definition = {
      version: 1,
      trigger: { channel: "manual" },
      steps: [
        { id: "s1", type: "send_whatsapp", to: "+14805551234", body: "Hello on WhatsApp." },
        { id: "s2", type: "notify_lead_owner", message: "Your lead replied." },
        { id: "s3", type: "place_ai_call", toVar: "lead_phone", personaTemplate: "Hi." }
      ]
    } as AiFlowDefinition;
    const summary = describeAiFlowDraft(definition);
    expect(summary).toContain('1. Send a WhatsApp message to +14805551234: "Hello on WhatsApp."');
    expect(summary).toContain('2. Notify the lead owner: "Your lead replied."');
    expect(summary).toContain("3. Call the lead's phone (AI call).");
  });

  it("renders branch arms and the else steps indented", () => {
    const definition = {
      version: 1,
      trigger: { channel: "manual" },
      steps: [
        {
          id: "s1",
          type: "branch",
          question: "Did they reply?",
          branches: [
            {
              id: "b1",
              label: "yes",
              condition: { var: "vars.reply_text", contains: "yes" },
              steps: [{ id: "s2", type: "notify_owner", message: "They replied." }]
            }
          ],
          else: [{ id: "s3", type: "sleep", minutes: 30 }]
        }
      ]
    } as AiFlowDefinition;
    const summary = describeAiFlowDraft(definition);
    expect(summary).toContain('1. Branch on "Did they reply?":');
    expect(summary).toContain("If yes:");
    expect(summary).toContain('Notify the owner: "They replied."');
    expect(summary).toContain("Otherwise:");
    expect(summary).toContain("Wait 30 minutes.");
  });

  it("falls back to the step type for steps it does not describe", () => {
    const definition = {
      version: 1,
      trigger: { channel: "manual" },
      steps: [{ id: "s1", type: "math", operation: "add", left: "1", right: "2", saveAs: "sum" }]
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(definition)).toContain("1. Do math.");
  });
});

describe("describeAiFlowDraft remaining triggers and steps", () => {
  it.each([
    ["email", "When an email arrives."],
    ["tenant_email", "When an email arrives in the AI mailbox."],
    ["webhook", "When a webhook POST arrives."],
    ["calendar", "When a calendar event matches."],
    ["voice", "When a call comes in."],
    ["contact_created", "When a new contact is added."],
    ["tag_changed", "When a contact is tagged."],
    ["owner_assigned", "When an owner is assigned."],
    ["birthday", "On a contact birthday, at 9:00 AM."],
    ["inbound_call_completed", "When an inbound call ends."]
  ])("renders the %s trigger", (channel, expected) => {
    const definition = { version: 1, trigger: { channel }, steps: [] } as AiFlowDefinition;
    expect(describeAiFlowDraft(definition)).toContain(`Trigger: ${expected}`);
  });

  it("renders an unknown trigger channel and a bare sleep step", () => {
    const definition = {
      version: 1,
      trigger: { channel: "custom_event" },
      steps: [{ id: "s1", type: "sleep" }]
    } as unknown as AiFlowDefinition;
    const summary = describeAiFlowDraft(definition);
    expect(summary).toContain("Trigger: When a custom_event event arrives.");
    expect(summary).toContain("1. Wait.");
  });

  it("renders a schedule trigger with no time and no days", () => {
    const definition = {
      version: 1,
      trigger: { channel: "schedule" },
      steps: [{ id: "s1", type: "send_sms", body: "Hi." }]
    } as AiFlowDefinition;
    const summary = describeAiFlowDraft(definition);
    expect(summary).toContain("Trigger: Daily at .");
    expect(summary).toContain('1. Send a text to the lead: "Hi."');
  });

  it("renders a branch with no else steps", () => {
    const definition = {
      version: 1,
      trigger: { channel: "manual" },
      steps: [
        {
          id: "s1",
          type: "branch",
          question: "Did they reply?",
          branches: [
            {
              id: "b1",
              label: "yes",
              condition: { var: "vars.reply_text", contains: "yes" },
              steps: [{ id: "s2", type: "notify_owner", message: "They replied." }]
            }
          ],
          else: []
        }
      ]
    } as AiFlowDefinition;
    const summary = describeAiFlowDraft(definition);
    expect(summary).toContain('1. Branch on "Did they reply?":');
    expect(summary).not.toContain("Otherwise:");
  });
});

describe("describeAiFlowDraft uncovered branches", () => {
  it("renders noon and midnight as 12-hour times, and a sleep with no timezone", () => {
    const definition = {
      version: 1,
      trigger: { channel: "schedule", time: "12:00", timezone: "America/Phoenix" },
      steps: [{ id: "s1", type: "sleep", untilTime: "00:30" }]
    } as AiFlowDefinition;
    const summary = describeAiFlowDraft(definition);
    expect(summary).toContain("Trigger: Daily at 12:00 PM America/Phoenix.");
    expect(summary).toContain("1. Wait until 12:30 AM.");
  });

  it("truncates a step body longer than 80 characters", () => {
    const longBody =
      "This is a very long text message body that goes on and on past eighty characters for sure.";
    const definition = {
      version: 1,
      trigger: { channel: "manual" },
      steps: [{ id: "s1", type: "send_sms", to: "+14805551234", body: longBody }]
    } as AiFlowDefinition;
    const summary = describeAiFlowDraft(definition);
    expect(summary).toContain(
      '1. Send a text to +14805551234: "This is a very long text message body that goes on and on past eighty characters..."'
    );
  });

  it("renders a group-thread text and the whatsapp recipient fallbacks", () => {
    const definition = {
      version: 1,
      trigger: { channel: "manual" },
      steps: [
        { id: "s1", type: "send_sms", replyToGroup: true, body: "Hi all." },
        { id: "s2", type: "send_whatsapp", toAgentName: "Pat", body: "Hello." },
        { id: "s3", type: "send_whatsapp", body: "Hello." }
      ]
    } as AiFlowDefinition;
    const summary = describeAiFlowDraft(definition);
    expect(summary).toContain('1. Send a text to the group thread: "Hi all."');
    expect(summary).toContain('2. Send a WhatsApp message to Pat: "Hello."');
    expect(summary).toContain('3. Send a WhatsApp message to the lead: "Hello."');
  });

  it("renders a wait-for-reply step with no timeout as the 1440 default", () => {
    const definition = {
      version: 1,
      trigger: { channel: "manual" },
      steps: [{ id: "s1", type: "wait_for_reply", phoneVar: "lead_phone" }]
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(definition)).toContain("1. Wait up to 1440 minutes for a reply.");
  });
});

describe("describeAiFlowDraft step recipients and voice direction", () => {
  it("renders each send_sms recipient field", () => {
    const definition = {
      version: 1,
      trigger: { channel: "manual" },
      steps: [
        { id: "s1", type: "send_sms", to: "+14805551234", body: "To the number." },
        { id: "s2", type: "send_sms", toAgentName: "Pat", body: "To Pat." },
        { id: "s3", type: "send_sms", toAgentNameVar: "claimed_agent", body: "To the claimer." },
        {
          id: "s4",
          type: "send_sms",
          toRef: { source: "employee", id: "11111111-1111-4111-8111-111111111111" },
          body: "To the saved contact."
        },
        { id: "s5", type: "send_sms", replyToGroup: true, body: "To the group." },
        { id: "s6", type: "send_sms", body: "To the lead." }
      ]
    } as AiFlowDefinition;
    const summary = describeAiFlowDraft(definition);
    expect(summary).toContain('1. Send a text to +14805551234: "To the number."');
    expect(summary).toContain('2. Send a text to Pat: "To Pat."');
    expect(summary).toContain('3. Send a text to the teammate named in claimed agent: "To the claimer."');
    expect(summary).toContain('4. Send a text to the saved contact: "To the saved contact."');
    expect(summary).toContain('5. Send a text to the group thread: "To the group."');
    expect(summary).toContain('6. Send a text to the lead: "To the lead."');
  });

  it("renders each send_whatsapp recipient field", () => {
    const definition = {
      version: 1,
      trigger: { channel: "manual" },
      steps: [
        { id: "s1", type: "send_whatsapp", to: "+14805551234", body: "To the number." },
        { id: "s2", type: "send_whatsapp", toAgentName: "Pat", body: "To Pat." },
        { id: "s3", type: "send_whatsapp", toAgentNameVar: "claimed_agent", body: "To the claimer." },
        {
          id: "s4",
          type: "send_whatsapp",
          toRef: { source: "contact", id: "22222222-2222-4222-8222-222222222222" },
          body: "To the saved contact."
        },
        { id: "s5", type: "send_whatsapp", body: "To the lead." }
      ]
    } as AiFlowDefinition;
    const summary = describeAiFlowDraft(definition);
    expect(summary).toContain('1. Send a WhatsApp message to +14805551234: "To the number."');
    expect(summary).toContain('2. Send a WhatsApp message to Pat: "To Pat."');
    expect(summary).toContain(
      '3. Send a WhatsApp message to the teammate named in claimed agent: "To the claimer."'
    );
    expect(summary).toContain('4. Send a WhatsApp message to the saved contact: "To the saved contact."');
    expect(summary).toContain('5. Send a WhatsApp message to the lead: "To the lead."');
  });

  it("renders inbound and outbound voice triggers", () => {
    const inbound = { version: 1, trigger: { channel: "voice" }, steps: [] } as AiFlowDefinition;
    expect(describeAiFlowDraft(inbound)).toContain("Trigger: When a call comes in.");
    const outbound = {
      version: 1,
      trigger: { channel: "voice", direction: "outbound" },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(outbound)).toContain("Trigger: When an outbound call is placed.");
  });
});

describe("describeAiFlowDraft outbound voice auto-dial schedules", () => {
  it("renders an outbound daily schedule with days of the week", () => {
    const definition = {
      version: 1,
      trigger: {
        channel: "voice",
        direction: "outbound",
        time: "09:00",
        timezone: "America/Phoenix",
        daysOfWeek: [1, 2, 3, 4, 5]
      },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(definition)).toContain(
      "Trigger: Daily at 9:00 AM America/Phoenix (Mon, Tue, Wed, Thu, Fri)."
    );
  });

  it("renders an outbound daily schedule with no days", () => {
    const definition = {
      version: 1,
      trigger: {
        channel: "voice",
        direction: "outbound",
        time: "09:00",
        timezone: "America/Phoenix"
      },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(definition)).toContain("Trigger: Daily at 9:00 AM America/Phoenix.");
  });

  it("renders an outbound interval schedule", () => {
    const definition = {
      version: 1,
      trigger: { channel: "voice", direction: "outbound", everyMinutes: 60 },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(definition)).toContain("Trigger: Every 60 minutes.");
  });

  it("keeps an outbound trigger with no schedule manual-only", () => {
    const definition = {
      version: 1,
      trigger: { channel: "voice", direction: "outbound" },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(definition)).toContain("Trigger: When an outbound call is placed.");
  });

  it("keeps an inbound voice trigger unchanged", () => {
    const definition = { version: 1, trigger: { channel: "voice" }, steps: [] } as AiFlowDefinition;
    expect(describeAiFlowDraft(definition)).toContain("Trigger: When a call comes in.");
  });
});

describe("describeAiFlowDraft send windows and plain labels", () => {
  it("states the send windows for quietHours, a call window, and the flow window", () => {
    const definition = {
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      timeWindow: { timezone: "America/Denver", start: "09:00", end: "20:00" },
      steps: [
        {
          id: "s1",
          type: "send_sms",
          to: "+14805551234",
          body: "Hi.",
          quietHours: { timezone: "America/Denver", noSendAfter: "20:00", resumeAt: "09:00" }
        },
        {
          id: "s2",
          type: "place_ai_call",
          toVar: "lead_phone",
          personaTemplate: "Hi.",
          callWindow: { timezone: "America/Denver", start: "09:00", end: "17:00" }
        }
      ]
    } as AiFlowDefinition;
    const summary = describeAiFlowDraft(definition);
    expect(summary).toContain("Texts only go out between 9:00 AM and 8:00 PM America/Denver.");
    expect(summary).toContain("Calls only go out between 9:00 AM and 5:00 PM America/Denver.");
    expect(summary).toContain("Messages only go out between 9:00 AM and 8:00 PM America/Denver.");
  });

  it("states the window for a quiet-hours text inside a branch arm", () => {
    const definition = {
      version: 1,
      trigger: { channel: "manual" },
      steps: [
        {
          id: "s1",
          type: "branch",
          question: "Did they reply?",
          branches: [
            {
              id: "b1",
              label: "yes",
              condition: { var: "vars.reply_text", contains: "yes" },
              steps: [
                {
                  id: "s2",
                  type: "send_sms",
                  to: "+14805551234",
                  body: "Hi.",
                  quietHours: { timezone: "America/Denver", noSendAfter: "20:00", resumeAt: "09:00" }
                }
              ]
            }
          ],
          else: []
        }
      ]
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(definition)).toContain(
      "Texts only go out between 9:00 AM and 8:00 PM America/Denver."
    );
  });

  it("shows plain labels instead of raw placeholders", () => {
    const definition = {
      version: 1,
      trigger: { channel: "manual" },
      steps: [
        { id: "s1", type: "send_sms", to: "+14805551234", body: "Hi {{lead_first_name}}!" },
        { id: "s2", type: "send_sms", to: "{{lead_phone}}", body: "Reach us at {{lead_email}}." },
        { id: "s3", type: "place_ai_call", toVar: "lead_phone", personaTemplate: "Hi." }
      ]
    } as AiFlowDefinition;
    const summary = describeAiFlowDraft(definition);
    expect(summary).toContain('1. Send a text to +14805551234: "Hi the lead!"');
    expect(summary).toContain('2. Send a text to the lead\'s phone: "Reach us at lead email."');
    expect(summary).toContain("3. Call the lead's phone (AI call).");
    expect(summary).not.toContain("{{");
  });
});

describe("describeAiFlowDraft call window windows list", () => {
  function callStep(callWindow: unknown): AiFlowDefinition {
    return {
      version: 1,
      trigger: { channel: "manual" },
      steps: [{ id: "s1", type: "place_ai_call", toVar: "lead_phone", callWindow }]
    } as unknown as AiFlowDefinition;
  }

  function windowLine(summary: string): string | undefined {
    return summary.split("\n").find((line) => line.startsWith("Calls only go out"));
  }

  it("describes the windows list, not the leftover legacy pair", () => {
    const summary = describeAiFlowDraft(
      callStep({
        timezone: "America/Phoenix",
        start: "08:30",
        end: "20:00",
        outside: "skip",
        windows: [
          { start: "17:00", end: "20:00", daysOfWeek: [1, 2, 3, 4, 5] },
          { start: "10:00", end: "18:00", daysOfWeek: [0, 6] }
        ]
      })
    );
    expect(windowLine(summary)).toBe(
      "Calls only go out between 5:00 PM and 8:00 PM (Mon, Tue, Wed, Thu, Fri) and between 10:00 AM and 6:00 PM (Sun, Sat) America/Phoenix, skipped outside the window."
    );
    expect(summary).not.toContain("8:30 AM");
  });

  it("keeps the legacy sentence unchanged when there is no list", () => {
    const summary = describeAiFlowDraft(
      callStep({
        timezone: "America/Denver",
        start: "09:00",
        end: "17:00",
        daysOfWeek: [1, 2, 3, 4, 5],
        outside: "skip"
      })
    );
    expect(windowLine(summary)).toBe(
      "Calls only go out between 9:00 AM and 5:00 PM America/Denver (Mon, Tue, Wed, Thu, Fri), skipped outside the window."
    );
  });

  it("falls back to the legacy pair when the list has no valid entry", () => {
    const empty = describeAiFlowDraft(
      callStep({ timezone: "America/Denver", start: "09:00", end: "17:00", windows: [] })
    );
    expect(windowLine(empty)).toBe("Calls only go out between 9:00 AM and 5:00 PM America/Denver.");
    const malformed = describeAiFlowDraft(
      callStep({
        timezone: "America/Denver",
        start: "09:00",
        end: "17:00",
        windows: [
          { start: "17:00", end: "17:00", daysOfWeek: [1] },
          { start: "25:00", end: "26:00" }
        ]
      })
    );
    expect(windowLine(malformed)).toBe(
      "Calls only go out between 9:00 AM and 5:00 PM America/Denver."
    );
  });

  it("skips malformed entries and renders only the valid one", () => {
    const summary = describeAiFlowDraft(
      callStep({
        timezone: "America/Phoenix",
        start: "08:30",
        end: "20:00",
        windows: [
          null,
          "not a window",
          { start: 123, end: "20:00" },
          { start: "17:00", end: 2000 },
          { start: "17:00", end: "17:00", daysOfWeek: [1] },
          { start: "17:00", end: "ab:cd" },
          { start: "17:00", end: "20:00", daysOfWeek: "weekdays" },
          { start: "17:00", end: "20:00", daysOfWeek: [7, 8] },
          { start: "17:00", end: "20:00", daysOfWeek: [1, 2, 3, 4, 5] }
        ]
      })
    );
    expect(windowLine(summary)).toBe(
      "Calls only go out between 5:00 PM and 8:00 PM (Mon, Tue, Wed, Thu, Fri) America/Phoenix."
    );
  });

  it("renders an entry with no days as every day, without a skip suffix when outside is defer", () => {
    const summary = describeAiFlowDraft(
      callStep({
        timezone: "America/Denver",
        start: "08:30",
        end: "20:00",
        outside: "defer",
        windows: [
          { start: "09:00", end: "17:00" },
          { start: "18:00", end: "21:00", daysOfWeek: [] }
        ]
      })
    );
    expect(windowLine(summary)).toBe(
      "Calls only go out between 9:00 AM and 5:00 PM and between 6:00 PM and 9:00 PM America/Denver."
    );
  });
});

describe("describeAiFlowDraft trigger audit (brief 20)", () => {
  it("renders the sms correlation window and conditions", () => {
    const definition = {
      version: 1,
      trigger: {
        channel: "sms",
        correlationWindowMinutes: 30,
        conditions: [
          { type: "contains", value: "yes" },
          { type: "from_matches", value: "+14805551234" }
        ]
      },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(definition)).toContain(
      'Trigger: When a text message arrives (only when it contains "yes" and is from "+14805551234"; conditions checked against the last 30 minutes of texts).'
    );
    // A correlation window with no conditions changes nothing (every SMS
    // matches), so it is not shown.
    const noConditions = {
      version: 1,
      trigger: { channel: "sms", correlationWindowMinutes: 30, conditions: [] },
      steps: []
    } as AiFlowDefinition;
    const summary = describeAiFlowDraft(noConditions);
    expect(summary).toContain("Trigger: When a text message arrives.");
    expect(summary).not.toContain("30 minutes");
  });

  it("renders the manual trigger, which carries no fields", () => {
    // Manual has no send-relevant fields at all, so there is nothing more
    // to say than the fixed line.
    const definition = { version: 1, trigger: { channel: "manual" }, steps: [] } as AiFlowDefinition;
    expect(describeAiFlowDraft(definition)).toContain("Trigger: Manual only (Run now button).");
  });

  it("renders the schedule trigger time, timezone, and days", () => {
    const definition = {
      version: 1,
      trigger: {
        channel: "schedule",
        time: "09:00",
        timezone: "America/Phoenix",
        daysOfWeek: [1, 2, 3, 4, 5]
      },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(definition)).toContain(
      "Trigger: Daily at 9:00 AM America/Phoenix (Mon, Tue, Wed, Thu, Fri)."
    );
  });

  it("renders email conditions and not the connection id", () => {
    // connectionId is a workspace-connection UUID: it names the mailbox the
    // summary cannot name without a lookup, so it is deliberately not shown.
    const definition = {
      version: 1,
      trigger: {
        channel: "email",
        connectionId: "11111111-1111-4111-8111-111111111111",
        conditions: [{ type: "contains", value: "invoice" }]
      },
      steps: []
    } as AiFlowDefinition;
    const summary = describeAiFlowDraft(definition);
    expect(summary).toContain('Trigger: When an email arrives (only when it contains "invoice").');
    expect(summary).not.toContain("11111111-1111-4111-8111-111111111111");
  });

  it("renders tenant_email and webhook conditions", () => {
    const tenant = {
      version: 1,
      trigger: { channel: "tenant_email", conditions: [{ type: "has_url" }] },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(tenant)).toContain(
      "Trigger: When an email arrives in the AI mailbox (only when it includes a link)."
    );
    const webhook = {
      version: 1,
      trigger: { channel: "webhook", conditions: [{ type: "regex", value: "lead" }] },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(webhook)).toContain(
      'Trigger: When a webhook POST arrives (only when it matches "lead").'
    );
  });

  it("renders the calendar event, offset, calendar, per-guest, and conditions", () => {
    const start = {
      version: 1,
      trigger: {
        channel: "calendar",
        on: "event_start",
        leadMinutes: 30,
        calendar: "shared",
        perGuest: true,
        conditions: [{ type: "contains", value: "consult" }]
      },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(start)).toContain(
      'Trigger: When a calendar event starts, 30 minutes before, on the shared calendar, once per guest (only when it contains "consult").'
    );
    const created = {
      version: 1,
      trigger: { channel: "calendar", on: "event_created", calendar: "primary", conditions: [] },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(created)).toContain(
      "Trigger: When a calendar event is created on the primary calendar."
    );
    const ended = {
      version: 1,
      trigger: { channel: "calendar", on: "event_end", followMinutes: 60, conditions: [] },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(ended)).toContain(
      "Trigger: When a calendar event ends, 60 minutes after."
    );
    const canceled = {
      version: 1,
      trigger: { channel: "calendar", on: "event_canceled", conditions: [] },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(canceled)).toContain("Trigger: When a calendar event is canceled.");
    // connectionId is a workspace-connection UUID and is not shown.
    const withConnection = {
      version: 1,
      trigger: {
        channel: "calendar",
        on: "event_created",
        connectionId: "22222222-2222-4222-8222-222222222222",
        conditions: []
      },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(withConnection)).not.toContain("22222222-2222-4222-8222-222222222222");
  });

  it("renders the inbound voice caller number or saved contact", () => {
    const byNumber = {
      version: 1,
      trigger: { channel: "voice", fromE164: "+14155551234" },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(byNumber)).toContain(
      "Trigger: When a call comes in from +14155551234."
    );
    const byRef = {
      version: 1,
      trigger: {
        channel: "voice",
        fromRef: { source: "employee", id: "33333333-3333-4333-8333-333333333333" }
      },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(byRef)).toContain(
      "Trigger: When a call comes in from the saved contact."
    );
  });

  it("renders contact_created and owner_assigned conditions", () => {
    const created = {
      version: 1,
      trigger: { channel: "contact_created", conditions: [{ type: "contains", value: "VIP" }] },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(created)).toContain(
      'Trigger: When a new contact is added (only when it contains "VIP").'
    );
    const assigned = {
      version: 1,
      trigger: {
        channel: "owner_assigned",
        conditions: [
          {
            type: "from_matches",
            ref: { source: "employee", id: "44444444-4444-4444-8444-444444444444" }
          }
        ]
      },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(assigned)).toContain(
      "Trigger: When an owner is assigned (only when it is from the saved contact)."
    );
  });

  it("renders the tag_changed tag and change", () => {
    const removed = {
      version: 1,
      trigger: {
        channel: "tag_changed",
        tag: "New Lead",
        change: "removed",
        conditions: [{ type: "contains", value: "x" }]
      },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(removed)).toContain(
      'Trigger: When the "New Lead" tag is removed from a contact (only when it contains "x").'
    );
    const added = {
      version: 1,
      trigger: { channel: "tag_changed", tag: "New Lead", conditions: [] },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(added)).toContain('Trigger: When a contact is tagged "New Lead".');
    const anyTag = {
      version: 1,
      trigger: { channel: "tag_changed", conditions: [] },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(anyTag)).toContain("Trigger: When a contact is tagged.");
  });

  it("renders the birthday send time and timezone", () => {
    const definition = {
      version: 1,
      trigger: {
        channel: "birthday",
        time: "08:00",
        timezone: "America/Phoenix",
        conditions: [{ type: "contains", value: "x" }]
      },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(definition)).toContain(
      'Trigger: On a contact birthday, at 8:00 AM America/Phoenix (only when it contains "x").'
    );
    // With no time the 09:00 default is the send time, so it is stated;
    // with no timezone there is no zone to state (the default is the
    // business timezone, which the definition does not carry).
    const defaults = {
      version: 1,
      trigger: { channel: "birthday", conditions: [] },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(defaults)).toContain("Trigger: On a contact birthday, at 9:00 AM.");
  });

  it("renders the inbound_call_completed re-enrollment window and conditions", () => {
    const definition = {
      version: 1,
      trigger: {
        channel: "inbound_call_completed",
        reenrollAfterDays: 30,
        conditions: [{ type: "contains", value: "booked" }]
      },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(definition)).toContain(
      'Trigger: When an inbound call ends (only when it contains "booked"; same contact can trigger again after 30 days).'
    );
    // With no reenrollAfterDays the 60-day default applies and is not
    // stated; the line stays the plain one.
    const defaults = {
      version: 1,
      trigger: { channel: "inbound_call_completed", conditions: [] },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(defaults)).toContain("Trigger: When an inbound call ends.");
  });
});

describe("describeAiFlowDraft flow-level fields (brief 20)", () => {
  it("lists the extra OR triggers after the primary trigger", () => {
    const definition = {
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      triggers: [
        { channel: "email", connectionId: "11111111-1111-4111-8111-111111111111", conditions: [] },
        { channel: "schedule", time: "09:00", timezone: "America/Phoenix" }
      ],
      steps: []
    } as AiFlowDefinition;
    const summary = describeAiFlowDraft(definition);
    expect(summary).toContain("Trigger: When a text message arrives.");
    expect(summary).toContain("Or: When an email arrives.");
    expect(summary).toContain("Or: Daily at 9:00 AM America/Phoenix.");
  });

  it("adds days of the week to the flow time window", () => {
    const definition = {
      version: 1,
      trigger: { channel: "manual" },
      timeWindow: { timezone: "America/Denver", start: "09:00", end: "20:00", daysOfWeek: [1, 2, 3, 4, 5] },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(definition)).toContain(
      "Messages only go out between 9:00 AM and 8:00 PM America/Denver (Mon, Tue, Wed, Thu, Fri)."
    );
  });

  it("states the drip pacing and the reply options", () => {
    const paced = {
      version: 1,
      trigger: { channel: "manual" },
      drip: { intervalMinutes: 15 },
      options: { suppressDefaultReply: true, stopOnResponse: true },
      steps: []
    } as AiFlowDefinition;
    const summary = describeAiFlowDraft(paced);
    expect(summary).toContain("Runs start at least 15 minutes apart.");
    expect(summary).toContain("Inbound texts get no automatic reply.");
    expect(summary).toContain("A reply from the lead cancels their pending runs.");
    const paused = {
      version: 1,
      trigger: { channel: "manual" },
      options: { pauseOnResponse: { days: 3 } },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(paused)).toContain("A reply pauses their pending runs for 3 days.");
  });
});

describe("describeAiFlowDraft step audit (brief 20)", () => {
  const guard = { var: "vars.reply_text", contains: "yes" };
  const guardText = ' (only when reply text contains "yes")';

  function definitionWithStep(step: unknown): AiFlowDefinition {
    return { version: 1, trigger: { channel: "manual" }, steps: [step] } as AiFlowDefinition;
  }

  it("renders the step guard on read-only steps and explains why nothing else is shown", () => {
    // extract_url, browse_extract, extract_text, email_extract, doc_extract,
    // email_organize, http_call, math, browse_action, recall_url,
    // upsert_customer, generate_image, run_agent, classify, update_contact:
    // these read, compute, or file things. They send nothing to anyone and
    // carry no timing, so the guard is the only send-relevant field.
    const types = [
      "extract_url",
      "browse_extract",
      "extract_text",
      "email_extract",
      "doc_extract",
      "email_organize",
      "http_call",
      "math",
      "browse_action",
      "recall_url",
      "upsert_customer",
      "generate_image",
      "run_agent",
      "classify",
      "update_contact"
    ] as const;
    for (const type of types) {
      const summary = describeAiFlowDraft(
        definitionWithStep({ id: "s1", type, when: guard })
      );
      expect(summary).toContain(`1. Do ${type}.${guardText}`);
    }
  });

  it("renders send_sms quiet hours, the email fallback, and not the location id", () => {
    // locationId is a Places UUID the summary cannot name; it is not shown.
    const definition = definitionWithStep({
      id: "s1",
      type: "send_sms",
      to: "+14805551234",
      body: "Hi.",
      quietHours: {
        timezone: "America/Denver",
        noSendAfter: "20:00",
        resumeAt: "09:00",
        emailFallbackVar: "lead_email"
      },
      locationId: "55555555-5555-4555-8555-555555555555",
      when: guard
    });
    const summary = describeAiFlowDraft(definition);
    expect(summary).toContain(`1. Send a text to +14805551234: "Hi."${guardText}`);
    expect(summary).toContain(
      "Texts only go out between 9:00 AM and 8:00 PM America/Denver (outside that window, emailed to lead email)."
    );
    expect(summary).not.toContain("55555555-5555-4555-8555-555555555555");
  });

  it("renders the whatsapp guard", () => {
    const summary = describeAiFlowDraft(
      definitionWithStep({ id: "s1", type: "send_whatsapp", to: "+14805551234", body: "Hello.", when: guard })
    );
    expect(summary).toContain(`1. Send a WhatsApp message to +14805551234: "Hello."${guardText}`);
  });

  it("renders the comment reply mode and the comment id", () => {
    const privateReply = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "reply_to_comment",
        replyMode: "private",
        body: "Thanks!",
        commentId: "987654321",
        when: guard
      })
    );
    expect(privateReply).toContain(
      `1. Reply to the Instagram comment (privately): "Thanks!" (on 987654321)${guardText}`
    );
    const publicReply = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "reply_to_comment",
        replyMode: "public",
        body: "Thanks!"
      })
    );
    expect(publicReply).toContain('1. Reply to the Instagram comment (publicly): "Thanks!"');
  });

  it("renders send_email cc, bcc, threading, and reply-all, and not the connection id", () => {
    // fromConnectionId is a workspace-connection UUID and is not shown.
    const definition = definitionWithStep({
      id: "s1",
      type: "send_email",
      to: "lead@example.com",
      cc: ["cc@example.com"],
      bcc: ["bcc@example.com"],
      subject: "Hi",
      body: "Hello.",
      replyToEmailLogId: "{{trigger.email_log_id}}",
      replyAll: false,
      fromConnectionId: "66666666-6666-4666-8666-666666666666",
      when: guard
    });
    const summary = describeAiFlowDraft(definition);
    expect(summary).toContain(
      `1. Send an email to lead@example.com: "Hi" (cc: cc@example.com, bcc: bcc@example.com) (as a reply in the same thread, reply-all off)${guardText}`
    );
    expect(summary).not.toContain("66666666-6666-4666-8666-666666666666");
  });

  it("renders share_document title, channel, and message, and not the document id", () => {
    // documentId is a Google Drive UUID the summary cannot name; not shown.
    const definition = definitionWithStep({
      id: "s1",
      type: "share_document",
      documentId: "77777777-7777-4777-8777-777777777777",
      documentTitle: "Price sheet",
      to: "+14805551234",
      via: "email",
      messageTemplate: "Here is the price sheet: {{share_url}}.",
      when: guard
    });
    const summary = describeAiFlowDraft(definition);
    expect(summary).toContain(
      `1. Share "Price sheet" with +14805551234 via email: "Here is the price sheet: share url."${guardText}`
    );
    expect(summary).not.toContain("77777777-7777-4777-8777-777777777777");
    const smsShare = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "share_document",
        documentId: "77777777-7777-4777-8777-777777777777",
        documentTitle: "Price sheet",
        to: "+14805551234"
      })
    );
    expect(smsShare).toContain('1. Share "Price sheet" with +14805551234 via SMS');
  });

  it("renders the approval gate coverage and cooldown", () => {
    const definition = definitionWithStep({
      id: "s1",
      type: "approval_gate",
      prompt: "Approve?",
      guardsNextSteps: 3,
      cooldown: { key: "gate-{{trigger.thread_id}}", minutes: 60 },
      allowModify: { redraftStepId: "s2" },
      when: guard
    });
    // allowModify is a redraft path, not a send field, so it is not shown.
    expect(describeAiFlowDraft(definition)).toContain(
      `1. Wait for approval: "Approve?" (covers the next 3 steps) (at most once every 60 minutes)${guardText}`
    );
  });

  it("renders the notify cooldowns and the lead-owner fallbacks", () => {
    const owner = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "notify_owner",
        message: "Lead!",
        cooldown: { key: "k", minutes: 30 },
        when: guard
      })
    );
    expect(owner).toContain(`1. Notify the owner: "Lead!" (at most once every 30 minutes)${guardText}`);
    const leadOwner = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "notify_lead_owner",
        message: "Replied.",
        unownedFallback: "team",
        teamTagTemplate: "buyer",
        when: guard
      })
    );
    // phoneVar and nameVar locate the contact to notify about; they do not
    // change who is notified, so they are not shown.
    expect(leadOwner).toContain(
      `1. Notify the lead owner: "Replied." (or the whole team when the lead has no owner) (only teammates tagged buyer)${guardText}`
    );
  });

  it("renders the sleep date and relative templates with offsets and zones", () => {
    const untilDate = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "sleep",
        untilDateTemplate: "{{vars.renewal_date}}",
        timezone: "America/Phoenix",
        when: guard
      })
    );
    expect(untilDate).toContain(`1. Wait until renewal date America/Phoenix.${guardText}`);
    const before = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "sleep",
        relativeToTemplate: "{{trigger.starts_at}}",
        offsetMinutes: -60,
        timezone: "America/Phoenix",
        when: guard
      })
    );
    expect(before).toContain(`1. Wait until starts at, 60 minutes before America/Phoenix.${guardText}`);
    const after = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "sleep",
        relativeToTemplate: "{{trigger.starts_at}}",
        offsetMinutes: 60,
        timezone: "America/Phoenix"
      })
    );
    expect(after).toContain("1. Wait until starts at, 60 minutes after America/Phoenix.");
    const noOffset = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "sleep",
        relativeToTemplate: "{{trigger.starts_at}}",
        timezone: "America/Phoenix"
      })
    );
    expect(noOffset).toContain("1. Wait until starts at America/Phoenix.");
    // An offset with no relativeToTemplate is not a valid sleep mode, so it
    // falls through to the bare "Wait." and the offset is not shown.
    const offsetOnly = describeAiFlowDraft(
      definitionWithStep({ id: "s1", type: "sleep", offsetMinutes: 60 })
    );
    expect(offsetOnly).toContain("1. Wait.");
    expect(offsetOnly).not.toContain("60 minutes");
  });

  it("renders check_calendar identity and lookahead", () => {
    const definition = definitionWithStep({
      id: "s1",
      type: "check_calendar",
      emailTemplate: "lead@example.com",
      nameTemplate: "Pat Example",
      days: 7,
      saveAs: "has_booking",
      when: guard
    });
    // nameTemplate identifies whose calendar is checked; the email is the
    // fallback when no name is given, so only the name shows here.
    expect(describeAiFlowDraft(definition)).toContain(
      `1. Check the calendar for an existing booking for Pat Example (next 7 days).${guardText}`
    );
  });

  it("renders wait_for_reply timeout and the template that sets it", () => {
    const definition = definitionWithStep({
      id: "s1",
      type: "wait_for_reply",
      phoneVar: "lead_phone",
      timeoutMinutes: 60,
      timeoutMinutesTemplate: "{{vars.report_wait_minutes}}",
      when: guard
    });
    // phoneVar is the lead's own reply source, not a recipient, so it is not
    // shown; the timeout template is shown because it sets when the wait ends.
    expect(describeAiFlowDraft(definition)).toContain(
      `1. Wait up to 60 minutes for a reply (timeout set by report wait minutes).${guardText}`
    );
  });

  it("renders follow_up_cadence and explains why the contact vars are not shown", () => {
    // phoneVar, emailVar, and nameVar identify the contact the cadence runs
    // for; they do not change when or to whom it sends, so they are not shown.
    const definition = definitionWithStep({
      id: "s1",
      type: "follow_up_cadence",
      source: "inline",
      phoneVar: "lead_phone",
      emailVar: "lead_email",
      nameVar: "lead_first_name",
      when: guard
    });
    const summary = describeAiFlowDraft(definition);
    expect(summary).toContain(`1. Run the follow-up cadence (inline schedule).${guardText}`);
    expect(summary).not.toContain("lead_phone");
    expect(summary).not.toContain("lead_email");
  });
});

describe("describeAiFlowDraft call and voice steps (brief 20)", () => {
  const guard = { var: "vars.reply_text", contains: "yes" };
  const guardText = ' (only when reply text contains "yes")';

  function definitionWithStep(step: unknown): AiFlowDefinition {
    return { version: 1, trigger: { channel: "manual" }, steps: [step] } as AiFlowDefinition;
  }

  it("renders place_ai_call summary recipients, transfer, and wait", () => {
    const definition = definitionWithStep({
      id: "s1",
      type: "place_ai_call",
      toVar: "lead_phone",
      personaTemplate: "Hi, this is BA Fitness.",
      notifyOwner: true,
      copySummaryToAssignedAgent: true,
      transfer: { toE164: "+14155550000", preSmsTemplate: "Transferring now." },
      waitMinutes: 30,
      callWindow: { timezone: "America/Denver", start: "09:00", end: "17:00", daysOfWeek: [1, 2, 3, 4, 5], outside: "skip" },
      when: guard
    });
    // personaTemplate and the call content are not shown (they are what the
    // call says, not when or to whom); the call window is its own line.
    const summary = describeAiFlowDraft(definition);
    expect(summary).toContain(
      `1. Call the lead's phone (AI call) (summary to the owner) (copy to the assigned agent) (transfer to +14155550000) (pre-alert: "Transferring now.") (waits up to 30 minutes for the outcome).${guardText}`
    );
    expect(summary).toContain(
      "Calls only go out between 9:00 AM and 5:00 PM America/Denver (Mon, Tue, Wed, Thu, Fri), skipped outside the window."
    );
  });

  it("renders place_ai_call summary by number, saved contact, and first reach target", () => {
    const byNumber = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "place_ai_call",
        toVar: "lead_phone",
        notifyE164: "+14155551111",
        reachTeammate: {
          refs: [
            { source: "employee", id: "88888888-8888-4888-8888-888888888888", label: "Pat" },
            { source: "employee", id: "99999999-9999-4999-8999-999999999999", label: "Sam" }
          ],
          ringSeconds: 20,
          rotateFirst: 2,
          reachAssignedAgentFirst: true
        },
        when: guard
      })
    );
    expect(byNumber).toContain(
      `1. Call the lead's phone (AI call) (summary to +14155551111) (reach Pat, then Sam, 20s each, rotating the first 2, assigned agent first).${guardText}`
    );
    const byRef = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "place_ai_call",
        toVar: "lead_phone",
        notifyRef: { source: "employee", id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }
      })
    );
    expect(byRef).toContain('1. Call the lead\'s phone (AI call) (summary to the saved contact).');
    const firstReach = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "place_ai_call",
        toVar: "lead_phone",
        notifyFirstReachTarget: true,
        reachTeammate: {
          refs: [{ source: "employee", id: "88888888-8888-4888-8888-888888888888", label: "Pat" }]
        }
      })
    );
    expect(firstReach).toContain(
      '1. Call the lead\'s phone (AI call) (summary to the first teammate reached) (reach Pat).'
    );
  });

  it("renders arm_voice_transfer target and window", () => {
    const definition = definitionWithStep({
      id: "s1",
      type: "arm_voice_transfer",
      toE164: "+14155550000",
      windowMinutes: 30,
      whisper: "Connecting you now.",
      when: guard
    });
    // whisper is the transfer greeting, not a send field, so it is not shown.
    expect(describeAiFlowDraft(definition)).toContain(
      `1. Arm a live-transfer window to +14155550000 for 30 minutes.${guardText}`
    );
    const byRef = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "arm_voice_transfer",
        toRef: { source: "employee", id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }
      })
    );
    expect(byRef).toContain("1. Arm a live-transfer window to the saved contact for 20 minutes.");
  });

  it("renders voice_brief source, note, and call window", () => {
    const definition = definitionWithStep({
      id: "s1",
      type: "voice_brief",
      fromE164: "+14155551234",
      noteTemplate: "The lead wants a morning call.",
      withinMinutes: 30,
      when: guard
    });
    expect(describeAiFlowDraft(definition)).toContain(
      `1. Brief the AI on the live call from +14155551234: "The lead wants a morning call." (only calls started within 30 minutes)${guardText}`
    );
  });

  it("renders wait_for_call source, timeout, window, and start wait", () => {
    const definition = definitionWithStep({
      id: "s1",
      type: "wait_for_call",
      fromE164: "+14155551234",
      withinMinutes: 30,
      timeoutMinutes: 60,
      awaitStartMinutes: 5,
      when: guard
    });
    expect(describeAiFlowDraft(definition)).toContain(
      `1. Wait for the live call from +14155551234 to end (up to 60 minutes) (only calls started within 30 minutes) (wait up to 5 minutes for the call to start).${guardText}`
    );
  });

  it("renders goal events in words", () => {
    const definition = definitionWithStep({
      id: "s1",
      type: "goal",
      label: "Signed up",
      events: [{ kind: "replied" }, { kind: "tag_added", tag: "Signed up" }],
      when: guard
    });
    expect(describeAiFlowDraft(definition)).toContain(
      `1. Goal "Signed up": skip ahead when the lead replies or the "Signed up" tag is added.${guardText}`
    );
    const booked = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "goal",
        label: "Booked",
        events: [{ kind: "appointment_booked" }, { kind: "claimed" }]
      })
    );
    expect(booked).toContain(
      '1. Goal "Booked": skip ahead when an appointment is booked or a teammate claims the lead.'
    );
  });

  it("renders route_to_team recipient, reply window, quiet hours, reminders, and owner-direct", () => {
    const definition = definitionWithStep({
      id: "s1",
      type: "route_to_team",
      offerTemplate: "New lead: {{lead_first_name}}",
      responseMinutes: 30,
      ownerFallbackTemplate: "No one claimed it.",
      agentName: "Pat",
      offerWindow: { timezone: "America/Phoenix", quietStart: "20:00", quietEnd: "09:00", graceMinutes: 30 },
      unclaimedReminders: { rounds: 2, intervalMinutes: 15 },
      ownerDirectWhen: { var: "vars.price_band", equals: "over_1m" },
      ownerDirectTemplate: "High-value lead.",
      claimedNotifyEmail: "team@example.com",
      when: guard
    });
    // ownerFallbackTemplate and ownerDirectTemplate are the offer text, not
    // send fields, so they are not shown; claimedNotifyTemplate, firstToClaim,
    // and shareContactHistory are behavioral flags with no audience change.
    expect(describeAiFlowDraft(definition)).toContain(
      `1. Offer the lead to Pat (30 minutes to reply) (quiet hours 8:00 PM-9:00 AM America/Phoenix, claim deadline 30 minutes after) (remind 2 more times, every 15 minutes) (kept for the owner when price band equals "over_1m") (claim email to team@example.com): "New lead: the lead"${guardText}`
    );
  });

  it("renders route_to_team recipient variants", () => {
    const broadcast = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "route_to_team",
        offerTemplate: "New lead.",
        broadcastAll: true
      })
    );
    expect(broadcast).toContain('1. Offer the lead to the whole team: "New lead."');
    const names = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "route_to_team",
        offerTemplate: "New lead.",
        agentNames: ["Pat", "Sam"]
      })
    );
    expect(names).toContain('1. Offer the lead to Pat, Sam: "New lead."');
    const tagged = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "route_to_team",
        offerTemplate: "New lead.",
        teamTagTemplate: "buyer"
      })
    );
    expect(tagged).toContain('1. Offer the lead to teammates tagged buyer: "New lead."');
    const byNameVar = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "route_to_team",
        offerTemplate: "New lead.",
        agentNameVar: "vars.owner_name"
      })
    );
    expect(byNameVar).toContain('1. Offer the lead to the teammate named in owner name: "New lead."');
    const byRef = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "route_to_team",
        offerTemplate: "New lead.",
        agentRef: { source: "employee", id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" }
      })
    );
    expect(byRef).toContain('1. Offer the lead to the saved contact: "New lead."');
    const rotation = describeAiFlowDraft(
      definitionWithStep({ id: "s1", type: "route_to_team", offerTemplate: "New lead." })
    );
    expect(rotation).toContain('1. Offer the lead to the team (rotation): "New lead."');
  });

  it("renders warm_call recipient, reply window, and offer text", () => {
    const definition = definitionWithStep({
      id: "s1",
      type: "warm_call",
      phoneVar: "lead_phone",
      nameVar: "lead_first_name",
      offerTemplate: "Reply 1 and I'll call you.",
      responseMinutes: 5,
      when: guard
    });
    // nameVar identifies the lead in the offer; it is not shown separately.
    expect(describeAiFlowDraft(definition)).toContain(
      `1. Offer the owner a warm call to the lead's phone: "Reply 1 and I'll call you." (5 minutes to reply)${guardText}`
    );
  });

  it("renders ring_handoff target and ring time", () => {
    const byNumber = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "ring_handoff",
        toE164: "+14155550000",
        ringSeconds: 30,
        when: guard
      })
    );
    expect(byNumber).toContain(`1. Ring +14155550000 for 30 seconds.${guardText}`);
    const byRef = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "ring_handoff",
        toRef: { source: "employee", id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" }
      })
    );
    expect(byRef).toContain("1. Ring the saved contact.");
  });

  it("renders voice_ai_intake answering, summary recipient, and digit presses", () => {
    const first = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "voice_ai_intake",
        notifyE164: "+14155551111",
        answerFirst: true,
        acceptDigits: [{ digit: "1", afterSeconds: 2 }],
        mediaStartSeconds: 2,
        when: guard
      })
    );
    // personaTemplate and captureFields are call content, not send fields.
    expect(first).toContain(
      `1. AI takes the call (answers first) and texts the summary to +14155551111 (presses 1 after answering) (waits 2s before speaking).${guardText}`
    );
    const handoff = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "voice_ai_intake",
        notifyRef: { source: "employee", id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" },
        alsoNotifyE164: "+14155552222",
        acceptOnPrompt: { digit: "1", fallbackSeconds: 10 }
      })
    );
    expect(handoff).toContain(
      "1. AI takes the call (after the ring handoff misses) and texts the summary to the saved contact (copy to +14155552222) (presses 1 when asked, falling back after 10s)."
    );
  });

  it("renders voice_transfer targets, ring times, whisper, and missed callback", () => {
    const single = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "voice_transfer",
        toE164: "+14155550000",
        ringSeconds: 30,
        whisper: "Connecting you.",
        missedCallback: false,
        when: guard
      })
    );
    expect(single).toContain(
      `1. Transfer the caller to +14155550000 (ring 30s): "Connecting you." (no missed callback).${guardText}`
    );
    const ladder = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "voice_transfer",
        targets: [
          { toE164: "+14155550000", ringSeconds: 20 },
          { toRef: { source: "employee", id: "ffffffff-ffff-4fff-8fff-ffffffffffff" }, ringSeconds: 30 }
        ]
      })
    );
    expect(ladder).toContain(
      "1. Transfer the caller to +14155550000 (20s), then the saved contact (30s)."
    );
  });

  it("renders outbound_call target and summary recipient", () => {
    const definition = definitionWithStep({
      id: "s1",
      type: "outbound_call",
      toE164: "+14155551234",
      notifyRef: { source: "employee", id: "11111111-2222-4333-8444-555555555555" },
      when: guard
    });
    // personaTemplate and captureFields are call content, not send fields.
    expect(describeAiFlowDraft(definition)).toContain(
      `1. Place an outbound AI call to +14155551234 and text the summary to the saved contact.${guardText}`
    );
    const fromPlaceCall = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "outbound_call",
        notifyE164: "+14155551111"
      })
    );
    expect(fromPlaceCall).toContain(
      "1. Place an outbound AI call to the number from the Place call entry and text the summary to +14155551111."
    );
  });

  it("renders the branch guard on the first line and keeps arm conditions off", () => {
    const definition = definitionWithStep({
      id: "s1",
      type: "branch",
      question: "Did they reply?",
      branches: [
        {
          id: "b1",
          label: "yes",
          condition: { var: "vars.reply_text", contains: "yes" },
          steps: [
            {
              id: "s2",
              type: "notify_owner",
              message: "They replied.",
              when: { var: "vars.x", equals: "y" }
            }
          ]
        }
      ],
      else: [{ id: "s3", type: "sleep", minutes: 30 }],
      when: { var: "vars.lead_type", equals: "buyer" }
    });
    const summary = describeAiFlowDraft(definition);
    // The branch guard goes on the first line; each nested step carries its
    // own guard. The arm condition is not rendered separately: the arm label
    // ("yes") is the human wording for it.
    expect(summary).toContain('1. Branch on "Did they reply?": (only when lead type equals "buyer")');
    expect(summary).toContain("If yes:");
    expect(summary).toContain('Notify the owner: "They replied." (only when x equals "y")');
    expect(summary).toContain("Otherwise:");
    expect(summary).toContain("Wait 30 minutes.");
    expect(summary).not.toContain('If yes (only when');
  });
});

describe("describeAiFlowDraft reach teammate pre-alert (brief 21)", () => {
  function definitionWithStep(step: unknown): AiFlowDefinition {
    return { version: 1, trigger: { channel: "manual" }, steps: [step] } as AiFlowDefinition;
  }

  it("renders place_ai_call reachTeammate preSmsTemplate inside the reach part", () => {
    const summary = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "place_ai_call",
        toVar: "lead_phone",
        reachTeammate: {
          refs: [
            { source: "employee", id: "88888888-8888-4888-8888-888888888888", label: "Pat" }
          ],
          preSmsTemplate: "Lead calling: {{lead_name}}"
        }
      })
    );
    expect(summary).toContain("reach Pat");
    expect(summary).toContain(
      'each teammate is texted as their phone rings: "Lead calling: lead name"'
    );
  });

  it("renders place_ai_call reachTeammate without preSmsTemplate exactly as before", () => {
    const summary = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "place_ai_call",
        toVar: "lead_phone",
        reachTeammate: {
          refs: [
            { source: "employee", id: "88888888-8888-4888-8888-888888888888", label: "Pat" }
          ],
          ringSeconds: 20
        }
      })
    );
    expect(summary).toContain("1. Call the lead's phone (AI call) (reach Pat, 20s each).");
    expect(summary).not.toContain("texted as their phone rings");
  });

  it("still renders place_ai_call transfer preSmsTemplate as a pre-alert", () => {
    const summary = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "place_ai_call",
        toVar: "lead_phone",
        transfer: { toE164: "+14155550000", preSmsTemplate: "Transferring now." }
      })
    );
    expect(summary).toContain(
      '1. Call the lead\'s phone (AI call) (transfer to +14155550000) (pre-alert: "Transferring now.").'
    );
  });
});

describe("describeAiFlowDraft coverage edges (brief 20)", () => {
  function definitionWithStep(step: unknown): AiFlowDefinition {
    return { version: 1, trigger: { channel: "manual" }, steps: [step] } as AiFlowDefinition;
  }

  function definitionWithTrigger(trigger: unknown): AiFlowDefinition {
    return { version: 1, trigger, steps: [] } as AiFlowDefinition;
  }

  it("renders an out-of-range day of week as the number", () => {
    // renderDayList falls back to the raw number for a day outside 0-6.
    const definition = {
      version: 1,
      trigger: { channel: "manual" },
      timeWindow: { timezone: "America/Denver", start: "09:00", end: "20:00", daysOfWeek: [7] },
      steps: []
    } as AiFlowDefinition;
    expect(describeAiFlowDraft(definition)).toContain(
      "Messages only go out between 9:00 AM and 8:00 PM America/Denver (7)."
    );
  });

  it("renders conditions with no value, an unknown type, and a bare from_matches", () => {
    const noValue = definitionWithTrigger({
      channel: "sms",
      conditions: [{ type: "contains" }, { type: "regex" }]
    });
    expect(describeAiFlowDraft(noValue)).toContain(
      'Trigger: When a text message arrives (only when it contains "" and matches "").'
    );
    const unknown = definitionWithTrigger({
      channel: "sms",
      conditions: [{ type: "starts_with", value: "Hi" }]
    });
    // An unknown condition type renders as itself; the summary never hides a
    // condition it cannot phrase.
    expect(describeAiFlowDraft(unknown)).toContain(
      "Trigger: When a text message arrives (only when it starts_with)."
    );
    const bare = definitionWithTrigger({
      channel: "sms",
      conditions: [{ type: "from_matches" }]
    });
    expect(describeAiFlowDraft(bare)).toContain(
      "Trigger: When a text message arrives (only when it is from a contact)."
    );
  });

  it("renders notEquals, blank, and bare step guards", () => {
    const notEquals = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "send_sms",
        to: "+14805551234",
        body: "Hi.",
        when: { var: "vars.reply_text", notEquals: "no" }
      })
    );
    expect(notEquals).toContain(
      '1. Send a text to +14805551234: "Hi." (only when reply text is not "no")'
    );
    const blank = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "send_sms",
        to: "+14805551234",
        body: "Hi.",
        when: { var: "vars.reply_text", blank: true }
      })
    );
    expect(blank).toContain('1. Send a text to +14805551234: "Hi." (only when reply text is blank)');
    // A guard with no operator at all renders just the subject; the schema
    // requires exactly one operator, so this only happens on a cast.
    const bare = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "send_sms",
        to: "+14805551234",
        body: "Hi.",
        when: { var: "vars.reply_text" }
      })
    );
    expect(bare).toContain('1. Send a text to +14805551234: "Hi." (only when reply text)');
  });

  it("renders calendar event variants with and without a calendar", () => {
    const startNoCalendar = definitionWithTrigger({
      channel: "calendar",
      on: "event_start",
      leadMinutes: 30,
      conditions: []
    });
    expect(describeAiFlowDraft(startNoCalendar)).toContain(
      "Trigger: When a calendar event starts, 30 minutes before."
    );
    const endNoFollow = definitionWithTrigger({
      channel: "calendar",
      on: "event_end",
      calendar: "primary",
      conditions: []
    });
    expect(describeAiFlowDraft(endNoFollow)).toContain(
      "Trigger: When a calendar event ends on the primary calendar."
    );
    const endBare = definitionWithTrigger({
      channel: "calendar",
      on: "event_end",
      conditions: []
    });
    expect(describeAiFlowDraft(endBare)).toContain("Trigger: When a calendar event ends.");
    const endFollowCalendar = definitionWithTrigger({
      channel: "calendar",
      on: "event_end",
      followMinutes: 60,
      calendar: "shared",
      conditions: []
    });
    expect(describeAiFlowDraft(endFollowCalendar)).toContain(
      "Trigger: When a calendar event ends, 60 minutes after, on the shared calendar."
    );
    const canceledCalendar = definitionWithTrigger({
      channel: "calendar",
      on: "event_canceled",
      calendar: "shared",
      conditions: []
    });
    expect(describeAiFlowDraft(canceledCalendar)).toContain(
      "Trigger: When a calendar event is canceled on the shared calendar."
    );
    const bareCalendar = definitionWithTrigger({
      channel: "calendar",
      calendar: "primary",
      conditions: []
    });
    expect(describeAiFlowDraft(bareCalendar)).toContain(
      "Trigger: When a calendar event matches on the primary calendar."
    );
  });

  it("renders a tag removal with no tag", () => {
    const definition = definitionWithTrigger({
      channel: "tag_changed",
      change: "removed",
      conditions: []
    });
    expect(describeAiFlowDraft(definition)).toContain(
      "Trigger: When a tag is removed from a contact."
    );
  });

  it("falls back to the step type for an unknown step", () => {
    // The default arm only runs for a step type the switch does not know.
    const definition = definitionWithStep({ id: "s1", type: "teleport" });
    expect(describeAiFlowDraft(definition)).toContain("1. Do teleport.");
  });

  it("renders send_email with only cc, only bcc, and a reply without reply-all off", () => {
    const ccOnly = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "send_email",
        to: "lead@example.com",
        cc: ["cc@example.com"],
        subject: "Hi",
        body: "Hello."
      })
    );
    expect(ccOnly).toContain('1. Send an email to lead@example.com: "Hi" (cc: cc@example.com)');
    expect(ccOnly).not.toContain("bcc");
    const bccOnly = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "send_email",
        to: "lead@example.com",
        bcc: ["bcc@example.com"],
        subject: "Hi",
        body: "Hello."
      })
    );
    expect(bccOnly).toContain('1. Send an email to lead@example.com: "Hi" (bcc: bcc@example.com)');
    expect(bccOnly).not.toContain("(cc:");
    const replyAllOn = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "send_email",
        to: "lead@example.com",
        subject: "Hi",
        body: "Hello.",
        replyToEmailLogId: "{{trigger.email_log_id}}",
        replyAll: true
      })
    );
    expect(replyAllOn).toContain(
      '1. Send an email to lead@example.com: "Hi" (as a reply in the same thread)'
    );
    expect(replyAllOn).not.toContain("reply-all off");
  });

  it("renders share_document with no title", () => {
    const definition = definitionWithStep({
      id: "s1",
      type: "share_document",
      documentId: "77777777-7777-4777-8777-777777777777",
      to: "+14805551234"
    });
    expect(describeAiFlowDraft(definition)).toContain(
      '1. Share "the document" with +14805551234 via SMS'
    );
  });

  it("renders check_calendar with each lookup identity and with none", () => {
    const byEmail = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "check_calendar",
        emailTemplate: "lead@example.com",
        days: 7,
        saveAs: "has_booking"
      })
    );
    expect(byEmail).toContain(
      "1. Check the calendar for an existing booking for lead@example.com (next 7 days)."
    );
    const byPhone = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "check_calendar",
        phoneTemplate: "+14805551234",
        days: 7,
        saveAs: "has_booking"
      })
    );
    expect(byPhone).toContain(
      "1. Check the calendar for an existing booking for +14805551234 (next 7 days)."
    );
    const bare = describeAiFlowDraft(
      definitionWithStep({ id: "s1", type: "check_calendar", saveAs: "has_booking" })
    );
    expect(bare).toContain("1. Check the calendar for an existing booking.");
  });

  it("renders place_ai_call transfer by saved contact without a pre-alert", () => {
    const definition = definitionWithStep({
      id: "s1",
      type: "place_ai_call",
      toVar: "lead_phone",
      transfer: { toRef: { source: "employee", id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } }
    });
    expect(describeAiFlowDraft(definition)).toContain(
      "1. Call the lead's phone (AI call) (transfer to the saved contact)."
    );
  });

  it("renders voice_brief and wait_for_call with no optional windows", () => {
    const brief = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "voice_brief",
        fromE164: "+14155551234",
        noteTemplate: "Morning call."
      })
    );
    expect(brief).toContain('1. Brief the AI on the live call from +14155551234: "Morning call."');
    const wait = describeAiFlowDraft(
      definitionWithStep({ id: "s1", type: "wait_for_call", fromE164: "+14155551234" })
    );
    expect(wait).toContain(
      "1. Wait for the live call from +14155551234 to end (up to 60 minutes)."
    );
  });

  it("renders a goal with an unknown event kind as itself", () => {
    // The default arm only runs for an event kind the switch does not know.
    const definition = definitionWithStep({
      id: "s1",
      type: "goal",
      label: "Done",
      events: [{ kind: "mystery_event" }]
    });
    expect(describeAiFlowDraft(definition)).toContain(
      '1. Goal "Done": skip ahead when mystery_event.'
    );
  });

  it("renders route_to_team offer window with no grace and no timezone", () => {
    const definition = definitionWithStep({
      id: "s1",
      type: "route_to_team",
      offerTemplate: "New lead.",
      agentName: "Pat",
      offerWindow: { quietStart: "20:00", quietEnd: "09:00" }
    });
    expect(describeAiFlowDraft(definition)).toContain(
      '1. Offer the lead to Pat (quiet hours 8:00 PM-9:00 AM): "New lead."'
    );
  });

  it("renders warm_call with no offer and no reply window", () => {
    const definition = definitionWithStep({
      id: "s1",
      type: "warm_call",
      phoneVar: "lead_phone",
      nameVar: "lead_first_name"
    });
    expect(describeAiFlowDraft(definition)).toContain(
      "1. Offer the owner a warm call to the lead's phone"
    );
  });

  it("renders ring_handoff with no target", () => {
    const definition = definitionWithStep({ id: "s1", type: "ring_handoff" });
    expect(describeAiFlowDraft(definition)).toContain("1. Ring the transfer target.");
  });

  it("renders voice_ai_intake copies and digit presses without timing notes", () => {
    const copyRef = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "voice_ai_intake",
        notifyE164: "+14155551111",
        alsoNotifyRef: { source: "employee", id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" },
        acceptDigits: [{ digit: "2" }]
      })
    );
    // An accept digit with no afterSeconds presses the digit with no timing
    // note.
    expect(copyRef).toContain(
      "1. AI takes the call (after the ring handoff misses) and texts the summary to +14155551111 (copy to the saved contact) (presses 2)."
    );
    const promptNoFallback = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "voice_ai_intake",
        notifyE164: "+14155551111",
        acceptOnPrompt: { digit: "1" }
      })
    );
    // An accept-on-prompt digit with no fallbackSeconds has no backstop note.
    expect(promptNoFallback).toContain(
      "1. AI takes the call (after the ring handoff misses) and texts the summary to +14155551111 (presses 1 when asked)."
    );
    const minimal = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "voice_ai_intake",
        notifyE164: "+14155551111"
      })
    );
    expect(minimal).toContain(
      "1. AI takes the call (after the ring handoff misses) and texts the summary to +14155551111."
    );
  });

  it("renders voice_transfer targets by ref, with no ring time, and the bare target", () => {
    const byRef = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "voice_transfer",
        toRef: { source: "employee", id: "ffffffff-ffff-4fff-8fff-ffffffffffff" }
      })
    );
    expect(byRef).toContain("1. Transfer the caller to the saved contact.");
    const bare = describeAiFlowDraft(
      definitionWithStep({ id: "s1", type: "voice_transfer" })
    );
    expect(bare).toContain("1. Transfer the caller to the transfer target.");
    const ladder = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "voice_transfer",
        targets: [
          { toRef: { source: "employee", id: "ffffffff-ffff-4fff-8fff-ffffffffffff" } },
          { ringSeconds: 20 }
        ]
      })
    );
    // A target with no number and no ref renders as the saved contact; a
    // target with no ring time shows no ring note.
    expect(ladder).toContain(
      "1. Transfer the caller to the saved contact, then the saved contact (20s)."
    );
  });

  it("renders outbound_call by ref, with a ref summary, and with no summary", () => {
    const byRef = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "outbound_call",
        toRef: { source: "contact", id: "11111111-2222-4333-8444-555555555555" },
        notifyRef: { source: "employee", id: "22222222-3333-4444-8555-666666666666" }
      })
    );
    expect(byRef).toContain(
      "1. Place an outbound AI call to the saved contact and text the summary to the saved contact."
    );
    const noSummary = describeAiFlowDraft(
      definitionWithStep({
        id: "s1",
        type: "outbound_call",
        toE164: "+14155551234"
      })
    );
    expect(noSummary).toContain("1. Place an outbound AI call to +14155551234.");
    expect(noSummary).not.toContain("text the summary");
  });
});
