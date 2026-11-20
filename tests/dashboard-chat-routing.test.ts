/**
 * Dashboard-chat turn routing (src/lib/dashboard-chat/routing.ts):
 * inline-primary / worker-fallback / attachment-refusal decision matrix.
 */
import { describe, expect, it } from "vitest";

import {
  AI_BUDGET_EXHAUSTED_MESSAGE,
  ATTACHMENT_NOT_CONFIGURED_MESSAGE,
  resolveChatTurnRoute
} from "@/lib/dashboard-chat/routing";
import type { ChatSpendSnapshot } from "@/lib/db/chat-usage";

function spend(spendMicros: number, capMicros: number): ChatSpendSnapshot {
  return {
    periodStart: "2026-07-01T00:00:00.000Z",
    spendMicros,
    baseCapMicros: capMicros,
    creditMicros: 0,
    effectiveCapMicros: capMicros
  };
}

describe("resolveChatTurnRoute", () => {
  it("routes inline when the key is present and spend is under the cap", () => {
    expect(
      resolveChatTurnRoute({ hasAttachment: false, apiKeyPresent: true, spend: spend(1, 100) })
    ).toEqual({ kind: "inline" });
    expect(
      resolveChatTurnRoute({ hasAttachment: true, apiKeyPresent: true, spend: spend(1, 100) })
    ).toEqual({ kind: "inline" });
  });

  it("fails OPEN to inline when the spend read failed (null snapshot)", () => {
    expect(
      resolveChatTurnRoute({ hasAttachment: false, apiKeyPresent: true, spend: null })
    ).toEqual({ kind: "inline" });
  });

  it("falls back to the worker without an API key (text turns)", () => {
    expect(
      resolveChatTurnRoute({ hasAttachment: false, apiKeyPresent: false, spend: null })
    ).toEqual({ kind: "worker" });
  });

  it("refuses attachment turns without an API key", () => {
    expect(
      resolveChatTurnRoute({ hasAttachment: true, apiKeyPresent: false, spend: spend(0, 100) })
    ).toEqual({ kind: "refuse", message: ATTACHMENT_NOT_CONFIGURED_MESSAGE });
  });

  it("refuses text turns over cap with the flat budget message, never the worker local-model degrade", () => {
    expect(
      resolveChatTurnRoute({ hasAttachment: false, apiKeyPresent: true, spend: spend(100, 100) })
    ).toEqual({ kind: "refuse", message: AI_BUDGET_EXHAUSTED_MESSAGE });
  });

  it("refuses attachment turns over cap with the same flat budget message", () => {
    expect(
      resolveChatTurnRoute({ hasAttachment: true, apiKeyPresent: true, spend: spend(150, 100) })
    ).toEqual({ kind: "refuse", message: AI_BUDGET_EXHAUSTED_MESSAGE });
  });

  it("refuses over cap even without an API key, the worker has no honest path left", () => {
    expect(
      resolveChatTurnRoute({ hasAttachment: false, apiKeyPresent: false, spend: spend(150, 100) })
    ).toEqual({ kind: "refuse", message: AI_BUDGET_EXHAUSTED_MESSAGE });
  });

  it("uses Brian's exact words for the flat budget message", () => {
    expect(AI_BUDGET_EXHAUSTED_MESSAGE).toBe("Usage reached, please buy more in billing.");
  });
});
