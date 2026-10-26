import { describe, expect, it } from "vitest";
import { renderTemplate } from "../supabase/functions/_shared/ai_flows/engine";
import { parseAiFlowDefinition, summarizeDefinition } from "@/lib/ai-flows/schema";
import { variablesPaletteGroups } from "@/lib/ai-flows/variables-palette";
import {
  assessInboundCallFollowup,
  callDurationSeconds,
  flowWatchesVoiceCapture,
  inboundCallDedupeKey,
  inboundCallTriggerScope,
  priorRunBlocksReenroll,
  reenrollWindowMs,
  silentInboundCallSummary,
  type InboundCallExclusions,
  type InboundCallFacts
} from "@/lib/ai-flows/inbound-call-eligibility";

const NO_EXCLUSIONS: InboundCallExclusions = {
  staff: false,
  businessNumber: false,
  otherTenantOwner: false,
  outreachProspect: false,
  optedOut: false,
  doNotContact: false,
  neverAutoFollowUp: false,
  checkFailed: false
};

function eventText(input: {
  e164: string;
  name?: string | null;
  email?: string | null;
  tags?: string[];
  durationSeconds: number;
}): string {
  return String(inboundCallTriggerScope(input).windowText);
}

const PHONE = "+14805550100";

function skipReason(
  over: Partial<InboundCallFacts> = {},
  exclusions?: InboundCallExclusions
): string {
  const decision = assessInboundCallFollowup(facts(over), exclusions);
  if (decision.action !== "skip") {
    throw new Error(`expected skip, got ${decision.action}`);
  }
  return decision.reason;
}

function facts(over: Partial<InboundCallFacts> = {}): InboundCallFacts {
  return {
    direction: "inbound",
    status: "completed",
    callKind: "ai",
    durationSeconds: 15,
    callerTurns: ["hello"],
    callerE164: PHONE,
    ...over
  };
}

describe("caller words and duration", () => {
  it("ignores fillers, markers, and single letters", () => {
    const words = (turns: string[]) =>
      assessInboundCallFollowup(facts({ durationSeconds: 15, callerTurns: turns })).action;
    expect(words([""])).toBe("skip");
    expect(words(["..."])).toBe("skip");
    expect(words(["[silence]"])).toBe("skip");
    expect(words(["uh um hmm oh"])).toBe("skip");
    expect(words(["I"])).toBe("skip");
    expect(words(["a"])).toBe("skip");
    expect(words(["[noise] hi"])).toBe("enroll");
    expect(words(["ok"])).toBe("enroll");
    expect(words(["sí"])).toBe("enroll");
  });

  it("measures the call from the saved timestamps", () => {
    expect(callDurationSeconds("nope", "2026-10-26T00:00:10.000Z")).toBeNull();
    expect(callDurationSeconds("2026-10-26T00:00:00.000Z", null)).toBeNull();
    expect(callDurationSeconds("2026-10-26T00:00:10.000Z", "2026-10-26T00:00:00.000Z")).toBeNull();
    expect(callDurationSeconds("2026-10-26T00:00:00.000Z", "2026-10-26T00:00:10.000Z")).toBe(10);
  });
});

describe("assessInboundCallFollowup", () => {
  it("enrolls a real inbound call at the 10 second line", () => {
    expect(assessInboundCallFollowup(facts({ durationSeconds: 10 }))).toEqual({
      action: "enroll"
    });
    expect(assessInboundCallFollowup(facts({ durationSeconds: 9.9 }))).toEqual({
      action: "skip",
      reason: "not_eligible"
    });
    expect(assessInboundCallFollowup(facts({ callKind: null }))).toEqual({ action: "enroll" });
  });

  it("alerts on a long silent call, and words win", () => {
    expect(
      assessInboundCallFollowup(
        facts({ durationSeconds: 30, callerTurns: ["uh", "[silence]"] })
      )
    ).toEqual({ action: "alert_owner" });
    expect(
      assessInboundCallFollowup(facts({ durationSeconds: 29.9, callerTurns: [] }))
    ).toEqual({ action: "skip", reason: "not_eligible" });
    expect(
      assessInboundCallFollowup(facts({ durationSeconds: 40, callerTurns: ["hello"] }))
    ).toEqual({ action: "enroll" });
  });

  it("skips calls that are not a finished inbound AI conversation", () => {
    expect(skipReason({ status: "in_progress" })).toBe("not_inbound_completed");
    expect(skipReason({ direction: "outbound" })).toBe("not_inbound_completed");
    expect(skipReason({ callKind: "forwarded" })).toBe("not_inbound_completed");
    expect(skipReason({ callerE164: "4805550100" })).toBe("no_caller_phone");
    expect(skipReason({ callerE164: "  " })).toBe("no_caller_phone");
    expect(skipReason({ callerE164: null })).toBe("no_caller_phone");
    expect(skipReason({ durationSeconds: null })).toBe("unknown_duration");
  });

  it("applies exclusions to both enroll and the silent alert", () => {
    const order: Array<[keyof InboundCallExclusions, string]> = [
      ["checkFailed", "exclusion_check_failed"],
      ["staff", "staff"],
      ["businessNumber", "business_number"],
      ["otherTenantOwner", "other_tenant_owner"],
      ["outreachProspect", "outreach_prospect"],
      ["optedOut", "opted_out"],
      ["doNotContact", "do_not_contact"],
      ["neverAutoFollowUp", "never_auto_follow_up"]
    ];
    for (const [flag, reason] of order) {
      const exclusions = { ...NO_EXCLUSIONS, [flag]: true };
      expect(skipReason({}, exclusions)).toBe(reason);
      expect(skipReason({ durationSeconds: 40, callerTurns: [] }, exclusions)).toBe(reason);
    }
    const both = { ...NO_EXCLUSIONS, checkFailed: true, staff: true };
    expect(skipReason({}, both)).toBe("exclusion_check_failed");
  });
});

describe("reenroll window and the capture door", () => {
  it("treats allowReentry false as forever and a bad window as 60 days", () => {
    expect(reenrollWindowMs(30, false)).toBeNull();
    expect(reenrollWindowMs(undefined, true)).toBe(60 * 86400000);
    expect(reenrollWindowMs(0, undefined)).toBe(60 * 86400000);
    expect(reenrollWindowMs(1.5, true)).toBe(60 * 86400000);
    expect(reenrollWindowMs(7, true)).toBe(7 * 86400000);
  });

  it("blocks inside the window, including forever", () => {
    const now = Date.parse("2026-10-26T00:00:00.000Z");
    const day = 86400000;
    expect(priorRunBlocksReenroll(Number.NaN, now, day)).toBe(false);
    expect(priorRunBlocksReenroll(now - day, now, null)).toBe(true);
    expect(priorRunBlocksReenroll(now - day + 1, now, day)).toBe(true);
    expect(priorRunBlocksReenroll(now - day, now, day)).toBe(false);
  });

  it("recognizes a Voice Capture contact_created flow", () => {
    expect(flowWatchesVoiceCapture(null)).toBe(false);
    expect(flowWatchesVoiceCapture("x")).toBe(false);
    expect(flowWatchesVoiceCapture({ trigger: { channel: "sms", conditions: [] } })).toBe(false);
    expect(
      flowWatchesVoiceCapture({
        trigger: { channel: "contact_created", conditions: [{ type: "contains", value: "other" }] }
      })
    ).toBe(false);
    expect(
      flowWatchesVoiceCapture({
        trigger: {
          channel: "contact_created",
          conditions: [{ type: "contains", value: " voice capture " }]
        }
      })
    ).toBe(true);
    expect(
      flowWatchesVoiceCapture({
        trigger: { channel: "manual" },
        triggers: [
          { channel: "contact_created", conditions: [{ type: "contains", value: "Voice Capture" }] }
        ]
      })
    ).toBe(true);
    expect(
      flowWatchesVoiceCapture({
        trigger: { channel: "contact_created", conditions: [{ type: "regex", value: "Voice Capture" }] }
      })
    ).toBe(false);
    expect(flowWatchesVoiceCapture({ trigger: null, triggers: [null, "nope"] })).toBe(false);
    expect(
      flowWatchesVoiceCapture({
        trigger: {
          channel: "contact_created",
          conditions: [null, "nope", { type: "contains", value: "Voice Capture" }]
        }
      })
    ).toBe(true);
  });
});

describe("anonymous greeting", () => {
  it("omits a missing or placeholder name so the greeting does not say there", () => {
    const named = eventText({ e164: PHONE, name: "Ada Lovelace", durationSeconds: 12.2 });
    const missing = eventText({ e164: PHONE, name: null, durationSeconds: 12 });
    expect(missing).not.toContain("name:");
    expect(named).toContain("name: Ada Lovelace");
    expect(named).toContain("duration_seconds: 12");
    const anon = eventText({
      e164: PHONE,
      name: " there ",
      email: "  ",
      tags: [],
      durationSeconds: 12
    });
    expect(anon).not.toContain("name:");
    expect(anon).not.toContain("there");
    expect(anon).not.toContain("email:");
    expect(anon).not.toContain("tags:");
    const withBits = eventText({
      e164: PHONE,
      name: "Ada",
      email: "ada@example.com",
      tags: ["Voice Capture"],
      durationSeconds: 12
    });
    expect(withBits).toContain("email: ada@example.com");
    expect(withBits).toContain("tags: Voice Capture");

    const scope = inboundCallTriggerScope({ e164: PHONE, name: "There", durationSeconds: 12 });
    expect(scope.channel).toBe("inbound_call_completed");
    expect(scope.contact_name).toBe("");
    expect(scope.from).toBe(PHONE);
    const greeting = renderTemplate("Hi {{vars.lead_name}}, thanks for calling", {
      vars: { lead_name: scope.contact_name }
    }, { collapseEmpty: true });
    expect(greeting).toBe("Hi, thanks for calling");
    expect(greeting).not.toContain("there");
  });

  it("keys one run per call and summarizes a silent one", () => {
    expect(inboundCallDedupeKey(PHONE, "abc")).toBe(`inbound-call:${PHONE}:abc`);
    expect(silentInboundCallSummary(PHONE, 30.6)).toBe(
      `A call from ${PHONE} lasted 31 seconds and the caller never spoke. No follow-up text was sent.`
    );
    expect(silentInboundCallSummary(PHONE, -4)).toContain("lasted 0 seconds");
    expect(silentInboundCallSummary(PHONE, Number.NaN)).toContain("lasted 0 seconds");
  });
});

describe("trigger channel contract", () => {
  const steps = [{ id: "n", type: "notify_owner" as const, message: "hi" }];

  it("parses, summarizes, and offers the caller's fields", () => {
    const def = parseAiFlowDefinition({
      version: 1,
      trigger: { channel: "inbound_call_completed", conditions: [] },
      steps
    });
    expect(def.trigger.channel).toBe("inbound_call_completed");
    expect(summarizeDefinition(def)).toBe("When an inbound call ends: notify_owner");
    expect(
      summarizeDefinition({
        version: 1,
        trigger: {
          channel: "inbound_call_completed",
          conditions: [{ type: "contains", value: "demo" }],
          reenrollAfterDays: 14
        },
        steps
      })
    ).toContain("matching 1 condition(s)");
    expect(() =>
      parseAiFlowDefinition({
        version: 1,
        trigger: { channel: "inbound_call_completed", conditions: [], reenrollAfterDays: 0 },
        steps
      })
    ).toThrow();
    const palette = variablesPaletteGroups({
      steps: [{ id: "s1", type: "notify_owner", message: "hi" }],
      stepId: "s1",
      channels: ["inbound_call_completed"]
    });
    const placeholders = palette.trigger.map((e) => e.placeholder);
    expect(placeholders).toContain("{{trigger.contact_name}}");
    expect(placeholders).toContain("{{trigger.from}}");
    expect(placeholders).toContain("{{trigger.windowText}}");
  });
});
