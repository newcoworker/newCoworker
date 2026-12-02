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
    expect(summary).toContain("6. Check the calendar for an existing booking.");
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
    ["tag_changed", "When a contact tag changes."],
    ["owner_assigned", "When an owner is assigned."],
    ["birthday", "On a contact birthday."],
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
