import { describe, expect, it } from "vitest";
import {
  parseAiFlowDefinition,
  type AiFlowDefinition,
  type FlowStep
} from "@/lib/ai-flows/schema";
import { planStep } from "../supabase/functions/_shared/ai_flows/steps";
import { simulateTestAction } from "../supabase/functions/_shared/ai_flows/test_mode";
import { defaultFirstWeekCadence } from "../supabase/functions/_shared/follow_up_cadence";
import { patchHqMetaLeadDefinition } from "@/lib/follow-up/hq-meta-lead";

const QUESTIONNAIRE = "The questionnaire is here. Reply STOP to opt out.";

function leadFlow(steps: FlowStep[], options?: AiFlowDefinition["options"]): AiFlowDefinition {
  return {
    version: 1,
    trigger: { channel: "webhook", conditions: [] },
    ...(options ? { options } : {}),
    steps
  };
}

function extract(): FlowStep {
  return {
    id: "s_extract",
    type: "extract_text",
    fields: [
      { name: "lead_phone", description: "phone" },
      { name: "lead_email", description: "email" },
      { name: "lead_first_name", description: "first" },
      { name: "lead_name", description: "name" }
    ]
  };
}

function warm(): FlowStep {
  return { id: "s_warm", type: "warm_call", phoneVar: "lead_phone", nameVar: "lead_name", responseMinutes: 5 };
}

function textLead(): FlowStep {
  return {
    id: "s_text_lead",
    type: "send_sms",
    to: "{{vars.lead_phone}}",
    body: QUESTIONNAIRE,
    when: { var: "warm_call_outcome_continue", equals: "yes" }
  };
}

function goal(
  events: Array<{ kind: "appointment_booked" } | { kind: "tag_added"; tag: string }>
): FlowStep {
  return {
    id: "s_goal_booked",
    type: "goal",
    label: "Signed up or booked",
    events
  };
}

const FULL_EVENTS = [
  { kind: "appointment_booked" as const },
  { kind: "tag_added" as const, tag: "Signed up" },
  { kind: "tag_added" as const, tag: "Booked" }
];

function hqShape(): AiFlowDefinition {
  return leadFlow([
    extract(),
    {
      id: "s_phone_gate",
      type: "branch",
      question: "Do they have a phone?",
      branches: [
        {
          id: "b_none",
          label: "No phone",
          condition: { var: "lead_phone", equals: "none" },
          steps: [{ id: "s_note", type: "notify_owner", message: "No phone on this lead." }]
        }
      ],
      else: [
        warm(),
        textLead(),
        { id: "s_wait_reply", type: "wait_for_reply", phoneVar: "lead_phone" },
        {
          id: "s_followup_book",
          type: "send_sms",
          to: "{{vars.lead_phone}}",
          body: "Book a discovery call at /book/. Reply STOP to opt out.",
          when: { var: "reply_text", equals: "no_reply" }
        }
      ]
    },
    goal(FULL_EVENTS)
  ]);
}

function rejection(run: () => void): string {
  try {
    run();
  } catch (err) {
    const issues = (err as { issues?: string[] }).issues;
    return issues ? issues.join("\n") : String(err);
  }
  return "";
}

describe("follow_up_cadence authoring", () => {
  it("accepts a stored step and rejects a pasted schedule, a missing contact, and a bad inline schedule", () => {
    const stored = leadFlow([
      extract(),
      warm(),
      {
        id: "s_cadence",
        type: "follow_up_cadence",
        phoneVar: "lead_phone",
        emailVar: "lead_email",
        nameVar: "lead_first_name",
        when: { var: "warm_call_outcome_continue", notEquals: "no" }
      }
    ]);
    expect(parseAiFlowDefinition(stored).steps[2]).toMatchObject({
      type: "follow_up_cadence",
      phoneVar: "lead_phone"
    });

    expect(
      rejection(() =>
        parseAiFlowDefinition(
          leadFlow([
            extract(),
            {
              id: "s_cadence",
              type: "follow_up_cadence",
              source: "stored",
              phoneVar: "lead_phone",
              cadence: { version: 1 }
            }
          ])
        )
      )
    ).toMatch(/remove the copy pasted/);

    expect(
      rejection(() =>
        parseAiFlowDefinition(
          leadFlow([{ id: "s_cadence", type: "follow_up_cadence", nameVar: "lead_name" }, extract()])
        )
      )
    ).toMatch(/phone variable or an email/);

    const inline = defaultFirstWeekCadence({ timezone: "America/Phoenix", brand: "Northwind" });
    inline.touches[0] = { ...inline.touches[0], smsBody: "Hi {{vars.missing_name}} Reply STOP to opt out." };
    expect(
      rejection(() =>
        parseAiFlowDefinition(
          leadFlow([
            extract(),
            {
              id: "s_cadence",
              type: "follow_up_cadence",
              source: "inline",
              phoneVar: "lead_phone",
              cadence: inline
            }
          ])
        )
      )
    ).toMatch(/missing_name/);

    expect(
      rejection(() =>
        parseAiFlowDefinition(
          leadFlow([
            extract(),
            { id: "s_cadence", type: "follow_up_cadence", source: "inline", emailVar: "lead_email" }
          ])
        )
      )
    ).toMatch(/Schedule must be an object/);

    expect(
      rejection(() =>
        parseAiFlowDefinition(
          leadFlow([
            extract(),
            {
              id: "s_cadence",
              type: "follow_up_cadence",
              source: "inline",
              emailVar: "lead_email",
              cadence: { openingEmail: null }
            }
          ])
        )
      )
    ).toMatch(/Schedule/);

    expect(
      rejection(() =>
        parseAiFlowDefinition(
          leadFlow([
            extract(),
            {
              id: "s_cadence",
              type: "follow_up_cadence",
              source: "inline",
              phoneVar: "not_a_var",
              emailVar: "guest_email",
              cadence: "pasted"
            }
          ])
        )
      )
    ).toMatch(/not_a_var/);

    expect(
      rejection(() =>
        parseAiFlowDefinition(
          leadFlow([
            extract(),
            {
              id: "s_cadence",
              type: "follow_up_cadence",
              source: "inline",
              emailVar: "lead_email",
              cadence: { openingEmail: {}, touches: [{}] }
            }
          ])
        )
      )
    ).toMatch(/Schedule/);
  });
});

describe("planStep follow_up_cadence", () => {
  it("reads stored contacts and passes an inline schedule through", () => {
    const stored = planStep(
      { id: "s_cadence", type: "follow_up_cadence", phoneVar: "lead_phone" } as FlowStep,
      { vars: { lead_phone: 12 } }
    );
    expect(stored).toEqual({
      ok: true,
      action: {
        kind: "follow_up_cadence",
        stepId: "s_cadence",
        source: "stored",
        phone: "",
        email: "",
        name: ""
      }
    });

    const noVars = planStep(
      { id: "s_cadence", type: "follow_up_cadence", source: "stored", phoneVar: "lead_phone" } as FlowStep,
      {}
    );
    expect(noVars).toMatchObject({ ok: true, action: { phone: "", source: "stored" } });

    const schedule = { version: 1 };
    const inline = planStep(
      {
        id: "s_cadence",
        type: "follow_up_cadence",
        source: "inline",
        phoneVar: "lead_phone",
        emailVar: "lead_email",
        nameVar: "lead_name",
        cadence: schedule
      } as FlowStep,
      { vars: { lead_phone: " +16025550100 ", lead_email: "ada@example.com", lead_name: " Ada " } }
    );
    expect(inline).toEqual({
      ok: true,
      action: {
        kind: "follow_up_cadence",
        stepId: "s_cadence",
        source: "inline",
        phone: "+16025550100",
        email: "ada@example.com",
        name: "Ada",
        cadence: schedule
      }
    });
  });

  it("simulates the step without sending", () => {
    expect(
      simulateTestAction(
        {
          kind: "follow_up_cadence",
          stepId: "s_cadence",
          source: "stored",
          phone: "+16025550100",
          email: "",
          name: "Ada"
        },
        { vars: {} }
      )
    ).toEqual({
      simulated: "follow_up_cadence",
      phone: "+16025550100",
      email: "",
      name: "Ada"
    });
  });
});

describe("patchHqMetaLeadDefinition", () => {
  it("removes the wait and the booking text, keeps the questionnaire, and is idempotent", () => {
    const first = patchHqMetaLeadDefinition(hqShape());
    expect(first.changed).toBe(true);
    expect(JSON.stringify(first.definition)).not.toContain("s_wait_reply");
    expect(JSON.stringify(first.definition)).not.toContain("s_followup_book");
    expect(JSON.stringify(first.definition)).toContain(QUESTIONNAIRE);
    expect(first.definition.options?.stopOnResponse).toBe(true);
    expect(first.definition.options?.suppressDefaultReply).toBeUndefined();
    const ids = first.definition.steps.map((step) => step.id);
    expect(ids.indexOf("s_cadence")).toBeLessThan(ids.indexOf("s_goal_booked"));
    const goalStep = first.definition.steps.find((step) => step.id === "s_goal_booked");
    expect(goalStep && goalStep.type === "goal" && goalStep.events).toHaveLength(3);
    expect(() => parseAiFlowDefinition(first.definition)).not.toThrow();

    const second = patchHqMetaLeadDefinition(first.definition);
    expect(second.changed).toBe(false);
  });

  it("fills a short goal, drops a suppress flag, and replaces a wrong cadence step", () => {
    const def = leadFlow(
      [
        extract(),
        warm(),
        {
          id: "s_cadence",
          type: "follow_up_cadence",
          source: "stored",
          phoneVar: "lead_phone"
        },
        goal([{ kind: "tag_added", tag: "Other" }])
      ],
      { stopOnResponse: true, suppressDefaultReply: true }
    );
    const patched = patchHqMetaLeadDefinition(def);
    expect(patched.changed).toBe(true);
    expect(patched.definition.options?.suppressDefaultReply).toBeUndefined();
    expect(patched.definition.options?.stopOnResponse).toBe(true);
    const cadence = patched.definition.steps.find((step) => step.id === "s_cadence");
    expect(cadence).toMatchObject({ emailVar: "lead_email", nameVar: "lead_first_name" });
    const goalStep = patched.definition.steps.find((step) => step.id === "s_goal_booked");
    expect(goalStep && goalStep.type === "goal" && goalStep.events.map((event) => event.kind)).toEqual([
      "tag_added",
      "appointment_booked",
      "tag_added",
      "tag_added"
    ]);
    expect(() => parseAiFlowDefinition(patched.definition)).not.toThrow();
  });

  it("drops a booking text inside a branch arm and appends a goal when the trunk has none", () => {
    const arm = leadFlow([
      extract(),
      warm(),
      {
        id: "s_gate",
        type: "branch",
        question: "Which path?",
        branches: [
          {
            id: "b1",
            label: "Has phone",
            condition: { var: "lead_phone", notEquals: "none" },
            steps: [
              {
                id: "s_followup_book",
                type: "send_sms",
                to: "{{vars.lead_phone}}",
                body: "Book. Reply STOP to opt out."
              }
            ]
          }
        ],
        else: [{ id: "s_note", type: "notify_owner", message: "No phone on this lead." }]
      }
    ]);
    const patched = patchHqMetaLeadDefinition(arm);
    expect(patched.changed).toBe(true);
    expect(JSON.stringify(patched.definition)).not.toContain("s_followup_book");
    expect(patched.definition.steps.map((step) => step.id)).toEqual([
      "s_extract",
      "s_warm",
      "s_gate",
      "s_cadence",
      "s_goal_booked"
    ]);
    expect(() => parseAiFlowDefinition(patched.definition)).not.toThrow();
  });

  it("adds a first-name field when a lead extract is missing one", () => {
    const def = leadFlow(
      [
        {
          id: "s_notes",
          type: "extract_text",
          fields: [{ name: "lead_notes", description: "notes" }]
        },
        {
          id: "s_who",
          type: "extract_text",
          fields: [
            { name: "lead_name", description: "name" },
            { name: "lead_phone", description: "phone" },
            { name: "lead_email", description: "email" }
          ]
        },
        warm(),
        { id: "s_wait_reply", type: "wait_for_reply", phoneVar: "lead_phone" },
        {
          id: "s_followup_book",
          type: "send_sms",
          to: "{{vars.lead_phone}}",
          body: "Book a discovery call. Reply STOP to opt out."
        },
        {
          id: "s_gate",
          type: "branch",
          question: "Which path?",
          branches: [
            {
              id: "b1",
              label: "Phone",
              condition: { var: "lead_phone", notEquals: "none" },
              steps: [
                {
                  id: "s_phone",
                  type: "extract_text",
                  fields: [{ name: "lead_phone", description: "phone" }]
                }
              ]
            }
          ],
          else: [
            {
              id: "s_name",
              type: "extract_text",
              fields: [{ name: "lead_name", description: "name" }]
            }
          ]
        }
      ],
      { stopOnResponse: true }
    );
    const patched = patchHqMetaLeadDefinition(def);
    expect(patched.changed).toBe(true);
    expect(JSON.stringify(patched.definition)).not.toContain("s_wait_reply");
    expect(JSON.stringify(patched.definition)).not.toContain("s_followup_book");
    const notes = patched.definition.steps.find((step) => step.id === "s_notes");
    expect(notes && notes.type === "extract_text" && notes.fields.map((field) => field.name)).toEqual([
      "lead_notes"
    ]);
    const who = patched.definition.steps.find((step) => step.id === "s_who");
    expect(who && who.type === "extract_text" && who.fields.map((field) => field.name)).toEqual([
      "lead_name",
      "lead_phone",
      "lead_email",
      "lead_first_name"
    ]);
    const gate = patched.definition.steps.find((step) => step.id === "s_gate");
    if (!gate || gate.type !== "branch") throw new Error("missing gate");
    const phone = gate.branches[0]?.steps[0];
    const named = gate.else[0];
    expect(phone && phone.type === "extract_text" && phone.fields.map((field) => field.name)).toEqual([
      "lead_phone",
      "lead_first_name"
    ]);
    expect(named && named.type === "extract_text" && named.fields.map((field) => field.name)).toEqual([
      "lead_name",
      "lead_first_name"
    ]);
    expect(phone && phone.type === "extract_text" && phone.fields[1]?.description).toContain("first name");
    expect(() => parseAiFlowDefinition(patched.definition)).not.toThrow();
    expect(patchHqMetaLeadDefinition(patched.definition).changed).toBe(false);

    const onlyName = leadFlow(
      [
        {
          id: "s_who",
          type: "extract_text",
          fields: [
            { name: "lead_name", description: "name" },
            { name: "lead_phone", description: "phone" },
            { name: "lead_email", description: "email" }
          ]
        },
        warm()
      ],
      { stopOnResponse: true }
    );
    const added = patchHqMetaLeadDefinition(onlyName);
    const whoOnly = added.definition.steps.find((step) => step.id === "s_who");
    expect(whoOnly && whoOnly.type === "extract_text" && whoOnly.fields.at(-1)?.name).toBe(
      "lead_first_name"
    );
  });

  it("replaces a step that reused the cadence id", () => {
    const def = leadFlow([
      extract(),
      warm(),
      { id: "s_cadence", type: "notify_owner", message: "Old note." },
      goal(FULL_EVENTS)
    ]);
    const patched = patchHqMetaLeadDefinition(def);
    expect(patched.changed).toBe(true);
    expect(patched.definition.steps.find((step) => step.id === "s_cadence")).toMatchObject({
      type: "follow_up_cadence"
    });
    expect(() => parseAiFlowDefinition(patched.definition)).not.toThrow();
  });
});
