/**
 * Source pins for the failed-transfer stamp callback
 * (vps/voice-bridge/src/gemini-telnyx-bridge.ts,
 * vps/voice-bridge/src/index.ts).
 *
 * The bug these pin: when `transfer.execute` throws, the bridge catch
 * converts it to ok:false and arms `transferFailedLiveLead` for a
 * speaking caller, but `stampTransferFailed` only ran on the three
 * ok:false return paths inside the execute implementations in index.ts.
 * A throw skipped the stamp, so call-end read no `transfer_failed` and
 * logged a normal answered call instead of `transfer_failed_live_lead`.
 *
 * The fix stamps from the one place the flag is armed: the bridge fires
 * an optional `onTransferFailedLive` callback right where the flag is
 * set, index.ts wires it to `stampTransferFailed`, and the three
 * per-path stamps are dropped (the RPC merge makes a second stamp
 * harmless, and call-end only applies the reason when the session is
 * stamped AND the outcome is answered AND the caller spoke, so the
 * dropped stamps for silent/machine callers change no outcome).
 *
 * The bridge runtime is not importable by the unit suite (creating it
 * opens a real Gemini Live session), so these pins are the CI guard for
 * the wiring, matching the style of
 * tests/voice-bridge-transfer-gate.test.ts.
 *
 * Synthetic data only. No prod data.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const bridge = readFileSync("vps/voice-bridge/src/gemini-telnyx-bridge.ts", "utf8");
const index = readFileSync("vps/voice-bridge/src/index.ts", "utf8");

/** The arming block: the `if` that sets `transferFailedLiveLead = true`. */
function armingBlock(): string {
  const armAt = bridge.indexOf("transferFailedLiveLead = true;");
  expect(armAt).toBeGreaterThan(-1);
  const ifAt = bridge.lastIndexOf("if (", armAt);
  expect(ifAt).toBeGreaterThan(-1);
  const block = bridge.slice(ifAt, armAt + 700);
  expect(block).toContain("transferFailedLiveLead = true;");
  return block;
}

describe("onTransferFailedLive fires where the live-lead flag is armed", () => {
  it("the bridge declares the optional callback on its options", () => {
    expect(bridge).toContain("onTransferFailedLive?: () => Promise<void> | void;");
  });

  it("execute throwing with a speaking caller calls the callback once", () => {
    // The catch converts the throw to ok:false BEFORE the arming check,
    // so a throw flows into the same block as an ok:false return.
    const handlerAt = bridge.indexOf('if (name === "transfer_to_owner" && opts.transfer)');
    expect(handlerAt).toBeGreaterThan(-1);
    // Structural bound, not a char count: the handler block runs until the
    // live-lead arming check that consumes its result. A fixed slice broke
    // when the non-blocking partner-transfer path lengthened the handler.
    const armAt = bridge.indexOf("transferFailedLiveLead = true;", handlerAt);
    expect(armAt).toBeGreaterThan(handlerAt);
    const handler = bridge.slice(handlerAt, armAt);
    expect(handler).toContain('console.error("gemini-bridge: transfer execute threw"');
    expect(handler).toContain("ok: false");
    const block = armingBlock();
    expect(block).toContain("opts.onTransferFailedLive");
    // Exactly one call site in the whole bridge: one stamp per armed failure.
    expect(bridge.split("opts.onTransferFailedLive").length - 1).toBe(1);
  });

  it("execute returning ok:false with a speaking caller calls it once", () => {
    const block = armingBlock();
    expect(block).toContain("!result.ok");
    expect(block).toContain("opts.onTransferFailedLive");
  });

  it("caller_gone does not call it", () => {
    const block = armingBlock();
    expect(block).toContain('result.detail !== "caller_gone"');
  });

  it("a gate refusal or mid-ladder voicemail does not call it (Bugbot c7AYyIz)", () => {
    // A gate refusal (the line is not confirmed live) or a mid-ladder
    // voicemail result is not a live-lead transfer failure: the host marks
    // it with skipLiveLead and the bridge must not arm the flag, or a later
    // voicemail_reached would be refused and call-end would log a failed
    // live transfer for a recording.
    const block = armingBlock();
    expect(block).toContain("!result.skipLiveLead");
  });

  it("the transfer execute result carries the skip flag", () => {
    expect(bridge).toContain("skipLiveLead?: boolean");
  });

  it("machine-detected does not call it", () => {
    const block = armingBlock();
    expect(block).toContain("callerIsLive(");
    expect(block).toContain("heardMachinePhrase || voicemailReachedAccepted");
  });

  it("callback errors are caught and logged", () => {
    const block = armingBlock();
    expect(block).toContain("try {");
    expect(block).toContain("catch (err)");
    expect(block).toContain('console.error("gemini-bridge: onTransferFailedLive threw"');
  });
});

describe("index.ts wires the callback to stampTransferFailed", () => {
  it("passes onTransferFailedLive to the bridge, wired to the stamp", () => {
    const wireAt = index.indexOf("onTransferFailedLive:");
    expect(wireAt).toBeGreaterThan(-1);
    const wire = index.slice(wireAt, wireAt + 200);
    expect(wire).toContain("stampTransferFailed(supabase, callControlId)");
  });

  it("drops the three per-path stamps", () => {
    // The stamp now fires only from the arming callback; the execute
    // paths no longer stamp on their ok:false returns.
    expect(index.split("await stampTransferFailed(supabase, callControlId);").length - 1).toBe(
      0
    );
  });
});
