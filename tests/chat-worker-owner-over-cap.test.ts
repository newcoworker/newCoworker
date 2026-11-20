/**
 * Over-budget owner turns in the VPS chat-worker (vps/chat-worker/worker.mjs):
 * refused with the flat budget message, never run on the local model.
 *
 * The worker is the backstop for dashboard-chat jobs queued before the fuse
 * tripped (the platform route refuses fresh over-cap turns itself). BA
 * Fitness, Nov 13-14 2026: over-cap owner turns degraded to
 * OwnerCoworkerLocal and answered with nonsense and raw Python/JSON.
 *
 * Source pins, same shape as tests/chat-worker-memory-capture.test.ts: the
 * worker is a standalone .mjs the unit suite cannot import (it requires env
 * at module scope), so the tests read its source and pin the decision.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const WORKER = readFileSync(new URL("../vps/chat-worker/worker.mjs", import.meta.url), "utf8");
const ROUTING = readFileSync(
  new URL("../src/lib/dashboard-chat/routing.ts", import.meta.url),
  "utf8"
);
const OWNER_SMS_FALLBACK = readFileSync(
  new URL("../supabase/functions/_shared/owner_sms_fallback.ts", import.meta.url),
  "utf8"
);

const FLAT = "Usage reached, please buy more in billing.";

describe("chat-worker owner turns over the AI budget", () => {
  it("refuses with the flat budget message, in Brian's exact words", () => {
    expect(WORKER).toContain(`const OWNER_CHAT_OVER_CAP_MESSAGE = "${FLAT}";`);
  });

  it("the owner refusal fires on overCap alone, not only on no-local-model hosts", () => {
    const start = WORKER.indexOf("owner_turn_refused_over_cap");
    expect(start).toBeGreaterThan(-1);
    const refusalBlock = WORKER.slice(start, WORKER.indexOf("const jobStartAgent", start));
    expect(refusalBlock).toContain("const refusal = OWNER_CHAT_OVER_CAP_MESSAGE;");
    expect(refusalBlock).not.toContain("OWNER_CHAT_LOCAL_AGENT");
    const condition = WORKER.slice(WORKER.lastIndexOf("if (overCap", start), start);
    expect(condition).toContain("if (overCap) {");
  });

  it("never routes an owner turn to the local agent", () => {
    expect(WORKER).not.toContain("OWNER_CHAT_LOCAL_AGENT");
    expect(WORKER).not.toContain("OwnerCoworkerLocal");
    expect(WORKER).toContain("const jobStartAgent = OWNER_START_AGENT;");
  });

  it("the flat message matches the platform and owner-SMS copies verbatim", () => {
    expect(ROUTING).toContain(`"${FLAT}"`);
    expect(OWNER_SMS_FALLBACK).toContain(`"${FLAT}"`);
  });
});

describe("chat-worker webchat turns over the AI budget (unchanged, customer-facing)", () => {
  it("still degrades to the local webchat agent instead of refusing", () => {
    expect(WORKER).toContain(
      "overCap && WEBCHAT_LOCAL_AGENT ? WEBCHAT_LOCAL_AGENT : WEBCHAT_START_AGENT"
    );
  });

  it("still refuses with the visitor-facing line only on no-local-model hosts", () => {
    expect(WORKER).toContain("if (overCap && !WEBCHAT_LOCAL_AGENT) {");
    expect(WORKER).toContain("WEBCHAT_OVER_CAP_REFUSAL");
  });
});
