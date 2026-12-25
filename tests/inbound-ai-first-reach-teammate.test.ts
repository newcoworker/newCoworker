import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { compileVoiceFlow } from "../supabase/functions/_shared/ai_flows/voice";
import {
  resolveVoiceContactRefs,
  type ContactRefSupabase
} from "../supabase/functions/_shared/ai_flows/contact_ref";
import {
  filterHandoffContext,
  type RosterPhoneRow
} from "../supabase/functions/_shared/ai_flows/roster_availability";
import { stampReachDialer, type HandoffContext } from "../supabase/functions/_shared/voice_handoff";
import type { AiFlowDefinition, ContactRef } from "../supabase/functions/_shared/ai_flows/types";
import { validateVoiceFlow } from "@/lib/ai-flows/schema";

/**
 * voice_ai_intake.reachTeammate: an AI-first inbound call (a partner's live
 * transfer) is answered by the AI, which warm-forwards the caller to a
 * teammate over the same B-leg reach ladder place_ai_call uses, and screens
 * the caller itself when nobody answers.
 */

const TO = "+16025550100";
const TEAM_A = "+16025550121";
const TEAM_B = "+16025550122";
const OWNER = "+16025550123";
const EMP_A = "11111111-1111-4111-8111-111111111111";
const EMP_B = "33333333-3333-4333-8333-333333333333";
const refA: ContactRef = { source: "employee", id: EMP_A, label: "Gabrielle" };
const refB: ContactRef = { source: "employee", id: EMP_B, label: "Sam" };

function def(steps: unknown[]): AiFlowDefinition {
  return {
    version: 1,
    trigger: { channel: "voice", fromE164: "+18335550100" },
    steps
  } as AiFlowDefinition;
}

function stubDb(byId: Record<string, { name: string; phone_e164: string } | null>): ContactRefSupabase {
  return {
    from() {
      const filters: Record<string, unknown> = {};
      const chain = {
        eq(column: string, value: unknown) {
          filters[column] = value;
          return chain;
        },
        maybeSingle() {
          const row = byId[String(filters.id)] ?? null;
          return Promise.resolve({ data: row, error: null });
        }
      };
      return { select: () => chain };
    }
  } as unknown as ContactRefSupabase;
}

const intakeStep = {
  id: "ai",
  type: "voice_ai_intake",
  notifyE164: OWNER,
  answerFirst: true,
  reachTeammate: { refs: [refA, refB], ringSeconds: 25 }
};

describe("resolveVoiceContactRefs: reachTeammate", () => {
  it("resolves the ladder refs to roster names + numbers, in order", async () => {
    const db = stubDb({
      [EMP_A]: { name: "Gabrielle Mota", phone_e164: TEAM_A },
      [EMP_B]: { name: "Sam Lee", phone_e164: TEAM_B }
    });
    const out = await resolveVoiceContactRefs(
      db,
      "biz",
      def([{ id: "r", type: "ring_handoff", toE164: TEAM_A }, intakeStep])
    );
    expect((out.steps[1] as { reachResolved?: unknown }).reachResolved).toEqual([
      { name: "Gabrielle Mota", e164: TEAM_A },
      { name: "Sam Lee", e164: TEAM_B }
    ]);
  });

  it("drops an unresolvable ref and de-duplicates a repeated number", async () => {
    const db = stubDb({ [EMP_A]: { name: "Gabrielle Mota", phone_e164: TEAM_A }, [EMP_B]: null });
    const out = await resolveVoiceContactRefs(
      db,
      "biz",
      def([
        { id: "r", type: "ring_handoff", toE164: TEAM_A },
        { ...intakeStep, reachTeammate: { refs: [refA, refB, refA] } }
      ])
    );
    expect((out.steps[1] as { reachResolved?: unknown }).reachResolved).toEqual([
      { name: "Gabrielle Mota", e164: TEAM_A }
    ]);
  });
});

describe("compileVoiceFlow: reach_targets", () => {
  it("puts the resolved ladder on an AI-first handoff context", () => {
    const plan = compileVoiceFlow(
      def([
        { id: "r", type: "ring_handoff", toE164: TEAM_A },
        { ...intakeStep, reachResolved: [{ name: "Gabrielle Mota", e164: TEAM_A }] }
      ]),
      TO
    );
    if (plan?.kind !== "handoff") throw new Error("expected handoff");
    expect(plan.context.ai_takeover?.answer_first).toBe(true);
    expect(plan.context.reach_targets).toEqual({
      targets: [{ name: "Gabrielle Mota", e164: TEAM_A }],
      ring_seconds: 25
    });
  });

  it("stamps partner_live_transfer from reachTeammate even with no resolved targets", () => {
    // The stamp is what lets planAiFirstAccept skip the default press-1
    // wait; it must survive the ladder resolving/filtering to nothing.
    const empty = compileVoiceFlow(
      def([
        { id: "r", type: "ring_handoff", toE164: TEAM_A },
        { ...intakeStep, reachResolved: [] }
      ]),
      TO
    );
    if (empty?.kind !== "handoff") throw new Error("expected handoff");
    expect(empty.context.ai_takeover?.partner_live_transfer).toBe(true);

    const briefed = compileVoiceFlow(
      def([
        { id: "r", type: "ring_handoff", toE164: TEAM_A },
        {
          id: "ai",
          type: "voice_ai_intake",
          notifyE164: OWNER,
          answerFirst: true,
          briefFromSmsContaining: "Partner Referral"
        }
      ]),
      TO
    );
    if (briefed?.kind !== "handoff") throw new Error("expected handoff");
    expect(briefed.context.ai_takeover?.partner_live_transfer).toBe(true);

    // Ordinary AI-first inbound carries no partner stamp.
    const ordinary = compileVoiceFlow(
      def([
        { id: "r", type: "ring_handoff", toE164: TEAM_A },
        { id: "ai", type: "voice_ai_intake", notifyE164: OWNER, answerFirst: true }
      ]),
      TO
    );
    if (ordinary?.kind !== "handoff") throw new Error("expected handoff");
    expect(ordinary.context.ai_takeover).not.toHaveProperty("partner_live_transfer");
  });

  it("leaves reach_targets off without answerFirst or without resolved targets", () => {
    const noFirst = compileVoiceFlow(
      def([
        { id: "r", type: "ring_handoff", toE164: TEAM_A },
        {
          ...intakeStep,
          answerFirst: undefined,
          reachResolved: [{ name: "Gabrielle Mota", e164: TEAM_A }]
        }
      ]),
      TO
    );
    if (noFirst?.kind !== "handoff") throw new Error("expected handoff");
    expect(noFirst.context).not.toHaveProperty("reach_targets");

    const empty = compileVoiceFlow(
      def([
        { id: "r", type: "ring_handoff", toE164: TEAM_A },
        { ...intakeStep, reachResolved: [] }
      ]),
      TO
    );
    if (empty?.kind !== "handoff") throw new Error("expected handoff");
    expect(empty.context).not.toHaveProperty("reach_targets");
  });
});

describe("filterHandoffContext: reach_targets", () => {
  const CLOCK = { isoDate: "2026-12-08", weekday: "tue" as const, minutes: 10 * 60 };
  const ROSTER: RosterPhoneRow[] = [
    { id: "a", name: "a", phone_e164: TEAM_A },
    { id: "b", name: "b", phone_e164: TEAM_B }
  ];
  const ctx: HandoffContext = {
    to_e164: TO,
    steps: [{ to_e164: TEAM_A, ring_secs: 20 }],
    ai_takeover: { notify_e164: OWNER, answer_first: true },
    reach_targets: {
      targets: [
        { name: "A", e164: TEAM_A },
        { name: "B", e164: TEAM_B }
      ]
    }
  };

  it("drops a teammate on time off from the warm-forward ladder", () => {
    const out = filterHandoffContext(ctx, {
      roster: ROSTER,
      offIds: new Set(["a"]),
      clock: CLOCK,
      ownerE164: OWNER
    });
    expect(out.reach_targets?.targets).toEqual([{ name: "B", e164: TEAM_B }]);
  });

  it("removes the ladder when every teammate is out", () => {
    const out = filterHandoffContext(ctx, {
      roster: ROSTER,
      offIds: new Set(["a", "b"]),
      clock: CLOCK,
      ownerE164: OWNER
    });
    expect(out).not.toHaveProperty("reach_targets");
  });
});

describe("stampReachDialer", () => {
  const ctx: HandoffContext = {
    to_e164: TO,
    steps: [],
    ai_takeover: { notify_e164: OWNER, answer_first: true },
    reach_targets: { targets: [{ name: "A", e164: TEAM_A }] }
  };

  it("stamps the inbound leg's connection and the dialed DID", () => {
    expect(stampReachDialer(ctx, " conn-1 ", TO).reach_targets).toEqual({
      targets: [{ name: "A", e164: TEAM_A }],
      connection_id: "conn-1",
      from_e164: TO
    });
  });

  it("drops a ladder it cannot dial and leaves a ladder-less context alone", () => {
    expect(stampReachDialer(ctx, "", TO)).not.toHaveProperty("reach_targets");
    const plain: HandoffContext = { to_e164: TO, steps: [], ai_takeover: null };
    expect(stampReachDialer(plain, "conn-1", TO)).toBe(plain);
  });
});

describe("telnyx-voice-inbound wiring", () => {
  it("stamps the dialer after the roster filter, before the chain starts", () => {
    const src = readFileSync("supabase/functions/telnyx-voice-inbound/index.ts", "utf8");
    const at = src.indexOf("filterHandoffContext(plan.context, availability)");
    const stamp = src.indexOf('stampReachDialer(filtered, String(payload["connection_id"] ?? ""), toE164)');
    const run = src.indexOf("const handled = await runHandoffChain(ctx, plan.context);");
    expect(at).toBeGreaterThan(-1);
    expect(stamp).toBeGreaterThan(at);
    expect(run).toBeGreaterThan(stamp);
  });
});

describe("schema: reachTeammate on voice_ai_intake", () => {
  it("requires answerFirst", () => {
    const issues = validateVoiceFlow(
      def([
        { id: "r", type: "ring_handoff", toE164: TEAM_A },
        { ...intakeStep, answerFirst: undefined, acceptOnPrompt: undefined }
      ]) as never
    );
    expect(issues.some((i: string) => i.includes("reachTeammate without answerFirst"))).toBe(true);
  });

  it("accepts it with answerFirst", () => {
    const issues = validateVoiceFlow(
      def([
        { id: "r", type: "ring_handoff", toE164: TEAM_A },
        { ...intakeStep, acceptOnPrompt: { digit: "1", fallbackSeconds: 20 } }
      ]) as never
    );
    expect(issues.filter((i: string) => i.includes("reachTeammate"))).toEqual([]);
  });
});

describe("parseAiFlowDefinition round trip", () => {
  it("keeps an authored reachTeammate and strips any authored reachResolved", async () => {
    const { parseAiFlowDefinition } = await import("@/lib/ai-flows/schema");
    const parsed = parseAiFlowDefinition({
      version: 1,
      trigger: { channel: "voice", fromE164: "+18335550100" },
      steps: [
        { id: "r", type: "ring_handoff", toRef: refA, ringSeconds: 20 },
        {
          id: "ai",
          type: "voice_ai_intake",
          notifyRef: refB,
          alsoNotifyRef: refA,
          answerFirst: true,
          acceptOnPrompt: { digit: "1", fallbackSeconds: 20 },
          reachTeammate: { refs: [refA], ringSeconds: 20 },
          reachResolved: [{ name: "x", e164: TEAM_B }]
        }
      ]
    });
    const step = parsed.steps[1] as unknown as Record<string, unknown>;
    expect(step.reachTeammate).toEqual({ refs: [refA], ringSeconds: 20 });
    expect(step).not.toHaveProperty("reachResolved");
  });
});

describe("reachTeammate edge cases (coverage)", () => {
  it("skips a malformed ref in the ladder", async () => {
    const db = stubDb({ [EMP_A]: { name: "Gabrielle Mota", phone_e164: TEAM_A } });
    const out = await resolveVoiceContactRefs(
      db,
      "biz",
      def([
        { id: "r", type: "ring_handoff", toE164: TEAM_A },
        { ...intakeStep, reachTeammate: { refs: [{ nope: true }, refA] } }
      ])
    );
    expect((out.steps[1] as { reachResolved?: unknown }).reachResolved).toEqual([
      { name: "Gabrielle Mota", e164: TEAM_A }
    ]);
  });

  it("drops blank or non-string numbers, blanks a non-string name, and omits ring_seconds when unset", () => {
    const plan = compileVoiceFlow(
      def([
        { id: "r", type: "ring_handoff", toE164: TEAM_A },
        {
          ...intakeStep,
          reachTeammate: { refs: [refA] },
          reachResolved: [
            { name: 5, e164: ` ${TEAM_A} ` },
            { name: "Blank", e164: "  " },
            { name: "NoNumber", e164: 7 },
            null
          ]
        }
      ]),
      TO
    );
    if (plan?.kind !== "handoff") throw new Error("expected handoff");
    expect(plan.context.reach_targets).toEqual({ targets: [{ name: "", e164: TEAM_A }] });
  });

  it("leaves reach_targets off when nothing was resolved at all", () => {
    const plan = compileVoiceFlow(
      def([{ id: "r", type: "ring_handoff", toE164: TEAM_A }, intakeStep]),
      TO
    );
    if (plan?.kind !== "handoff") throw new Error("expected handoff");
    expect(plan.context).not.toHaveProperty("reach_targets");
  });

  it("describes the warm forward in the draft summary", async () => {
    const { describeAiFlowDraft } = await import("@/lib/dashboard-chat/draft-summary");
    const text = describeAiFlowDraft(
      def([
        { id: "r", type: "ring_handoff", toE164: TEAM_A },
        intakeStep
      ]) as unknown as Parameters<typeof describeAiFlowDraft>[0]
    );
    expect(text).toContain("warm-forwards the caller to");
    expect(text).toContain("Gabrielle");
    expect(text).toContain("then");
  });
});
