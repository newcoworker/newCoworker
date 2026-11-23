/**
 * Over-budget owner turns in the VPS chat-worker (vps/chat-worker/worker.mjs):
 * routed per the tenant's businesses.over_cap_behavior choice (PR #2291
 * rework). 'pause' refuses with the flat budget message; 'local' (default)
 * runs simple turns on the free local agent behind the local gate and
 * answers complex turns with the honest local-turn message. Local turns
 * never write memory.
 *
 * The worker is the backstop for dashboard-chat jobs queued before the fuse
 * tripped (the platform route handles fresh over-cap turns itself). BA
 * Fitness, Nov 13-14 2026: ungated over-cap owner turns degraded to
 * OwnerCoworkerLocal and answered with nonsense and raw Python/JSON.
 *
 * Source pins, same shape as tests/chat-worker-memory-capture.test.ts: the
 * worker is a standalone .mjs the unit suite cannot import (it requires env
 * at module scope), so the tests read its source and pin the decision.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { LOCAL_TURN_HONEST_MESSAGE } from "../vps/chat-worker/local-gate.mjs";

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

/** The owner over-cap branch: claim-time cap read through the Gemini call. */
const ownerOverCapBlock = WORKER.slice(
  WORKER.indexOf("const { periodStart, overCap } = await resolveOwnerChatCap();"),
  WORKER.indexOf("const jobStartAgent = OWNER_START_AGENT;")
);

/** The claim-time cap-alert helper. */
const capAlertBlock = WORKER.slice(
  WORKER.indexOf("async function notifyChatCapAlert"),
  WORKER.indexOf("// NOTE: owner-chat spend is no longer metered here.")
);

/** The webchat over-cap branch. */
const webchatOverCapBlock = WORKER.slice(
  WORKER.indexOf("async function processWebchatJob"),
  WORKER.indexOf("const startAgent = overCap && WEBCHAT_LOCAL_AGENT")
);

/** The webchat local turn: gate before the model call, filter after it. */
const webchatLocalBlock = WORKER.slice(
  WORKER.indexOf("const startAgent = overCap && WEBCHAT_LOCAL_AGENT"),
  WORKER.indexOf("const msgId = await finishWebchatJob(job, finalContent")
);

/** The silent webchat completion helper (pause + gated/filtered local turns). */
const silentWebchatBlock = WORKER.slice(
  WORKER.indexOf("async function completeWebchatJobSilently"),
  WORKER.indexOf("async function processWebchatJob")
);

describe("chat-worker owner turns over the AI budget", () => {
  it("keeps the flat budget message, in Brian's exact words, for the pause path", () => {
    expect(WORKER).toContain(`const OWNER_CHAT_OVER_CAP_MESSAGE = "${FLAT}";`);
    expect(ownerOverCapBlock).toContain("OWNER_CHAT_OVER_CAP_MESSAGE");
  });

  it("reads the tenant's over_cap_behavior and falls back to local on a read error", () => {
    expect(WORKER).toContain('from "./local-gate.mjs"');
    const start = WORKER.indexOf("async function resolveOverCapBehavior");
    expect(start).toBeGreaterThan(-1);
    const fn = WORKER.slice(start, WORKER.indexOf("async function notifyChatCapAlert", start));
    expect(fn).toContain('.select("over_cap_behavior")');
    expect(fn).toContain("parseOverCapBehavior");
    expect(fn).toContain('return "local";');
    expect(fn).toContain("over_cap_behavior_read_failed");
  });

  it("pause behavior refuses flat, with no local turn", () => {
    expect(ownerOverCapBlock).toContain('if (behavior === "pause") {');
    expect(ownerOverCapBlock).toContain("owner_turn_refused_over_cap");
    const pauseBlock = ownerOverCapBlock.slice(
      ownerOverCapBlock.indexOf('if (behavior === "pause") {'),
      ownerOverCapBlock.indexOf("const latestOwnerMessage")
    );
    expect(pauseBlock).toContain("OWNER_CHAT_OVER_CAP_MESSAGE");
    expect(pauseBlock).not.toContain("OWNER_CHAT_LOCAL_AGENT");
  });

  it("local behavior gates complex turns to the honest message before any model call", () => {
    expect(ownerOverCapBlock).toContain("classifyLocalTurn(latestOwnerMessage)");
    expect(ownerOverCapBlock).toContain('=== "complex"');
    expect(ownerOverCapBlock).toContain("LOCAL_TURN_HONEST_MESSAGE");
    expect(ownerOverCapBlock).toContain("owner_turn_local_complex");
    expect(LOCAL_TURN_HONEST_MESSAGE).toContain("AI budget is used up");
  });

  it("local behavior runs simple turns on the local agent, empty env means refuse flat", () => {
    expect(WORKER).toContain("OWNER_CHAT_LOCAL_AGENT");
    expect(WORKER).toContain("process.env.OWNER_CHAT_LOCAL_AGENT");
    expect(WORKER).toContain('"OwnerCoworkerLocal"');
    expect(ownerOverCapBlock).toContain("startAgent: OWNER_CHAT_LOCAL_AGENT");
    expect(ownerOverCapBlock).toContain("callRowboat(");
    expect(ownerOverCapBlock).toContain('if (!OWNER_CHAT_LOCAL_AGENT) {');
    const noLocalBlock = ownerOverCapBlock.slice(
      ownerOverCapBlock.indexOf("if (!OWNER_CHAT_LOCAL_AGENT) {"),
      ownerOverCapBlock.indexOf("let localContent;")
    );
    expect(noLocalBlock).toContain("OWNER_CHAT_OVER_CAP_MESSAGE");
  });

  it("local behavior filters the local reply and substitutes the honest message on failure", () => {
    expect(ownerOverCapBlock).toContain("localReplyPassesFilter(localContent)");
    expect(ownerOverCapBlock).toContain("owner_turn_local_filtered");
  });

  it("local turns never reach the Gemini agent or the memory-capture enqueue", () => {
    expect(ownerOverCapBlock).not.toContain("OWNER_START_AGENT");
    expect(ownerOverCapBlock).not.toContain("enqueueOwnerRuleExtraction");
    expect(ownerOverCapBlock).toContain("completeOwnerJobWithStoredReply");
    expect(WORKER).toContain("enqueueOwnerRuleExtraction(job, finalContent);");
    expect(WORKER).toContain("Local over-cap turns return from the over-cap branch above");
    expect(WORKER).toContain("reach this enqueue");
  });

  it("fires a claim-time cap alert with the behavior, tolerating a missing endpoint", () => {
    expect(ownerOverCapBlock).toContain("notifyChatCapAlert(periodStart, behavior)");
    expect(capAlertBlock).toContain("/api/internal/chat-cap-alert");
    expect(capAlertBlock).toContain("Authorization: `Bearer ${VERCEL_BEARER}`");
    expect(capAlertBlock).toContain("businessId: BUSINESS_ID");
    expect(capAlertBlock).toContain('surface: "worker"');
    expect(capAlertBlock).toContain("over_cap_behavior: behavior");
    expect(capAlertBlock).toContain("chat_cap_alert_non_2xx");
  });

  it("the flat message matches the platform and owner-SMS copies verbatim", () => {
    expect(ROUTING).toContain(`"${FLAT}"`);
    expect(OWNER_SMS_FALLBACK).toContain(`"${FLAT}"`);
  });
});

describe("chat-worker webchat turns over the AI budget", () => {
  it("pause behavior ends the turn with no reply at all, and fires the cap alert", () => {
    expect(webchatOverCapBlock).toContain('if (overCapBehavior === "pause") {');
    expect(webchatOverCapBlock).toContain("webchat_turn_suppressed_over_cap");
    expect(webchatOverCapBlock).toContain("completeWebchatJobSilently(job)");
    expect(webchatOverCapBlock).toContain("notifyChatCapAlert(periodStart, overCapBehavior)");
    const pauseBlock = webchatOverCapBlock.slice(
      webchatOverCapBlock.indexOf('if (overCapBehavior === "pause") {'),
      webchatOverCapBlock.indexOf("if (overCap && !WEBCHAT_LOCAL_AGENT) {")
    );
    expect(pauseBlock).not.toContain("WEBCHAT_OVER_CAP_REFUSAL");
    expect(pauseBlock).not.toContain("finishWebchatJob");
  });

  it("local behavior still degrades to the local webchat agent instead of refusing", () => {
    expect(WORKER).toContain(
      "overCap && WEBCHAT_LOCAL_AGENT ? WEBCHAT_LOCAL_AGENT : WEBCHAT_START_AGENT"
    );
  });

  it("local behavior with no local model sends the handoff line once per period, then nothing, never the refusal every turn", () => {
    expect(WORKER).toContain("if (overCap && !WEBCHAT_LOCAL_AGENT) {");
    const noLocalBlock = webchatOverCapBlock.slice(
      webchatOverCapBlock.indexOf("if (overCap && !WEBCHAT_LOCAL_AGENT) {")
    );
    expect(noLocalBlock).toContain("webchatHandoffAlreadySent(job.session_id, periodStart)");
    expect(noLocalBlock).toContain("finishWebchatJob(job, LOCAL_HANDOFF_LINE, null, undefined)");
    expect(noLocalBlock).toContain("completeWebchatJobSilently(job)");
    expect(noLocalBlock).not.toContain("WEBCHAT_OVER_CAP_REFUSAL");
    expect(WORKER).not.toContain("WEBCHAT_OVER_CAP_REFUSAL");
  });

  it("local behavior gates complex webchat turns before any model call, sending the handoff line once per period", () => {
    expect(webchatLocalBlock).toContain("classifyLocalTurn(latestVisitorMessage)");
    expect(webchatLocalBlock).toContain('=== "complex"');
    expect(webchatLocalBlock).toContain("webchat_turn_local_complex");
    expect(webchatLocalBlock).toContain("webchatHandoffAlreadySent(job.session_id, periodStart)");
    expect(webchatLocalBlock).toContain("webchat_turn_local_handoff");
    expect(webchatLocalBlock).toContain("finishWebchatJob(job, LOCAL_HANDOFF_LINE, null, undefined)");
    expect(webchatLocalBlock).toContain("completeWebchatJobSilently(job)");
    const gateBlock = webchatLocalBlock.slice(
      webchatLocalBlock.indexOf('if (classifyLocalTurn(latestVisitorMessage)'),
      webchatLocalBlock.indexOf("let result;")
    );
    expect(gateBlock).not.toContain("callRowboat");
  });

  it("local behavior filters the local webchat reply and swaps it for the handoff line once per period", () => {
    expect(webchatLocalBlock).toContain("localReplyPassesFilter(content)");
    expect(webchatLocalBlock).toContain("webchat_turn_local_filtered");
    expect(webchatLocalBlock).toContain("webchat_turn_local_handoff");
    expect(webchatLocalBlock).toContain("finishWebchatJob(job, LOCAL_HANDOFF_LINE, null, undefined)");
    expect(webchatLocalBlock).toContain("completeWebchatJobSilently(job)");
  });

  it("silent completion flips the job done with no assistant row", () => {
    expect(silentWebchatBlock).toContain('from("webchat_jobs")');
    expect(silentWebchatBlock).toContain('status: "done"');
    expect(silentWebchatBlock).not.toContain('from("webchat_messages")');
    expect(silentWebchatBlock).toContain("last_seen_at");
  });
});
