import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  FORWARD_FAILED_HANGUP_DELAY_MS,
  forwardFailedHangupDelayMs,
  inboundBridgeRoute
} from "../supabase/functions/_shared/inbound_bridge_route";

describe("inboundBridgeRoute", () => {
  it("keeps the AI path while the bridge is up, even if a forward number is set", () => {
    expect(inboundBridgeRoute({ bridgeUp: true, forwardToE164: "+16025550199" })).toEqual({
      kind: "ai"
    });
  });

  it("forwards to a trimmed number while the bridge is down", () => {
    expect(inboundBridgeRoute({ bridgeUp: false, forwardToE164: "  +16025550199  " })).toEqual({
      kind: "forward",
      toE164: "+16025550199"
    });
  });

  it("sends the call to voicemail when no forward number is set", () => {
    expect(inboundBridgeRoute({ bridgeUp: false, forwardToE164: null })).toEqual({
      kind: "voicemail"
    });
    expect(inboundBridgeRoute({ bridgeUp: false, forwardToE164: undefined })).toEqual({
      kind: "voicemail"
    });
    expect(inboundBridgeRoute({ bridgeUp: false, forwardToE164: "   " })).toEqual({
      kind: "voicemail"
    });
  });
});

describe("forwardFailedHangupDelayMs", () => {
  it("waits 7000ms unless the override says otherwise", () => {
    expect(FORWARD_FAILED_HANGUP_DELAY_MS).toBe(7000);
    expect(forwardFailedHangupDelayMs(undefined)).toBe(7000);
    expect(forwardFailedHangupDelayMs(null)).toBe(7000);
    expect(forwardFailedHangupDelayMs("")).toBe(7000);
    expect(forwardFailedHangupDelayMs("2500")).toBe(2500);
    expect(forwardFailedHangupDelayMs("0")).toBe(0);
    expect(forwardFailedHangupDelayMs("nope")).toBe(0);
  });

  it("waits on the bridge-down transfer failure path before hanging up", () => {
    const handler = readFileSync(
      join(__dirname, "../supabase/functions/telnyx-voice-inbound/index.ts"),
      "utf8"
    );
    const failed = handler.indexOf("voice_bridge_down_forward_failed");
    const delay = handler.indexOf("forwardFailedHangupDelayMs", failed);
    const hangup = handler.indexOf("telnyxHangupCall", delay);
    expect(failed).toBeGreaterThan(-1);
    expect(delay).toBeGreaterThan(failed);
    expect(hangup).toBeGreaterThan(delay);
  });
});
