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
