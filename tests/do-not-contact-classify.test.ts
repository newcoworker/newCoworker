import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/gemini-generate-content", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/gemini-generate-content")>();
  return { ...actual, geminiGenerateTextDetailed: vi.fn() };
});
vi.mock("@/lib/billing/ai-spend-meter", () => ({
  meterGeminiSpendForBusiness: vi.fn().mockResolvedValue(undefined)
}));

import { GeminiEmptyError, geminiGenerateTextDetailed } from "@/lib/gemini-generate-content";
import { meterGeminiSpendForBusiness } from "@/lib/billing/ai-spend-meter";
import {
  DO_NOT_CONTACT_DEFAULT_MODEL,
  classifyDoNotContact
} from "@/lib/do-not-contact/classify";

const BIZ = "11111111-1111-4111-8111-111111111111";

afterEach(() => {
  vi.clearAllMocks();
  delete process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_DO_NOT_CONTACT_MODEL;
});

describe("classifyDoNotContact", () => {
  it("does not call the model for empty text or a missing key", async () => {
    const generate = vi.fn();
    await expect(
      classifyDoNotContact({ text: "   ", businessId: BIZ }, { generate, apiKey: "k" })
    ).resolves.toEqual({ ok: false, reason: "empty" });
    expect(generate).not.toHaveBeenCalled();

    await expect(
      classifyDoNotContact({ text: "stop calling", businessId: BIZ }, { generate, apiKey: null })
    ).resolves.toEqual({ ok: false, reason: "model_failed" });
    await expect(
      classifyDoNotContact({ text: "stop calling", businessId: BIZ }, { generate, apiKey: "" })
    ).resolves.toEqual({ ok: false, reason: "model_failed" });
    await expect(
      classifyDoNotContact({ text: "stop calling", businessId: BIZ }, { generate })
    ).resolves.toEqual({ ok: false, reason: "model_failed" });
    expect(generate).not.toHaveBeenCalled();
  });

  it("parses a match and a non-match, and trims the configured model id", async () => {
    const generate = vi.fn<typeof geminiGenerateTextDetailed>(async () => ({
      text: '{"do_not_contact": true, "quote": "stop calling me"}',
      usage: { promptTokens: 1, outputTokens: 2 }
    }));
    const meter = vi.fn(async () => undefined);
    const yes = await classifyDoNotContact(
      { text: "Please stop calling me", businessId: BIZ },
      { generate, meter, apiKey: "k", model: "  custom-model  " }
    );
    expect(yes).toEqual({
      ok: true,
      decision: { doNotContact: true, quote: "stop calling me" }
    });
    expect(generate.mock.calls[0]?.[0]?.model).toBe("custom-model");
    expect(generate.mock.calls[0]?.[0]?.systemInstruction).toContain("call me later");
    expect(meter).toHaveBeenCalledWith(expect.objectContaining({ surface: "do_not_contact", model: "custom-model" }));

    generate.mockResolvedValueOnce({
      text: '{"do_not_contact": false, "quote": null}',
      usage: null
    });
    const no = await classifyDoNotContact(
      { text: "stop, I'll call you back", businessId: BIZ },
      { generate, meter, apiKey: "k", model: "   " }
    );
    expect(no).toEqual({ ok: true, decision: { doNotContact: false, quote: null } });
    expect(generate.mock.calls[1]?.[0]?.model).toBe(DO_NOT_CONTACT_DEFAULT_MODEL);
  });

  it("reads the model from the environment and falls back to the default", async () => {
    process.env.GEMINI_DO_NOT_CONTACT_MODEL = "  env-model  ";
    const generate = vi.fn<typeof geminiGenerateTextDetailed>(async () => ({
      text: '{"do_not_contact": false}',
      usage: null
    }));
    const meter = vi.fn(async () => undefined);
    await classifyDoNotContact(
      { text: "hello", businessId: BIZ },
      { generate, meter, apiKey: "k" }
    );
    expect(generate.mock.calls[0]?.[0]?.model).toBe("env-model");

    delete process.env.GEMINI_DO_NOT_CONTACT_MODEL;
    await classifyDoNotContact(
      { text: "hello", businessId: BIZ },
      { generate, meter, apiKey: "k" }
    );
    expect(generate.mock.calls[1]?.[0]?.model).toBe(DO_NOT_CONTACT_DEFAULT_MODEL);
  });

  it("does not flag when the model fails, and still meters an empty reply", async () => {
    const generate = vi.fn(async () => {
      throw new Error("gemini_http_500");
    });
    const meter = vi.fn(async () => undefined);
    await expect(
      classifyDoNotContact({ text: "stop", businessId: BIZ }, { generate, meter, apiKey: "k", model: "m" })
    ).resolves.toEqual({ ok: false, reason: "model_failed" });
    expect(meter).not.toHaveBeenCalled();

    generate.mockRejectedValueOnce("nope");
    await expect(
      classifyDoNotContact({ text: "stop", businessId: BIZ }, { generate, meter, apiKey: "k", model: "m" })
    ).resolves.toEqual({ ok: false, reason: "model_failed" });

    generate.mockRejectedValueOnce(
      new GeminiEmptyError({ promptTokens: 3, outputTokens: 0 })
    );
    await expect(
      classifyDoNotContact({ text: "stop", businessId: BIZ }, { generate, meter, apiKey: "k", model: "m" })
    ).resolves.toEqual({ ok: false, reason: "model_failed" });
    expect(meter).toHaveBeenCalledWith(
      expect.objectContaining({ surface: "do_not_contact", outputChars: 0 })
    );
  });

  it("uses the default client when no dependencies are injected", async () => {
    process.env.GEMINI_API_KEY = "test-key";
    vi.mocked(geminiGenerateTextDetailed).mockResolvedValue({
      text: '{"do_not_contact": true, "quote": "remove me"}',
      usage: null
    });
    const result = await classifyDoNotContact({ text: "remove me", businessId: BIZ });
    expect(result).toEqual({
      ok: true,
      decision: { doNotContact: true, quote: "remove me" }
    });
    expect(geminiGenerateTextDetailed).toHaveBeenCalled();
    expect(meterGeminiSpendForBusiness).toHaveBeenCalled();
  });
});
