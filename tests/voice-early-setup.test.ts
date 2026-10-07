import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bridgeHttpOrigin,
  earlySetupCanonical,
  earlyVoiceUrl,
  postEarlyVoiceSetup,
  signEarlySetup,
  type EarlySetupFields
} from "../supabase/functions/_shared/voice_early_setup";
import { verifyEarlySetupMac } from "../vps/voice-bridge/src/early-session";

const payload: EarlySetupFields = {
  v: 1,
  action: "early_setup",
  call_control_id: "cc-9",
  business_id: "biz-9",
  to_e164: "+15550001111",
  from_e164: "+15550002222",
  direction: "inbound",
  exp: 1_800_000_120,
  nonce: "n1"
};

describe("early setup canonical and origin", () => {
  it("builds the same key order the bridge verifies", () => {
    expect(earlySetupCanonical(payload)).toBe(
      JSON.stringify({
        v: 1,
        action: "early_setup",
        call_control_id: "cc-9",
        business_id: "biz-9",
        to_e164: "+15550001111",
        from_e164: "+15550002222",
        direction: "inbound",
        exp: 1_800_000_120,
        nonce: "n1"
      })
    );
  });

  it("picks the first non-empty bridge origin", () => {
    expect(bridgeHttpOrigin()).toBe("");
    expect(bridgeHttpOrigin(null, undefined, "  ")).toBe("");
    expect(bridgeHttpOrigin("  ", null, "wss://box.example")).toBe("wss://box.example");
    expect(bridgeHttpOrigin("wss://route.example", "wss://later.example")).toBe(
      "wss://route.example"
    );
  });

  it("maps the media origin onto the early-setup HTTP paths", () => {
    expect(earlyVoiceUrl("wss://box.example/", "early_setup")).toBe(
      "https://box.example/voice/early-setup"
    );
    expect(earlyVoiceUrl("ws://box.example", "early_cancel")).toBe(
      "http://box.example/voice/early-cancel"
    );
    expect(earlyVoiceUrl("https://box.example///", "early_setup")).toBe(
      "https://box.example/voice/early-setup"
    );
    expect(earlyVoiceUrl("WSS://box.example", "early_cancel")).toBe(
      "https://box.example/voice/early-cancel"
    );
  });
});

describe("postEarlyVoiceSetup", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("skips when the origin or the secret is missing", async () => {
    expect(
      await postEarlyVoiceSetup({
        origin: "  ",
        secret: "s",
        action: "early_setup",
        callControlId: "cc",
        businessId: "b",
        toE164: "+1",
        fromE164: "+2",
        direction: "inbound"
      })
    ).toBe("skipped");
    expect(
      await postEarlyVoiceSetup({
        origin: "https://box.example",
        secret: "   ",
        action: "early_setup",
        callControlId: "cc",
        businessId: "b",
        toE164: "+1",
        fromE164: "+2",
        direction: "inbound"
      })
    ).toBe("skipped");
    expect(
      await postEarlyVoiceSetup({
        origin: "",
        secret: "",
        action: "early_cancel",
        callControlId: "cc",
        businessId: "b",
        toE164: "+1",
        fromE164: "+2",
        direction: "outbound"
      })
    ).toBe("skipped");
  });

  it("posts a mac the bridge accepts, and reports reject or unreachable", async () => {
    const seen: Array<{ url: string; body: Record<string, unknown>; timeout: number }> = [];
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const signal = init?.signal as AbortSignal | undefined;
      seen.push({ url: String(url), body, timeout: signal ? 50 : 0 });
      if (body.action === "early_cancel") {
        return { ok: false, status: 401 } as Response;
      }
      return { ok: true, status: 202 } as Response;
    });
    const ok = await postEarlyVoiceSetup({
      origin: " wss://box.example/ ",
      secret: "secret",
      action: "early_setup",
      callControlId: "cc-9",
      businessId: "biz-9",
      toE164: "+15550001111",
      fromE164: "+15550002222",
      direction: "inbound",
      fetchImpl,
      timeoutMs: 50,
      nowMs: 1_800_000_000_000,
      nonce: "n1"
    });
    expect(ok).toBe("ok");
    expect(seen[0]?.url).toBe("https://box.example/voice/early-setup");
    const posted = seen[0]!.body;
    const { mac, ...rest } = posted;
    expect(rest).toEqual(payload);
    expect(verifyEarlySetupMac(rest as EarlySetupFields, String(mac), "secret")).toBe(true);
    expect(
      verifyEarlySetupMac(
        { ...(rest as EarlySetupFields), call_control_id: "other" },
        String(mac),
        "secret"
      )
    ).toBe(false);

    const rejected = await postEarlyVoiceSetup({
      origin: "https://box.example",
      secret: "secret",
      action: "early_cancel",
      callControlId: "cc-9",
      businessId: "biz-9",
      toE164: "+1",
      fromE164: "+2",
      direction: "outbound",
      fetchImpl,
      timeoutMs: 50,
      nowMs: 1_800_000_000_000,
      nonce: "n2"
    });
    expect(rejected).toBe("rejected");

    const down = await postEarlyVoiceSetup({
      origin: "https://box.example",
      secret: "secret",
      action: "early_setup",
      callControlId: "cc",
      businessId: "b",
      toE164: "+1",
      fromE164: "+2",
      direction: "inbound",
      fetchImpl: (async () => {
        throw new Error("econnrefused");
      }) as typeof fetch,
      timeoutMs: 50,
      nowMs: 1,
      nonce: "n3"
    });
    expect(down).toBe("unreachable");
  });

  it("uses global fetch, a random nonce, and the default timeout", async () => {
    let captured = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        captured = String(init?.body);
        return { ok: true, status: 202 } as Response;
      })
    );
    const status = await postEarlyVoiceSetup({
      origin: "https://box.example",
      secret: "secret",
      action: "early_setup",
      callControlId: "cc",
      businessId: "biz",
      toE164: "+1",
      fromE164: "+2",
      direction: "outbound"
    });
    expect(status).toBe("ok");
    const body = JSON.parse(captured) as EarlySetupFields & { mac: string };
    expect(body.nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(body.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
    const { mac, ...rest } = body;
    expect(await signEarlySetup(rest, "secret")).toBe(mac);
  });
});
