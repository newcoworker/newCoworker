import { describe, expect, it } from "vitest";
import { inboundBridgeRoute } from "../supabase/functions/_shared/inbound_bridge_route";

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
