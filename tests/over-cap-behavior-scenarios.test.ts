/**
 * Over-cap behavior scenarios (BDD-style, vitest describes).
 *
 * End-to-end matrix for the #2291 rework: the tenant's over_cap_behavior
 * choice ('local' default, 'pause') drives dashboard-chat routing, and the
 * local gate + output filter decide what a local turn may answer. Fixtures
 * are the four real BA Fitness owner turns from Nov 13-14 2026 (see
 * tests/local-gate.test.ts): every one of them must end in the honest
 * message, never in a local-model invention.
 *
 * Surfaces not covered here are mode-independent by design and documented
 * in the PR body: voice follows the flow's own fallback steps, Messenger
 * refuses with the honest copy, and AiFlow AI steps fail over cap.
 */
import { describe, expect, it } from "vitest";

import {
  AI_BUDGET_EXHAUSTED_MESSAGE,
  ATTACHMENT_NOT_CONFIGURED_MESSAGE,
  resolveChatTurnRoute
} from "@/lib/dashboard-chat/routing";
import {
  LOCAL_TURN_HONEST_MESSAGE,
  classifyLocalTurn,
  localReplyPassesFilter,
  parseOverCapBehavior
} from "@/lib/dashboard-chat/local-gate";
import type { ChatSpendSnapshot } from "@/lib/db/chat-usage";

const CAP = 10_000_000;

function spend(spendMicros: number, creditMicros = 0): ChatSpendSnapshot {
  return {
    periodStart: "2026-10-18T00:00:00.000Z",
    spendMicros,
    baseCapMicros: CAP,
    creditMicros,
    effectiveCapMicros: CAP + creditMicros
  };
}

/** The four real Brett turns (user messages only; full text in tests/local-gate.test.ts). */
const BRETT_USERS = [
  "where is Jesse Wadley from?",
  "what are you talking about",
  "I'm asking where Jesse Wadley came from as a lead",
  "So the same type of process when a clinic signs up a new patient and I have Quinn call and text them that I have with my other clinics; I need to add to the airflow for Weight Loss Champion; https://docs.google.com/spreadsheets/d/1OFB7SzjHBk7mxbLjsvGg151kQWiDG5JRfJwLv5VU2AE/edit?gid=38901107#gid=38901107\n\nI've manually done everyone from 10/28/2026. Anyone below Marylin Aaland needs to be reached out too."
];

describe("over-cap behavior scenarios", () => {
  it("a tenant that never chose gets the default: over cap routes text turns to the local worker", () => {
    expect(parseOverCapBehavior(null)).toBe("local");
    expect(parseOverCapBehavior(undefined)).toBe("local");
    expect(
      resolveChatTurnRoute({ hasAttachment: false, apiKeyPresent: true, spend: spend(CAP) })
    ).toEqual({ kind: "worker", local: true });
  });

  it("an unknown stored value fails closed to pause, never to local", () => {
    expect(parseOverCapBehavior("mystery")).toBe("pause");
    expect(
      resolveChatTurnRoute({
        hasAttachment: false,
        apiKeyPresent: true,
        spend: spend(CAP),
        overCapBehavior: "pause"
      })
    ).toEqual({ kind: "refuse", message: AI_BUDGET_EXHAUSTED_MESSAGE });
  });

  it("local mode: a simple greeting may be answered locally, and the honest message names the free model", () => {
    expect(classifyLocalTurn("hi there")).toBe("simple");
    expect(classifyLocalTurn("thanks, that helps")).toBe("simple");
    expect(LOCAL_TURN_HONEST_MESSAGE).toContain("free model");
    expect(LOCAL_TURN_HONEST_MESSAGE).toContain("Buy more usage in billing");
    expect(
      resolveChatTurnRoute({
        hasAttachment: false,
        apiKeyPresent: true,
        spend: spend(CAP),
        overCapBehavior: "local"
      })
    ).toEqual({ kind: "worker", local: true });
  });

  it("local mode: all four Brett turns are gated complex, so each ends in the honest message", () => {
    for (const userMessage of BRETT_USERS) {
      expect(classifyLocalTurn(userMessage)).toBe("complex");
    }
    // The two Brett replies that carry tool syntax or an echo are also
    // rejected by the output filter, the second line of defense.
    expect(
      localReplyPassesFilter(
        "You are referring to a customer's inquiry that was passed to the dashboard. The text of the inquiry was: [Customer] I'm asking where Jesse Wadley came from as a lead"
      )
    ).toBe(false);
    expect(
      localReplyPassesFilter(
        "You can use the `dashboard_run_aiflow` function to create or run an automation.\n\n```json\n{\"flow\": \"Weight Loss Champion Add Patients\"}\n```"
      )
    ).toBe(false);
  });

  it("local mode: attachment turns over cap still refuse honestly, the local model cannot read files", () => {
    expect(
      resolveChatTurnRoute({
        hasAttachment: true,
        apiKeyPresent: true,
        spend: spend(CAP),
        overCapBehavior: "local"
      })
    ).toEqual({ kind: "refuse", message: ATTACHMENT_NOT_CONFIGURED_MESSAGE });
  });

  it("pause mode: text and attachment turns over cap refuse flat with Brian's exact words", () => {
    expect(AI_BUDGET_EXHAUSTED_MESSAGE).toBe("Usage reached, please buy more in billing.");
    for (const hasAttachment of [false, true]) {
      expect(
        resolveChatTurnRoute({
          hasAttachment,
          apiKeyPresent: true,
          spend: spend(CAP),
          overCapBehavior: "pause"
        })
      ).toEqual({ kind: "refuse", message: AI_BUDGET_EXHAUSTED_MESSAGE });
    }
  });

  it("buying more usage restores the main model automatically in either mode", () => {
    // A $10 credit pack raises the effective cap to $20: the same $10.01
    // spend that was over cap is now under it, so turns route inline.
    const withPack = spend(10_018_535, 10_000_000);
    for (const overCapBehavior of ["local", "pause"] as const) {
      expect(
        resolveChatTurnRoute({
          hasAttachment: false,
          apiKeyPresent: true,
          spend: withPack,
          overCapBehavior
        })
      ).toEqual({ kind: "inline" });
    }
    // When the pack expires the cap drops back to $10 and the same spend is
    // over cap again, per the tenant's choice.
    expect(
      resolveChatTurnRoute({
        hasAttachment: false,
        apiKeyPresent: true,
        spend: spend(10_018_535),
        overCapBehavior: "local"
      })
    ).toEqual({ kind: "worker", local: true });
    expect(
      resolveChatTurnRoute({
        hasAttachment: false,
        apiKeyPresent: true,
        spend: spend(10_018_535),
        overCapBehavior: "pause"
      })
    ).toEqual({ kind: "refuse", message: AI_BUDGET_EXHAUSTED_MESSAGE });
  });

  it("under the cap, the choice changes nothing: turns route inline in both modes", () => {
    for (const overCapBehavior of ["local", "pause"] as const) {
      expect(
        resolveChatTurnRoute({
          hasAttachment: false,
          apiKeyPresent: true,
          spend: spend(4_390_000),
          overCapBehavior
        })
      ).toEqual({ kind: "inline" });
    }
  });
});
