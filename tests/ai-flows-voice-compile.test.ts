import { describe, expect, it } from "vitest";
import { compileVoiceFlow } from "../supabase/functions/_shared/ai_flows/voice";
import type { AiFlowDefinition } from "../supabase/functions/_shared/ai_flows/types";

const TO = "+16025550100"; // the business number that was dialed

function def(steps: AiFlowDefinition["steps"], fromE164 = "+14155550107"): AiFlowDefinition {
  return { version: 1, trigger: { channel: "voice", fromE164 }, steps };
}

describe("compileVoiceFlow", () => {
  it("compiles a single voice_transfer into a one-step ring-ladder handoff plan", () => {
    // A blind transfer rings forever with no AMD and no second target, so a
    // carrier voicemail pickup reads as a human answer. The ladder gives it a
    // ring timeout, premium AMD, and a next-target path instead.
    const plan = compileVoiceFlow(
      def([{ id: "t", type: "voice_transfer", toE164: "+16025550122", whisper: "Connecting you now." }]),
      TO
    );
    expect(plan?.kind).toBe("handoff");
    if (plan?.kind !== "handoff") throw new Error("expected handoff");
    expect(plan.context.to_e164).toBe(TO);
    expect(plan.context.steps).toEqual([{ to_e164: "+16025550122", ring_secs: 20 }]);
    expect(plan.context.ai_takeover).toBeNull();
    expect(plan.context.transfer_whisper).toBe("Connecting you now.");
    // Missed-callback is default-on for a transfer ladder.
    expect(plan.context.missed_callback).toBe(true);
  });

  it("defaults whisper to absent and the ring window to 20s", () => {
    const plan = compileVoiceFlow(
      def([{ id: "t", type: "voice_transfer", toE164: "+16025550122" }]),
      TO
    );
    expect(plan?.kind).toBe("handoff");
    if (plan?.kind !== "handoff") throw new Error("expected handoff");
    expect(plan.context.steps).toEqual([{ to_e164: "+16025550122", ring_secs: 20 }]);
    expect(Object.keys(plan.context)).not.toContain("transfer_whisper");
    expect(plan.context.missed_callback).toBe(true);
  });

  it("honors an authored ringSeconds on the single target", () => {
    const plan = compileVoiceFlow(
      def([{ id: "t", type: "voice_transfer", toE164: "+16025550122", ringSeconds: 45 }]),
      TO
    );
    if (plan?.kind !== "handoff") throw new Error("expected handoff");
    expect(plan.context.steps).toEqual([{ to_e164: "+16025550122", ring_secs: 45 }]);
  });

  it("compiles an ordered targets list into ladder steps, in order", () => {
    const plan = compileVoiceFlow(
      def([
        {
          id: "t",
          type: "voice_transfer",
          targets: [
            { toE164: "+16025245719", ringSeconds: 25 },
            { toE164: "+16025550122" },
            { toE164: "+14805550199", ringSeconds: 10 }
          ],
          whisper: "Connecting you now."
        }
      ]),
      TO
    );
    if (plan?.kind !== "handoff") throw new Error("expected handoff");
    expect(plan.context.steps).toEqual([
      { to_e164: "+16025245719", ring_secs: 25 },
      { to_e164: "+16025550122", ring_secs: 20 },
      { to_e164: "+14805550199", ring_secs: 10 }
    ]);
    expect(plan.context.transfer_whisper).toBe("Connecting you now.");
    expect(plan.context.missed_callback).toBe(true);
  });

  it("opts out of the missed callback per step when missedCallback is false", () => {
    const plan = compileVoiceFlow(
      def([{ id: "t", type: "voice_transfer", toE164: "+16025550122", missedCallback: false }]),
      TO
    );
    if (plan?.kind !== "handoff") throw new Error("expected handoff");
    expect(Object.keys(plan.context)).not.toContain("missed_callback");
  });

  it("drops blank targets and returns null when none survive", () => {
    const plan = compileVoiceFlow(
      def([
        {
          id: "t",
          type: "voice_transfer",
          targets: [{ toE164: "" } as never, { toE164: "+16025550122", ringSeconds: 30 }]
        }
      ]),
      TO
    );
    if (plan?.kind !== "handoff") throw new Error("expected handoff");
    expect(plan.context.steps).toEqual([{ to_e164: "+16025550122", ring_secs: 30 }]);

    const empty = compileVoiceFlow(
      def([{ id: "t", type: "voice_transfer", targets: [] }]),
      TO
    );
    expect(empty).toBeNull();
  });

  it("drops a target with no number at all (a ref that never resolved)", () => {
    // A target whose toE164 is not a string (a stale toRef the resolver left
    // in place) maps to an undefined number and is dropped like a blank one.
    const plan = compileVoiceFlow(
      def([
        {
          id: "t",
          type: "voice_transfer",
          targets: [
            { ringSeconds: 30 } as never,
            { toE164: "+16025550122", ringSeconds: 30 }
          ]
        }
      ]),
      TO
    );
    if (plan?.kind !== "handoff") throw new Error("expected handoff");
    expect(plan.context.steps).toEqual([{ to_e164: "+16025550122", ring_secs: 30 }]);

    const allNumberless = compileVoiceFlow(
      def([{ id: "t", type: "voice_transfer", targets: [{ ringSeconds: 30 } as never] }]),
      TO
    );
    expect(allNumberless).toBeNull();
  });

  it("compiles ring_handoff steps + voice_ai_intake into a handoff context", () => {
    const plan = compileVoiceFlow(
      def([
        { id: "r1", type: "ring_handoff", toE164: "+16025245719", ringSeconds: 25 },
        { id: "r2", type: "ring_handoff", toE164: "+16025550122" },
        {
          id: "ai",
          type: "voice_ai_intake",
          notifyE164: "+16025550122",
          persona: "Amy's assistant",
          captureFields: ["name", "phone"]
        }
      ]),
      TO
    );
    expect(plan?.kind).toBe("handoff");
    if (plan?.kind !== "handoff") throw new Error("expected handoff");
    expect(plan.context.to_e164).toBe(TO);
    expect(plan.context.steps).toEqual([
      { to_e164: "+16025245719", ring_secs: 25 },
      // missing ringSeconds defaults to 20 (coerceRingSecs)
      { to_e164: "+16025550122", ring_secs: 20 }
    ]);
    expect(plan.context.ai_takeover).toEqual({
      notify_e164: "+16025550122",
      persona: "Amy's assistant",
      capture_fields: ["name", "phone"]
    });
  });

  it("compiles a ring-only chain with no AI takeover", () => {
    const plan = compileVoiceFlow(
      def([{ id: "r1", type: "ring_handoff", toE164: "+16025245719", ringSeconds: 20 }]),
      TO
    );
    expect(plan?.kind).toBe("handoff");
    if (plan?.kind !== "handoff") throw new Error("expected handoff");
    expect(plan.context.ai_takeover).toBeNull();
    expect(plan.context.steps).toHaveLength(1);
  });

  it("returns null for a non-voice channel", () => {
    const notVoice = {
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      steps: []
    } as unknown as AiFlowDefinition;
    expect(compileVoiceFlow(notVoice, TO)).toBeNull();
  });

  it("returns null when a handoff chain has no ringable human", () => {
    // An intake-only flow can't start (no human to ring), falls through.
    const plan = compileVoiceFlow(
      def([{ id: "ai", type: "voice_ai_intake", notifyE164: "+16025550122" }]),
      TO
    );
    expect(plan).toBeNull();
  });

  it("returns null when voice_transfer has no destination", () => {
    const plan = compileVoiceFlow(
      def([{ id: "t", type: "voice_transfer", toE164: "" } as never]),
      TO
    );
    expect(plan).toBeNull();
  });

  it("returns null when voice_transfer destination is not a string", () => {
    const plan = compileVoiceFlow(
      def([{ id: "t", type: "voice_transfer", toE164: 16025550122 } as never]),
      TO
    );
    expect(plan).toBeNull();
  });

  it("treats a non-array steps payload as empty (returns null)", () => {
    const malformed = {
      version: 1,
      trigger: { channel: "voice", fromE164: "+14155550107" },
      steps: undefined
    } as unknown as AiFlowDefinition;
    expect(compileVoiceFlow(malformed, TO)).toBeNull();
  });

  it("returns null for an outbound voice flow (placed, not matched on inbound)", () => {
    const outbound = {
      version: 1,
      trigger: { channel: "voice", direction: "outbound" },
      steps: [{ id: "c", type: "outbound_call", notifyE164: "+16025550122" }]
    } as unknown as AiFlowDefinition;
    expect(compileVoiceFlow(outbound, TO)).toBeNull();
  });

  it("compiles an AI-first intake onto the takeover context", () => {
    const plan = compileVoiceFlow(
      def([
        { id: "r1", type: "ring_handoff", toE164: "+16025245719", ringSeconds: 20 },
        {
          id: "ai",
          type: "voice_ai_intake",
          notifyE164: "+16025245719",
          alsoNotifyE164: "+16025550122",
          answerFirst: true,
          acceptDigits: [{ digit: "1", afterSeconds: 3 }],
          mediaStartSeconds: 2,
          briefFromSmsContaining: "HomeLight Referral"
        }
      ]),
      TO
    );
    if (plan?.kind !== "handoff") throw new Error("expected handoff");
    expect(plan.context.ai_takeover).toEqual({
      notify_e164: "+16025245719",
      persona: undefined,
      capture_fields: undefined,
      also_notify_e164: "+16025550122",
      answer_first: true,
      accept_digits: [{ digit: "1", after_seconds: 3 }],
      media_start_seconds: 2,
      brief_sms_contains: "HomeLight Referral",
      partner_live_transfer: true
    });
    // The ring steps survive as the fallback the AI-first path needs.
    expect(plan.context.steps).toEqual([{ to_e164: "+16025245719", ring_secs: 20 }]);
  });

  it("leaves an ordinary intake's takeover context unchanged", () => {
    const plan = compileVoiceFlow(
      def([
        { id: "r1", type: "ring_handoff", toE164: "+16025245719" },
        { id: "ai", type: "voice_ai_intake", notifyE164: "+16025550122", persona: "Hi" }
      ]),
      TO
    );
    if (plan?.kind !== "handoff") throw new Error("expected handoff");
    expect(plan.context.ai_takeover).toEqual({
      notify_e164: "+16025550122",
      persona: "Hi",
      capture_fields: undefined
    });
  });

  it("leaves an unauthored digit wait absent instead of collapsing it to zero", () => {
    // 0 would press into an announcement that is still playing, which the
    // partner's IVR does not accept at all; absent means "use the default".
    const plan = compileVoiceFlow(
      def([
        { id: "r1", type: "ring_handoff", toE164: "+16025245719" },
        {
          id: "ai",
          type: "voice_ai_intake",
          notifyE164: "+16025550122",
          answerFirst: true,
          acceptDigits: [{ digit: "1" }, { digit: "2", afterSeconds: 0 }]
        }
      ]),
      TO
    );
    if (plan?.kind !== "handoff") throw new Error("expected handoff");
    expect(plan.context.ai_takeover?.accept_digits).toEqual([
      { digit: "1" },
      { digit: "2", after_seconds: 0 }
    ]);
  });

  it("carries options.starAlerts onto the handoff context", () => {
    // The flag rides the session row so telnyx-voice-call-end and the voice
    // bridge can frame their texts without re-reading the flow mid-call.
    const withStars: AiFlowDefinition = {
      ...def([{ id: "r1", type: "ring_handoff", toE164: "+16025245719", ringSeconds: 20 }]),
      options: { starAlerts: true }
    };
    const plan = compileVoiceFlow(withStars, TO);
    if (plan?.kind !== "handoff") throw new Error("expected handoff");
    expect(plan.context.star_alerts).toBe(true);
  });

  it("omits star_alerts entirely when the flow did not opt in", () => {
    // Absent (not false) keeps an opted-out chain's persisted context
    // byte-identical to what it was before star alerts existed.
    for (const options of [undefined, { starAlerts: false }, { suppressDefaultReply: true }]) {
      const plan = compileVoiceFlow(
        {
          ...def([{ id: "r1", type: "ring_handoff", toE164: "+16025245719" }]),
          ...(options ? { options } : {})
        },
        TO
      );
      if (plan?.kind !== "handoff") throw new Error("expected handoff");
      expect(Object.keys(plan.context)).not.toContain("star_alerts");
    }
  });

  it("drops ring steps with a blank destination", () => {
    const plan = compileVoiceFlow(
      def([
        { id: "r0", type: "ring_handoff", toE164: "" } as never,
        { id: "r1", type: "ring_handoff", toE164: "+16025245719", ringSeconds: 20 }
      ]),
      TO
    );
    expect(plan?.kind).toBe("handoff");
    if (plan?.kind !== "handoff") throw new Error("expected handoff");
    expect(plan.context.steps).toEqual([{ to_e164: "+16025245719", ring_secs: 20 }]);
  });
});
