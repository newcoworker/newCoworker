/**
 * Pure half of scripts/oneshot/enroll-hq-leads-cadence.ts.
 *
 * The IO shell is untested here. What matters is that a run parked on
 * s_cadence starts at flattened index 14, the unset warm-call gate still
 * runs the step, the greeting renders, a phone-only lead gets a text
 * instead of a missing email, and the skip reasons fire in order.
 */
import { describe, expect, it } from "vitest";
import { hqDecayCadence } from "../src/lib/follow-up/cadence";
import { evaluateStepCondition } from "../supabase/functions/_shared/ai_flows/engine";
import {
  CADENCE_STEP_ID,
  DEDUPE_PREFIX,
  EXPECTED_CADENCE_INDEX,
  HQ_BUSINESS_ID,
  META_LEAD_FLOW_ID,
  ROSTER,
  TOUCH_ZERO_DELAY_MINUTES,
  blockingTag,
  cadenceGatePassesWhenUnset,
  claimInstantMs,
  dedupeKey,
  enrollmentEmail,
  enrollmentVars,
  formatPhoenix,
  greetingProblems,
  guardReason,
  headerHasEmail,
  latestMs,
  leadFirstName,
  locateCadenceStep,
  phoneOnlyEmailTouchSubstitutes,
  proveBackfillCadence,
  repliedSinceLastOutbound,
  scheduleReadyForBackfill,
  usableLeadName,
  type LiveRunHit
} from "../scripts/oneshot/enroll-hq-leads-cadence";

const PHONES = [
  "+19125609269",
  "+19546924478",
  "+16179536184",
  "+19187585902",
  "+18052082488",
  "+19282438044",
  "+13203097096"
] as const;

function step(id: string, type = "send_sms"): { id: string; type: string } {
  return { id, type };
}

/** The live Meta lead tree: one trunk extract, one phone gate, then cadence, then the goal. */
function liveTree(): unknown[] {
  return [
    step("s_extract", "extract_text"),
    {
      id: "s_phone_gate",
      type: "branch",
      branches: [
        {
          id: "no_phone",
          steps: [
            step("s_file_no_phone"),
            step("s_email_gate_no_phone"),
            step("s_notify_owner_no_phone_saved"),
            step("s_notify_owner_no_phone_unsaved")
          ]
        },
        {
          id: "phone_none",
          steps: [
            step("s_file_phone_none"),
            step("s_email_gate_phone_none"),
            step("s_notify_owner_phone_none_saved"),
            step("s_notify_owner_phone_none_unsaved")
          ]
        }
      ],
      else: [step("s_notify_owner"), step("s_file"), step("s_warm_call"), step("s_text_lead")]
    },
    {
      id: CADENCE_STEP_ID,
      type: "follow_up_cadence",
      when: { var: "warm_call_outcome_continue", notEquals: "no" }
    },
    step("s_goal_booked", "goal")
  ];
}

function clearFacts(over: Partial<Parameters<typeof guardReason>[0]> = {}): Parameters<typeof guardReason>[0] {
  return {
    contactFound: true,
    alreadyEnrolled: null,
    liveRun: null,
    optedOut: false,
    doNotContact: false,
    tags: ["New Lead"],
    lastInboundMs: null,
    lastOutboundMs: Date.parse("2026-10-09T09:11:05Z"),
    ...over
  };
}

const LIVE: LiveRunHit = {
  id: "55003a10-5e41-4ae3-b2d2-cc3ffbe34467",
  status: "awaiting_reply",
  flowId: "32ce9ef4-a6c5-46e5-9ad7-1d22d55a8a9f",
  flowName: "Demo caller follow-up (HQ)"
};

describe("cadence step location", () => {
  it("parks on the trunk at flattened index 14", () => {
    const located = locateCadenceStep(liveTree());
    expect(located).toEqual({ ok: true, index: EXPECTED_CADENCE_INDEX });
    expect(EXPECTED_CADENCE_INDEX).toBe(14);
  });

  it("refuses a missing step, a nested step, a duplicate, a wrong type, a shifted index, and a gate that needs the var", () => {
    expect(locateCadenceStep([])).toEqual({
      ok: false,
      reason: "expected one s_cadence step, found 0"
    });

    const nested = [
      {
        id: "s_phone_gate",
        type: "branch",
        branches: [],
        else: [
          {
            id: CADENCE_STEP_ID,
            type: "follow_up_cadence",
            when: { var: "warm_call_outcome_continue", notEquals: "no" }
          }
        ]
      }
    ];
    const nestedResult = locateCadenceStep(nested);
    expect(nestedResult.ok).toBe(false);
    if (!nestedResult.ok) expect(nestedResult.reason).toContain("inside a branch");

    const doubled = liveTree();
    doubled.push({
      id: CADENCE_STEP_ID,
      type: "follow_up_cadence",
      when: { var: "warm_call_outcome_continue", notEquals: "no" }
    });
    expect(locateCadenceStep(doubled)).toEqual({
      ok: false,
      reason: "expected one s_cadence step, found 2"
    });

    const wrongType = liveTree();
    wrongType[2] = { id: CADENCE_STEP_ID, type: "send_sms" };
    const wrongTypeResult = locateCadenceStep(wrongType);
    expect(wrongTypeResult.ok).toBe(false);
    if (!wrongTypeResult.ok) expect(wrongTypeResult.reason).toContain("not follow_up_cadence");

    const shifted = liveTree();
    const gate = shifted[1] as { else: unknown[] };
    gate.else = gate.else.slice(0, 3);
    const shiftedResult = locateCadenceStep(shifted);
    expect(shiftedResult).toEqual({
      ok: false,
      reason: "s_cadence is at flattened index 13, expected 14"
    });

    const closed = liveTree();
    closed[2] = {
      id: CADENCE_STEP_ID,
      type: "follow_up_cadence",
      when: { var: "warm_call_outcome_continue", notEquals: "yes" }
    };
    const closedResult = locateCadenceStep(closed);
    expect(closedResult.ok).toBe(false);
    if (!closedResult.ok) expect(closedResult.reason).toContain("unset");
  });
});

describe("warm-call gate", () => {
  it("runs when warm_call_outcome_continue is unset and skips when it is no", () => {
    expect(
      evaluateStepCondition({ var: "warm_call_outcome_continue", notEquals: "no" }, { vars: {} })
    ).toBe(true);
    expect(
      evaluateStepCondition(
        { var: "warm_call_outcome_continue", notEquals: "no" },
        { vars: { warm_call_outcome_continue: "no" } }
      )
    ).toBe(false);
    expect(cadenceGatePassesWhenUnset({ var: "warm_call_outcome_continue", notEquals: "no" })).toBe(true);
    expect(cadenceGatePassesWhenUnset({ var: "warm_call_outcome_continue", notEquals: "yes" })).toBe(false);
    expect(cadenceGatePassesWhenUnset({ var: "other", notEquals: "no" })).toBe(false);
    expect(cadenceGatePassesWhenUnset(null)).toBe(false);
  });
});

describe("enrollment vars", () => {
  it("uses the first word, falls back to there, and never writes the warm-call var", () => {
    const named = enrollmentVars({
      e164: "+19995550123",
      displayName: "Jessinna FaCtor",
      email: "jes@example.com"
    });
    expect(named).toEqual({
      lead_first_name: "Jessinna",
      lead_name: "Jessinna FaCtor",
      lead_phone: "+19995550123",
      lead_email: "jes@example.com",
      __resume_step_id: "s_cadence"
    });
    expect(named).not.toHaveProperty("warm_call_outcome_continue");

    const nameless = enrollmentVars({ e164: "+15555550101", displayName: null, email: null });
    expect(nameless.lead_first_name).toBe("there");
    expect(nameless.lead_name).toBe("");
    expect(nameless.lead_email).toBe("");
    expect(leadFirstName("  none  ")).toBe("there");
    expect(leadFirstName("None Smith")).toBe("there");
    expect(leadFirstName("Pagt")).toBe("Pagt");
    expect(leadFirstName("A & A")).toBe("there");
    expect(leadFirstName("Top Choice Roofing")).toBe("there");
    expect(leadFirstName("María José")).toBe("María");
    expect(leadFirstName("Mary-Jane Watson")).toBe("Mary-Jane");
    expect(usableLeadName(" none ")).toBe("");
    expect(enrollmentEmail("not-an-email")).toBe("");
    expect(enrollmentEmail(" none ")).toBe("");
    expect(enrollmentEmail("Wanda@example.com")).toBe("Wanda@example.com");
  });
});

describe("greeting and phone-only substitution", () => {
  const cadence = hqDecayCadence();

  it("sends touch 0 three hours after the claim, including a 07:00 start inside quiet hours", () => {
    for (const slot of [0, 2, 3]) {
      const proved = proveBackfillCadence(cadence, claimInstantMs(slot));
      expect(proved.ok).toBe(true);
      if (proved.ok) {
        expect(proved.touch0Ms).toBe(claimInstantMs(slot) + TOUCH_ZERO_DELAY_MINUTES * 60_000);
      }
    }
  });

  it("turns an email touch into a text after the gap when there is no address", () => {
    expect(phoneOnlyEmailTouchSubstitutes(cadence)).toEqual({ ok: true });
  });

  it("rejects a broken greeting", () => {
    const good = "Hi Wanda, it's Brian from the team. Reply STOP to opt out.";
    expect(greetingProblems(good, "Wanda")).toBeNull();
    expect(greetingProblems("Hi , it's Brian. Reply STOP to opt out.", "Wanda")).toContain("greeting");
    expect(greetingProblems("Hi there there, it's Brian. Reply STOP to opt out.", "there")).toContain("doubled");
    expect(greetingProblems("Hi none, it's Brian. Reply STOP to opt out.", "none")).toContain("none");
    expect(
      greetingProblems("Hi there, it's Brian. See {{vars.lead_email}}. Reply STOP to opt out.", "there")
    ).toContain("token");
    expect(greetingProblems("Hi there, it's Brian. Reply STOP to opt out.\u2014", "there")).toContain("dash");
  });

  it("accepts the stored HQ schedule and refuses a schedule that would text at the claim", () => {
    expect(scheduleReadyForBackfill(cadence).ok).toBe(true);
    const early = structuredClone(cadence);
    early.touches[0].delayMinutes = 1;
    const earlyResult = scheduleReadyForBackfill(early);
    expect(earlyResult.ok).toBe(false);
    const anchorOff = structuredClone(cadence);
    anchorOff.smsAtAnchor = false;
    expect(scheduleReadyForBackfill(anchorOff).ok).toBe(false);
    expect(scheduleReadyForBackfill(null).ok).toBe(false);
  });
});

describe("guards", () => {
  it("reports the first matching skip, with a live run ahead of opt-out", () => {
    expect(guardReason(clearFacts())).toBeNull();
    expect(guardReason(clearFacts({ contactFound: false, liveRun: LIVE, optedOut: true }))).toBe("no contact row");
    expect(
      guardReason(
        clearFacts({
          alreadyEnrolled: { id: "run-1", status: "queued" },
          liveRun: LIVE
        })
      )
    ).toBe("already enrolled as run run-1 (queued)");
    expect(guardReason(clearFacts({ liveRun: LIVE, optedOut: true }))).toBe(
      "live run 55003a10-5e41-4ae3-b2d2-cc3ffbe34467 is awaiting_reply on Demo caller follow-up (HQ)"
    );
    expect(guardReason(clearFacts({ liveRun: { ...LIVE, flowName: null }, optedOut: true }))).toContain(LIVE.flowId);
    expect(guardReason(clearFacts({ optedOut: true, doNotContact: true }))).toBe("opted out");
    expect(guardReason(clearFacts({ doNotContact: true, tags: ["Booked"] }))).toBe("do not contact");
    expect(guardReason(clearFacts({ tags: ["signed up"] }))).toBe("tagged Signed up");
    expect(guardReason(clearFacts({ tags: [" won "] }))).toBe("tagged Won");
    expect(blockingTag(["New Lead"])).toBeNull();
    expect(
      guardReason(
        clearFacts({
          lastInboundMs: Date.parse("2026-10-22T16:00:00Z"),
          lastOutboundMs: Date.parse("2026-10-22T15:00:00Z")
        })
      )
    ).toBe("inbound reply after the last outbound");
    expect(repliedSinceLastOutbound(null, 1)).toBe(false);
    expect(repliedSinceLastOutbound(5, null)).toBe(true);
    expect(repliedSinceLastOutbound(5, 5)).toBe(false);
    expect(guardReason(clearFacts({ lastInboundMs: null, lastOutboundMs: null }))).toBeNull();
  });

  it("reads the latest timestamp and matches an address inside a header", () => {
    expect(latestMs([null, "not-a-date", "2026-10-01T00:00:00Z", "2026-10-02T00:00:00Z"])).toBe(
      Date.parse("2026-10-02T00:00:00Z")
    );
    expect(latestMs([undefined, ""])).toBeNull();
    expect(headerHasEmail("Pat <pat@example.com>", "pat@example.com")).toBe(true);
    expect(headerHasEmail("pat@example.com", "pat@example.com")).toBe(true);
    expect(headerHasEmail("other@example.com", "pat@example.com")).toBe(false);
    expect(headerHasEmail("pat@example.com", "  ")).toBe(false);
  });
});

describe("roster", () => {
  it("is the seven approved phones, twenty minutes apart from 07:00 Phoenix", () => {
    expect(ROSTER.map((lead) => lead.e164)).toEqual([...PHONES]);
    expect(new Set(PHONES).size).toBe(PHONES.length);
    expect(HQ_BUSINESS_ID).toBe("8f3a5c21-7e94-4b6a-9d02-c4e8b1f6a37d");
    expect(META_LEAD_FLOW_ID).toBe("9686a395-fc10-48da-a201-436983ee0650");
    expect(dedupeKey(PHONES[0])).toBe(`${DEDUPE_PREFIX}${PHONES[0]}`);
    expect(new Date(claimInstantMs(0)).toISOString()).toBe("2026-10-26T14:00:00.000Z");
    expect(new Date(claimInstantMs(1)).toISOString()).toBe("2026-10-26T14:20:00.000Z");
    expect(new Date(claimInstantMs(6)).toISOString()).toBe("2026-10-26T16:00:00.000Z");
    expect(formatPhoenix(claimInstantMs(0))).toContain("07:00");
    expect(formatPhoenix(claimInstantMs(0))).toContain("2026");
    expect(formatPhoenix(claimInstantMs(3))).toContain("08:00");
  });
});
