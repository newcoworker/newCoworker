import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

/**
 * Clever live transfer false success (Nov 27 2026): a carrier voicemail
 * pickup on the transfer leg read as a human answer, so the owner got a
 * "successful warm transfer" text for a call nobody took.
 *
 * The Edge webhook wiring lives in the Deno edge functions, which vitest
 * cannot execute; these tests assert on the wired source the same way the
 * ai-flow-worker tests do, while the branch-free decisions live in
 * supabase/functions/_shared and are covered by direct unit tests.
 */

const inbound = readFileSync("supabase/functions/telnyx-voice-inbound/index.ts", "utf8");
const callEnd = readFileSync("supabase/functions/telnyx-voice-call-end/index.ts", "utf8");

describe("runBlindTransfer: ring timeout + AMD", () => {
  it("passes a ring timeout and premium AMD on the blind transfer", () => {
    // The remaining blind transfers (legacy caller rules, expected-transfer
    // windows) used to bridge with neither, so a voicemail pickup bridged
    // the caller straight into the greeting and the chain never advanced.
    const start = inbound.indexOf("const runBlindTransfer");
    expect(start).toBeGreaterThan(-1);
    const block = inbound.slice(start, start + 4000);
    const call = block.indexOf("telnyxTransferCall(apiKey, callControlId, toDst, {");
    expect(call).toBeGreaterThan(-1);
    const opts = block.slice(call, call + 400);
    expect(opts).toContain("timeoutSecs:");
    expect(opts).toContain('answeringMachineDetection: "premium"');
  });
});

/** Slice of `src` starting at the first `anchor`, for block-scoped assertions. */
function block(src: string, anchor: string, length = 5000): string {
  const at = src.indexOf(anchor);
  expect(at, `anchor missing: ${anchor}`).toBeGreaterThan(-1);
  return src.slice(at, at + length);
}

describe("wt: machine verdict (handleMachineDetection)", () => {
  it("routes a wt: leg to its own machine handler", () => {
    const blk = block(callEnd, "async function handleMachineDetection");
    expect(blk).toContain("parseWtClientState");
    expect(blk).toContain("handleWtAmd");
  });

  it("records a machine-answered wt: leg as failed, never success, and hangs it up", () => {
    const blk = block(callEnd, "async function handleWtAmd");
    expect(blk).toContain('outcome: "failed"');
    expect(blk).not.toContain('outcome: "success"');
    expect(blk).toContain("telnyxHangupCall");
    // The failure claim uses the leg's dedup key, so the delayed success
    // send and the hangup success send both find it already claimed.
    expect(blk).toContain("wtMachineDedupeKey");
  });

  it("leaves a human or unknown wt: verdict alone", () => {
    const blk = block(callEnd, "async function handleWtAmd");
    expect(blk).toContain("classifyWtAmdEvent");
    expect(blk).toContain("amd_wt_ignored");
  });
});

describe("delayed success text", () => {
  it("delays the wt: success text past the machine-verdict window", () => {
    // call.bridged used to text success immediately, so a voicemail pickup
    // (bridge, then verdict seconds later) had already told the owner the
    // transfer succeeded. The text now waits out WT_SUCCESS_DELAY_MS in a
    // background task; a machine verdict in that window claims the dedup
    // key first and the delayed send finds it taken.
    const blk = block(callEnd, "async function handleWarmTransferLifecycle", 6000);
    expect(blk).toContain("scheduleDelayedWtSuccess");
    // No synchronous success send left in the bridged branch: the text only
    // goes out from the delayed scheduler, after the verdict window.
    expect(blk).not.toContain('outcome: "success"');
    expect(callEnd).toContain("WT_SUCCESS_DELAY_MS");
    expect(callEnd).toContain("waitUntil");
  });

  it("delays the handoff-chain success text the same way", () => {
    const blk = block(callEnd, "async function handleHandoffLifecycle", 3500);
    expect(blk).toContain("scheduleDelayedHlSuccess");
    expect(blk).not.toContain('outcome: "success"');
  });
});

describe("machine legs are never metered or stored as answered", () => {
  it("does not record an answer at bridge time on a wt: leg", () => {
    const blk = block(callEnd, "async function handleWarmTransferLifecycle", 6000);
    expect(blk).not.toContain('outcome: "answered"');
  });

  it("decides the hangup outcome from the claimed notification, and meters only a human answer", () => {
    const blk = block(callEnd, "async function handleWarmTransferLifecycle", 9000);
    expect(blk).toContain("decideWtHangup");
    expect(blk).toContain("decision.meter");
    expect(blk).not.toContain("answered || recStatus");
  });
});

describe("terminal no-answer: missed callback", () => {
  it("speaks the callback message and texts every ladder target when armed", () => {
    const blk = block(callEnd, "async function advanceHandoff", 12000);
    expect(blk).toContain("missed_callback === true");
    expect(blk).toContain("MISSED_CALLBACK_MESSAGE");
    expect(blk).toContain("telnyxSpeak");
    expect(blk).toContain("buildMissedTransferMessage");
  });

  it("leaves the legacy terminal path alone when the callback is not armed", () => {
    // Ring chains and opted-out transfer ladders keep the old behavior:
    // per-step failed notices, then hang up.
    const blk = block(callEnd, "async function advanceHandoff", 12000);
    expect(blk).toContain('outcome: "failed"');
  });
});
