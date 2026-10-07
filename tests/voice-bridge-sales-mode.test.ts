import { describe, expect, it, vi } from "vitest";
import { intakeSystemInstruction } from "../vps/voice-bridge/src/intake";
import { systemInstructionForBusiness } from "../vps/voice-bridge/src/system-instruction";
import {
  loadVoiceSalesModePrompt,
  VOICE_SALES_MODE_TIMEOUT_MS
} from "../vps/voice-bridge/src/sales-mode-context";

const BIZ = "11111111-1111-4111-8111-111111111111";
const NOTE = "SALES MODE IS ON. Quote only approved prices.";

function okResponse(payload: unknown) {
  return {
    ok: true,
    status: 200,
    json: async () => payload
  } as unknown as Response;
}

describe("sales mode on the voice prompt", () => {
  it("leaves the receptionist prompt unchanged when no block is passed", () => {
    const text = systemInstructionForBusiness("Acme", false, false);
    expect(text).not.toContain("SALES MODE IS ON");
  });

  it("appends the block for a customer and skips it for staff", () => {
    const customer = systemInstructionForBusiness(
      "Acme",
      false,
      true,
      undefined,
      undefined,
      null,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      NOTE
    );
    expect(customer).toContain(NOTE);
    const staff = systemInstructionForBusiness(
      "Acme",
      false,
      true,
      undefined,
      undefined,
      null,
      { kind: "owner", name: "Brian" },
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      NOTE
    );
    expect(staff).not.toContain("SALES MODE IS ON");
  });

  it("appends the block to an outbound intake prompt", () => {
    const text = intakeSystemInstruction(
      "Acme",
      "Hi, this is Acme.",
      "America/Phoenix",
      [],
      false,
      undefined,
      true,
      undefined,
      undefined,
      false,
      false,
      undefined,
      false,
      NOTE
    );
    expect(text).toContain(NOTE);
    const plain = intakeSystemInstruction("Acme", "Hi", null, [], false, undefined, true);
    expect(plain).not.toContain("SALES MODE IS ON");
  });
});

describe("loadVoiceSalesModePrompt", () => {
  it("POSTs the internal route and returns the prompt", async () => {
    const fetchImpl = vi.fn(async () => okResponse({ ok: true, data: { prompt: `  ${NOTE}  ` } }));
    const prompt = await loadVoiceSalesModePrompt({
      appBaseUrl: "https://app.example/",
      gatewayToken: "gw",
      businessId: BIZ,
      surface: "voice_inbound",
      fetchImpl: fetchImpl as unknown as typeof fetch
    });
    expect(prompt).toBe(NOTE);
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://app.example/api/internal/sales-mode-context",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ businessId: BIZ, surface: "voice_inbound" })
      })
    );
    expect(VOICE_SALES_MODE_TIMEOUT_MS).toBe(5_000);
  });

  it("returns null when the platform is off, unauthorized, or unreachable", async () => {
    expect(
      await loadVoiceSalesModePrompt({
        appBaseUrl: "",
        gatewayToken: "gw",
        businessId: BIZ,
        surface: "voice_outbound"
      })
    ).toBeNull();
    expect(
      await loadVoiceSalesModePrompt({
        appBaseUrl: "https://app.example",
        gatewayToken: "  ",
        businessId: BIZ,
        surface: "voice_outbound"
      })
    ).toBeNull();

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const denied = vi.fn(async () => ({ ok: false, status: 403, json: async () => ({}) }) as Response);
    expect(
      await loadVoiceSalesModePrompt({
        appBaseUrl: "https://app.example",
        gatewayToken: "gw",
        businessId: BIZ,
        surface: "voice_outbound",
        fetchImpl: denied as unknown as typeof fetch
      })
    ).toBeNull();

    const empty = vi.fn(async () => okResponse({ data: { prompt: "  " } }));
    expect(
      await loadVoiceSalesModePrompt({
        appBaseUrl: "https://app.example",
        gatewayToken: "gw",
        businessId: BIZ,
        surface: "voice_outbound",
        fetchImpl: empty as unknown as typeof fetch
      })
    ).toBeNull();

    const broken = vi.fn(async () => {
      throw new Error("network");
    });
    expect(
      await loadVoiceSalesModePrompt({
        appBaseUrl: "https://app.example",
        gatewayToken: "gw",
        businessId: BIZ,
        surface: "voice_outbound",
        fetchImpl: broken as unknown as typeof fetch
      })
    ).toBeNull();
    warn.mockRestore();
  });
});
