import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { telnyxTransferCall } from "../vps/voice-bridge/src/telnyx-call-actions";

const okResponse = () =>
  ({ ok: true, status: 200, text: async () => "{}" }) as unknown as Response;

function fetchSpy(impl: () => Response = okResponse) {
  return vi.fn((_url: string | URL | Request, _init?: RequestInit) =>
    Promise.resolve(impl())
  ) as unknown as typeof fetch;
}

function lastBody(f: unknown): Record<string, unknown> {
  const calls = (f as unknown as ReturnType<typeof vi.fn>).mock.calls;
  const [, init] = calls[calls.length - 1] as [string, RequestInit];
  return JSON.parse(String(init.body)) as Record<string, unknown>;
}

/**
 * The bridge's remaining blind transfers (receptionist transfer_to_owner and
 * the flow live transfer) used to bridge with no ring timeout and no AMD, so
 * a carrier voicemail pickup read as a human answer. Both now carry a ring
 * timeout and premium AMD, matching the Edge handoff chain.
 */
describe("bridge telnyxTransferCall: ring timeout + AMD", () => {
  it("posts timeout_secs and answering_machine_detection when provided", async () => {
    const f = fetchSpy();
    const res = await telnyxTransferCall("key", "call-abc", {
      toE164: "+16025551234",
      timeoutSecs: 20,
      answeringMachineDetection: "premium",
      clientState: "wt:biz:+16020000000:+16025551234"
    }, f);
    expect(res.ok).toBe(true);
    const [url, init] = (f as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe("https://api.telnyx.com/v2/calls/call-abc/actions/transfer");
    expect((init as RequestInit).method).toBe("POST");
    expect(lastBody(f)).toEqual({
      to: "+16025551234",
      timeout_secs: 20,
      answering_machine_detection: "premium",
      client_state: Buffer.from("wt:biz:+16020000000:+16025551234", "utf8").toString("base64")
    });
  });

  it("omits timeout_secs and answering_machine_detection when not provided", async () => {
    const f = fetchSpy();
    await telnyxTransferCall("key", "call-abc", { toE164: "+16025551234" }, f);
    expect(lastBody(f)).toEqual({ to: "+16025551234" });
  });

  it("omits timeout_secs when it is not positive", async () => {
    const f = fetchSpy();
    await telnyxTransferCall("key", "call-abc", {
      toE164: "+16025551234",
      timeoutSecs: 0,
      answeringMachineDetection: "premium"
    }, f);
    const body = lastBody(f);
    expect(body).not.toHaveProperty("timeout_secs");
    expect(body.answering_machine_detection).toBe("premium");
  });

  it("floors a fractional ring timeout", async () => {
    const f = fetchSpy();
    await telnyxTransferCall("key", "call-abc", {
      toE164: "+16025551234",
      timeoutSecs: 20.9
    }, f);
    expect(lastBody(f).timeout_secs).toBe(20);
  });
});

describe("bridge transfer call sites: Telnyx default timeout + AMD", () => {
  const src = readFileSync("vps/voice-bridge/src/index.ts", "utf8");

  it("leaves the ring timeout at the Telnyx default on every telnyxTransferCall", () => {
    // The AI receptionist transfer_to_owner paths keep the Telnyx default
    // ring timeout (no 20 s cap) so the caller can still leave the owner a
    // voicemail; the 20 s cap plus hang-up-and-advance applies only to
    // voice_transfer ladders, ring_handoff, and the Clever cue transfer
    // (runBlindTransfer in telnyx-voice-inbound).
    const sites = [...src.matchAll(/telnyxTransferCall\(telnyxApiKey, callControlId, \{/g)];
    expect(sites.length).toBe(2);
    for (const m of sites) {
      const block = src.slice(m.index!, m.index! + 600);
      expect(block).not.toContain("timeoutSecs:");
    }
  });

  it("keeps premium AMD and marks the leg as a bridge leg on every site", () => {
    const sites = [...src.matchAll(/telnyxTransferCall\(telnyxApiKey, callControlId, \{/g)];
    expect(sites.length).toBe(2);
    for (const m of sites) {
      const block = src.slice(m.index!, m.index! + 600);
      expect(block).toContain('answeringMachineDetection: "premium"');
      expect(block).toContain(":bridge:${callControlId}:ta:${transferAttemptId}:bn:${fromDid}`");
    }
  });
});
