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

  it("refuses text turns over cap with the flat budget message when the tenant chose pause", () => {
    expect(
      resolveChatTurnRoute({
        hasAttachment: false,
        apiKeyPresent: true,
        spend: spend(100, 100),
        overCapBehavior: "pause"
      })
    ).toEqual({ kind: "refuse", message: AI_BUDGET_EXHAUSTED_MESSAGE });
  });

  it("refuses attachment turns over cap with the same flat budget message when paused", () => {
    expect(
      resolveChatTurnRoute({
        hasAttachment: true,
        apiKeyPresent: true,
        spend: spend(150, 100),
        overCapBehavior: "pause"
      })
    ).toEqual({ kind: "refuse", message: AI_BUDGET_EXHAUSTED_MESSAGE });
  });

  it("refuses over cap even without an API key when the tenant chose pause", () => {
    expect(
      resolveChatTurnRoute({
        hasAttachment: false,
        apiKeyPresent: false,
        spend: spend(150, 100),
        overCapBehavior: "pause"
      })
    ).toEqual({ kind: "refuse", message: AI_BUDGET_EXHAUSTED_MESSAGE });
  });

  it("routes text turns over cap to the worker as local turns when the tenant chose local", () => {
    expect(
      resolveChatTurnRoute({
        hasAttachment: false,
        apiKeyPresent: true,
        spend: spend(100, 100),
        overCapBehavior: "local"
      })
    ).toEqual({ kind: "worker", local: true });
    // The setting default is local, so an omitted behavior routes the same way.
    expect(
      resolveChatTurnRoute({ hasAttachment: false, apiKeyPresent: true, spend: spend(100, 100) })
    ).toEqual({ kind: "worker", local: true });
  });

  it("routes text turns over cap to the worker as local turns when the behavior is null", () => {
    // A null stored value reads as local, same as an omitted one: no
    // owner choice was ever made.
    expect(
      resolveChatTurnRoute({
        hasAttachment: false,
        apiKeyPresent: true,
        spend: spend(100, 100),
        overCapBehavior: null
      })
    ).toEqual({ kind: "worker", local: true });
  });

  it("refuses attachment turns over cap even when the tenant chose local, the local model cannot read PDFs", () => {
    expect(
      resolveChatTurnRoute({
        hasAttachment: true,
        apiKeyPresent: true,
        spend: spend(150, 100),
        overCapBehavior: "local"
      })
    ).toEqual({ kind: "refuse", message: ATTACHMENT_NOT_CONFIGURED_MESSAGE });
  });

  it("uses Brian's exact words for the flat budget message", () => {
    expect(AI_BUDGET_EXHAUSTED_MESSAGE).toBe("Usage reached, please buy more in billing.");
  });
});
