/**
 * Voice-bridge mailbox fetch (vps/voice-bridge/src/mail-senders.ts).
 * The bridge asks the platform for every connected mailbox so the
 * send_follow_up_email description can name them. Failure is an empty
 * list: call setup must not wait on it.
 */
import { describe, expect, it, vi } from "vitest";
import { loadVoiceMailSenders, mailSenderAddresses } from "../vps/voice-bridge/src/mail-senders";

const BIZ = "11111111-1111-4111-8111-111111111111";

function okResponse(payload: unknown) {
  return {
    ok: true,
    status: 200,
    json: async () => payload,
    text: async () => JSON.stringify(payload)
  } as unknown as Response;
}

describe("mailSenderAddresses", () => {
  it("keeps string addresses and drops everything else", () => {
    expect(mailSenderAddresses(null)).toEqual([]);
    expect(mailSenderAddresses({ data: {} })).toEqual([]);
    expect(mailSenderAddresses({ data: { addresses: "redacted05@example.com" } })).toEqual([]);
    expect(
      mailSenderAddresses({
        data: { addresses: [" redacted05@example.com ", "", 4, "redacted03@example.com"] }
      })
    ).toEqual(["redacted05@example.com", "redacted03@example.com"]);
  });
});

describe("loadVoiceMailSenders", () => {
  it("POSTs the internal route with the gateway bearer and returns the addresses", async () => {
    const fetchImpl = vi.fn(async () =>
      okResponse({ ok: true, data: { addresses: ["redacted05@example.com"], line: "CONNECTED MAILBOXES: redacted05@example.com." } })
    );
    const addresses = await loadVoiceMailSenders({
      appBaseUrl: "https://app.example/",
      gatewayToken: "gw-token",
      businessId: BIZ,
      fetchImpl: fetchImpl as unknown as typeof fetch
    });
    expect(addresses).toEqual(["redacted05@example.com"]);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://app.example/api/internal/mail-senders");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer gw-token");
    expect(JSON.parse(init.body as string)).toEqual({ businessId: BIZ });
  });

  it("returns [] when the app base URL or gateway token is missing", async () => {
    const fetchImpl = vi.fn();
    expect(
      await loadVoiceMailSenders({
        appBaseUrl: "",
        gatewayToken: "gw",
        businessId: BIZ,
        fetchImpl: fetchImpl as unknown as typeof fetch
      })
    ).toEqual([]);
    expect(
      await loadVoiceMailSenders({
        appBaseUrl: "https://app.example",
        gatewayToken: "  ",
        businessId: BIZ,
        fetchImpl: fetchImpl as unknown as typeof fetch
      })
    ).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns [] on a non-2xx answer, unparseable JSON, and a thrown fetch", async () => {
    const rejected = vi.fn(async () => ({ ok: false, status: 403, json: async () => ({}) }));
    expect(
      await loadVoiceMailSenders({
        appBaseUrl: "https://app.example",
        gatewayToken: "gw",
        businessId: BIZ,
        fetchImpl: rejected as unknown as typeof fetch
      })
    ).toEqual([]);
    const badJson = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error("bad");
      }
    }));
    expect(
      await loadVoiceMailSenders({
        appBaseUrl: "https://app.example",
        gatewayToken: "gw",
        businessId: BIZ,
        fetchImpl: badJson as unknown as typeof fetch
      })
    ).toEqual([]);
    const thrown = vi.fn(async () => {
      throw new Error("down");
    });
    expect(
      await loadVoiceMailSenders({
        appBaseUrl: "https://app.example",
        gatewayToken: "gw",
        businessId: BIZ,
        fetchImpl: thrown as unknown as typeof fetch
      })
    ).toEqual([]);
  });
});
