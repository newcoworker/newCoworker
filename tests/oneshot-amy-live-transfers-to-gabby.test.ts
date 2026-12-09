import { describe, expect, it } from "vitest";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import {
  FORWARD_CAPTURE_FIELDS,
  forwardPersona,
  keysDroppedByValidation,
  patchDefinition,
  type People
} from "../scripts/oneshot/amy-live-transfers-to-gabby";

const people: People = {
  from: { source: "employee", id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", label: "Dave Example", e164: "+16025550101" },
  to: { source: "employee", id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", label: "Gabby Example", e164: "+16025550102" },
  owner: { source: "employee", id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", label: "Owner Example", e164: "+16025550103" }
};
const JASON = { source: "employee", id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", label: "Jason Example" };
const ref = (p: { id: string; label: string }) => ({ source: "employee", id: p.id, label: p.label });
const persona = forwardPersona("Acme Realty", "Gabby");
const voiceTrigger = { channel: "voice", fromE164: "+18335550100" };

describe("patchDefinition", () => {
  it("A: turns a lone voice_transfer into an AI-first warm forward", () => {
    const def: Record<string, unknown> = {
      version: 1,
      trigger: voiceTrigger,
      options: { suppressDefaultReply: false },
      steps: [
        {
          id: "transfer1",
          type: "voice_transfer",
          targets: [
            { toE164: people.from.e164, ringSeconds: 20 },
            { toE164: people.owner.e164, ringSeconds: 20 }
          ]
        }
      ]
    };
    const { changed, problems } = patchDefinition(def, people, { persona });
    expect(problems).toEqual([]);
    expect(changed).toHaveLength(1);
    const steps = def.steps as Array<Record<string, unknown>>;
    expect(steps.map((s) => s.type)).toEqual(["ring_handoff", "voice_ai_intake"]);
    expect(steps[1]).toMatchObject({
      answerFirst: true,
      persona,
      notifyRef: ref(people.owner),
      alsoNotifyRef: ref(people.to),
      captureFields: FORWARD_CAPTURE_FIELDS,
      reachTeammate: { refs: [ref(people.to)], ringSeconds: 20 }
    });
    expect(def.options).toEqual({ suppressDefaultReply: false });
    expect(() => parseAiFlowDefinition(def)).not.toThrow();
    expect(JSON.stringify(def)).not.toContain(people.from.e164);
    // Idempotent.
    expect(patchDefinition(def, people, { persona }).changed).toEqual([]);
  });

  it("B: collapses the rings of an AI-first flow and adds the forward, keeping the persona", () => {
    const def: Record<string, unknown> = {
      version: 1,
      trigger: voiceTrigger,
      options: { starAlerts: true },
      steps: [
        { id: "ring1", type: "ring_handoff", toE164: people.from.e164, ringSeconds: 20 },
        { id: "ring2", type: "ring_handoff", toE164: people.owner.e164, ringSeconds: 20 },
        {
          id: "ai",
          type: "voice_ai_intake",
          persona: "Keep me",
          notifyE164: people.from.e164,
          alsoNotifyE164: people.owner.e164,
          answerFirst: true,
          acceptOnPrompt: { digit: "1", fallbackSeconds: 20 },
          captureFields: ["name", "phone"],
          briefFromSmsContaining: "New HomeLight"
        }
      ]
    };
    const { problems } = patchDefinition(def, people, { persona });
    expect(problems).toEqual([]);
    const steps = def.steps as Array<Record<string, unknown>>;
    expect(steps).toHaveLength(2);
    expect(steps[0]).toEqual({ id: "ring1", type: "ring_handoff", toRef: ref(people.to), ringSeconds: 20 });
    expect(steps[1]).toMatchObject({
      persona: "Keep me",
      notifyRef: ref(people.owner),
      alsoNotifyRef: ref(people.to),
      acceptOnPrompt: { digit: "1", fallbackSeconds: 20 },
      reachTeammate: { refs: [ref(people.to)], ringSeconds: 20 }
    });
    expect(steps[1]).not.toHaveProperty("notifyE164");
    expect(() => parseAiFlowDefinition(def)).not.toThrow();
    expect(patchDefinition(def, people, { persona }).changed).toEqual([]);
  });

  it("C + D: re-points armed transfers, ladders, transfers, and adds the summary copy", () => {
    const def: Record<string, unknown> = {
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      steps: [
        { id: "arm", type: "arm_voice_transfer", toE164: people.from.e164, windowMinutes: 20 },
        {
          id: "gate",
          type: "branch",
          branches: [
            {
              id: "b1",
              when: { var: "x", equals: "buyer" },
              steps: [
                {
                  id: "buyer_call",
                  type: "place_ai_call",
                  reachTeammate: {
                    refs: [ref(people.from), ref(people.to), JASON],
                    rotateFirst: 2
                  },
                  notifyFirstReachTarget: true
                }
              ]
            }
          ],
          else: [
            {
              id: "seller_call",
              type: "place_ai_call",
              reachTeammate: {
                refs: [ref(people.from), ref(people.to), ref(people.owner)],
                reachAssignedAgentFirst: true
              },
              notifyOwner: true
            },
            {
              id: "weekly",
              type: "place_ai_call",
              transfer: { toRef: ref(people.from) },
              notifyRef: ref(people.from)
            }
          ]
        }
      ]
    };
    const { problems, changed } = patchDefinition(def, people, { persona });
    expect(problems).toEqual([]);
    expect(changed.length).toBe(5);
    const s = def.steps as Array<Record<string, unknown>>;
    expect(s[0]).toEqual({ id: "arm", type: "arm_voice_transfer", windowMinutes: 20, toRef: ref(people.to) });
    const gate = s[1] as { branches: Array<{ steps: Array<Record<string, unknown>> }>; else: Array<Record<string, unknown>> };
    expect(gate.branches[0].steps[0].reachTeammate).toEqual({ refs: [ref(people.to), JASON] });
    expect(gate.else[0].reachTeammate).toEqual({ refs: [ref(people.to)] });
    expect(gate.else[1]).toMatchObject({
      transfer: { toRef: ref(people.to) },
      notifyRef: ref(people.from),
      alsoNotifyRef: ref(people.to)
    });
    expect(patchDefinition(def, people, { persona }).changed).toEqual([]);
  });

  it("refuses a shape it cannot convert", () => {
    const def: Record<string, unknown> = {
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      steps: [{ id: "odd", type: "send_sms", to: people.from.e164, body: "x" }]
    };
    expect(patchDefinition(def, people, { persona }).problems.join("\n")).toContain(
      "still dials Dave Example"
    );
  });

  it("refuses a leftover ring or target that points at the removed teammate by ref", () => {
    const def: Record<string, unknown> = {
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      steps: [
        { id: "ring", type: "ring_handoff", toRef: ref(people.from), ringSeconds: 20 },
        { id: "multi", type: "ring_handoff", targets: [{ toRef: ref(people.from) }] }
      ]
    };
    const problems = patchDefinition(def, people, { persona }).problems.join("\n");
    expect(problems).toContain("ring still rings or transfers to Dave Example");
    expect(problems).toContain("multi still has Dave Example as a target");
  });
});

describe("keysDroppedByValidation", () => {
  it("flags a patched key the schema stripped", () => {
    expect(
      keysDroppedByValidation({ steps: [{ reachTeammate: {}, notifyRef: {} }] }, { steps: [{ notifyRef: {} }] })
    ).toEqual(["reachTeammate"]);
    expect(keysDroppedByValidation({ a: 1 }, { a: 1 })).toEqual([]);
  });
});
