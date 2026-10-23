/**
 * AI backup for an outreach opt-out (src/lib/outreach/opt-out.ts).
 *
 * Keywords catch the obvious sentences. This call is only for the rest, and
 * it must fail closed to "not an opt-out" so a model outage still records
 * the reply.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyOutreachOptOut } from "@/lib/outreach/opt-out";

const OPT_OUT_MODEL = "gemini-3.5-flash-lite";
import { geminiGenerateTextDetailed } from "@/lib/gemini-generate-content";

vi.mock("@/lib/gemini-generate-content", () => ({
  geminiGenerateTextDetailed: vi.fn(async () => ({
    text: '{"opt_out": true}',
    usage: { promptTokens: 1, outputTokens: 1 }
  }))
}));

type Generate = typeof geminiGenerateTextDetailed;

const USAGE = { promptTokens: 3, outputTokens: 1 };

const BIZ = "11111111-1111-4111-8111-111111111111";

const saved = {
  google: process.env.GOOGLE_API_KEY,
  gemini: process.env.GEMINI_API_KEY,
  model: process.env.OUTREACH_OPT_OUT_MODEL
};

afterEach(() => {
  if (saved.google === undefined) delete process.env.GOOGLE_API_KEY;
  else process.env.GOOGLE_API_KEY = saved.google;
  if (saved.gemini === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = saved.gemini;
  if (saved.model === undefined) delete process.env.OUTREACH_OPT_OUT_MODEL;
  else process.env.OUTREACH_OPT_OUT_MODEL = saved.model;
});

describe("classifyOutreachOptOut", () => {
  it("does not call the model for an empty reply or when no key is configured", async () => {
    const generate = vi.fn();
    expect(await classifyOutreachOptOut(BIZ, "   ", { apiKey: "k", generate })).toBe(false);
    expect(await classifyOutreachOptOut(BIZ, "please stop", { apiKey: "", generate })).toBe(false);
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
    expect(await classifyOutreachOptOut(BIZ, "please stop", { generate })).toBe(false);
    expect(generate).not.toHaveBeenCalled();
  });

  it("uses the configured key and treats only a strict true as an opt-out", async () => {
    process.env.GOOGLE_API_KEY = "google-key";
    delete process.env.OUTREACH_OPT_OUT_MODEL;
    const generate = vi.fn<Generate>(async () => ({
      text: '{"opt_out": true}',
      usage: USAGE
    }));
    const meter = vi.fn(async () => {});
    expect(
      await classifyOutreachOptOut(BIZ, "Please lose my address", { generate, meter })
    ).toBe(true);
    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: "google-key",
        model: OPT_OUT_MODEL,
        responseMimeType: "application/json"
      })
    );
    expect(meter).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: BIZ, surface: "outreach_opt_out" })
    );

    generate.mockResolvedValueOnce({ text: '{"opt_out": false}', usage: null });
    expect(await classifyOutreachOptOut(BIZ, "not interested", { generate, meter })).toBe(false);
    generate.mockResolvedValueOnce({ text: '{"opt_out": "true"}', usage: null });
    expect(await classifyOutreachOptOut(BIZ, "not interested", { generate, meter })).toBe(false);
    generate.mockResolvedValueOnce({ text: "not json", usage: null });
    expect(await classifyOutreachOptOut(BIZ, "hello", { generate, meter })).toBe(false);
    generate.mockResolvedValueOnce({ text: "{", usage: null });
    expect(await classifyOutreachOptOut(BIZ, "hello", { generate, meter })).toBe(false);
    generate.mockResolvedValueOnce({ text: "{not json}", usage: null });
    expect(await classifyOutreachOptOut(BIZ, "hello", { generate, meter })).toBe(false);
  });

  it("sends only the text above a quoted pitch, and honors a model override", async () => {
    const generate = vi.fn<Generate>(async () => ({
      text: '{"opt_out": false}',
      usage: null
    }));
    const quoted = [
      "Tuesday works.",
      "",
      "On Mon, Jul 27, 2026 at 9:02 AM Brian wrote:",
      "> You can unsubscribe here"
    ].join("\n");
    await classifyOutreachOptOut(BIZ, quoted, {
      apiKey: "k",
      generate,
      model: "gemini-test"
    });
    const userText = generate.mock.calls[0]?.[0].userText ?? "";
    expect(userText).toContain("Tuesday works.");
    expect(userText).not.toContain("unsubscribe");

    delete process.env.GOOGLE_API_KEY;
    process.env.GEMINI_API_KEY = "gemini-key";
    process.env.OUTREACH_OPT_OUT_MODEL = "  gemini-from-env  ";
    await classifyOutreachOptOut(BIZ, "hello", { generate, model: "   " });
    expect(generate.mock.calls.at(-1)?.[0]).toMatchObject({
      apiKey: "gemini-key",
      model: "gemini-from-env"
    });
  });

  it("uses the production generator when none is injected", async () => {
    vi.mocked(geminiGenerateTextDetailed).mockClear();
    process.env.GOOGLE_API_KEY = "google-key";
    const meter = vi.fn(async () => {});
    expect(await classifyOutreachOptOut(BIZ, "please lose my address", { meter })).toBe(true);
    expect(geminiGenerateTextDetailed).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: "google-key",
        model: OPT_OUT_MODEL
      })
    );
  });

  it("returns false when the model or the meter throws", async () => {
    const generate = vi.fn<Generate>(async () => {
      throw new Error("down");
    });
    expect(await classifyOutreachOptOut(BIZ, "hello", { apiKey: "k", generate })).toBe(false);

    const ok = vi.fn<Generate>(async () => ({
      text: '{"opt_out": true}',
      usage: null
    }));
    const meter = vi.fn(async () => {
      throw new Error("meter down");
    });
    expect(await classifyOutreachOptOut(BIZ, "hello", { apiKey: "k", generate: ok, meter })).toBe(
      true
    );
  });
});
