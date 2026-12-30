import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GEMINI_PRICES_PER_1M } from "@/lib/billing/ai-spend-meter";
import {
  canonicalGeminiPriceId,
  classifyThinkingProbe,
  deprecatedGeminiModel,
  evaluateListedModels,
  extractGeminiProbeErrorMessage,
  findNewerCandidates,
  formatEvalReport,
  highestInOutPair,
  parsePublishedGeminiPrices,
  predecessorPriceFor,
  recommendAllPins,
  recommendForPin,
  reportHasAdopt,
  reportHasWait,
  resolveCandidatePrice,
  tablePriceFor,
  type CandidateProbe,
  type GeminiPrice
} from "@/lib/gemini-model-eval";
import { GEMINI_MODEL_PINS, type GeminiModelPin } from "@/lib/gemini-model-pins";

function textPrices(): Record<string, GeminiPrice> {
  const out: Record<string, GeminiPrice> = {};
  for (const [k, v] of Object.entries(GEMINI_PRICES_PER_1M)) {
    out[k] = { in: v.in, out: v.out };
  }
  return out;
}

function okProbe(model: string, listed = true): CandidateProbe {
  return {
    model,
    listed,
    generateContent: { ok: true, status: 200 },
    openAiCompat: { ok: true, status: 200 },
    thinkingMinimal: "rejected",
    thinkingLow: "supported"
  };
}

const PRICES = textPrices();

function fakePin(
  over: Partial<GeminiModelPin> & Pick<GeminiModelPin, "id" | "defaultModel" | "family">
): GeminiModelPin {
  return {
    workers: ["test"],
    envVar: null,
    acceptsFamilies: [over.family],
    needsOpenAiCompat: false,
    autoAdopt: true,
    sources: [],
    ...over
  };
}

describe("classifyThinkingProbe", () => {
  it("maps 2xx, thinking 400s, and other failures", () => {
    expect(classifyThinkingProbe(200, "")).toBe("supported");
    expect(classifyThinkingProbe(204, "ok")).toBe("supported");
    expect(
      classifyThinkingProbe(400, 'Thinking level MINIMAL is not supported for this model')
    ).toBe("rejected");
    expect(classifyThinkingProbe(404, "not found")).toBe("unknown");
    expect(classifyThinkingProbe(500, "boom")).toBe("unknown");
  });
});

describe("extractGeminiProbeErrorMessage", () => {
  it("saves Google's message from generateContent and OpenAI-compat failures", () => {
    expect(
      extractGeminiProbeErrorMessage(
        404,
        JSON.stringify({
          error: {
            code: 404,
            message: "models/gemini-4-argon is not found for API version v1beta",
            status: "NOT_FOUND"
          }
        })
      )
    ).toBe("models/gemini-4-argon is not found for API version v1beta");
    expect(
      extractGeminiProbeErrorMessage(
        400,
        JSON.stringify({ error: { message: "Thinking level MINIMAL is not supported" } })
      )
    ).toBe("Thinking level MINIMAL is not supported");
    expect(extractGeminiProbeErrorMessage(400, JSON.stringify({ error: "bad request" }))).toBe(
      "bad request"
    );
    expect(extractGeminiProbeErrorMessage(500, JSON.stringify({ message: "backend error" }))).toBe(
      "backend error"
    );
  });

  it("keeps plain-text failures and ignores success or empty bodies", () => {
    expect(extractGeminiProbeErrorMessage(503, "  Service\n unavailable  ")).toBe(
      "Service unavailable"
    );
    expect(extractGeminiProbeErrorMessage(200, JSON.stringify({ error: { message: "no" } }))).toBeUndefined();
    expect(extractGeminiProbeErrorMessage(500, "   ")).toBeUndefined();
    expect(extractGeminiProbeErrorMessage(500, JSON.stringify({ error: {} }))).toBe(
      '{"error":{}}'
    );
    expect(extractGeminiProbeErrorMessage(500, "<html><body>Proxy error</body></html>")).toBe(
      "Proxy error"
    );
    expect(extractGeminiProbeErrorMessage(500, "<html><body></body></html>")).toBeUndefined();
    expect(extractGeminiProbeErrorMessage(500, "x".repeat(1001))).toHaveLength(1000);
  });
});

describe("tablePriceFor / predecessorPriceFor", () => {
  it("returns null for unknown table keys instead of the meter default", () => {
    expect(tablePriceFor("gemini-9.9-flash", PRICES)).toBeNull();
    expect(tablePriceFor("gemini-3.7-flash", PRICES)).toEqual({ in: 1.5, out: 7.5 });
    expect(
      tablePriceFor("gemini-helium", { "gemini-4-helium": { in: 1.5, out: 7.5 } })
    ).toEqual({ in: 1.5, out: 7.5 });
  });

  it("inherits the newest older same-family pin price", () => {
    expect(predecessorPriceFor("gemini-3.9-flash", GEMINI_MODEL_PINS, PRICES)).toEqual({
      in: 1.5,
      out: 7.5
    });
    expect(predecessorPriceFor("gemini-3.8-flash-lite", GEMINI_MODEL_PINS, PRICES)).toEqual({
      in: 0.3,
      out: 2.5
    });
    expect(predecessorPriceFor("not-a-model", GEMINI_MODEL_PINS, PRICES)).toBeNull();
    expect(predecessorPriceFor("gemini-3.8-flash", GEMINI_MODEL_PINS, PRICES)).toBeNull();
  });

  it("skips live pins and unpriced defaults when inheriting", () => {
    const pins: GeminiModelPin[] = [
      fakePin({ id: "live", defaultModel: "gemini-live-audio", family: "live" }),
      fakePin({
        id: "unpriced",
        defaultModel: "gemini-3.0-flash",
        family: "flagship",
        acceptsFamilies: ["flagship"]
      })
    ];
    expect(predecessorPriceFor("gemini-3.8-flash", pins, PRICES)).toBeNull();
  });
});

describe("parsePublishedGeminiPrices / highestInOutPair", () => {
  it("returns null when there is no rising pair", () => {
    expect(highestInOutPair([])).toBeNull();
    expect(highestInOutPair([9])).toBeNull();
    expect(highestInOutPair([5, 3])).toBeNull();
  });

  it("keeps the pricier adjacent pair (standard vs intro)", () => {
    expect(highestInOutPair([0.75, 3.75, 1.5, 7.5])).toEqual({ in: 1.5, out: 7.5 });
    expect(highestInOutPair([0.3, 2.5])).toEqual({ in: 0.3, out: 2.5 });
    expect(highestInOutPair([1.5, 7.5, 1.5, 7.5])).toEqual({ in: 1.5, out: 7.5 });
  });

  it("parses model ids out of a pricing-page snippet and skips unstable ids", () => {
    const text = `
      gemini-3.7-flash input $0.75 output $3.75 then standard $1.50 $7.50
      gemini-3.8-flash-preview $0.10 $0.40
      gemini-3.8-flash-cyber $9 $9
      gemini-exp-1206 $1 $2
      gemini-3.8-flash-latest $1 $2
      gemini-3.5-flash-lite $0.30 $2.50
      gemini-3.5-flash-lite also listed cheaper $0.10 $0.40
    `;
    const parsed = parsePublishedGeminiPrices(text);
    expect(parsed["gemini-3.7-flash"]).toEqual({ in: 1.5, out: 7.5 });
    expect(parsed["gemini-3.5-flash-lite"]).toEqual({ in: 0.3, out: 2.5 });
    expect(parsed["gemini-3.8-flash-preview"]).toBeUndefined();
    expect(parsed["gemini-3.8-flash-cyber"]).toBeUndefined();
    expect(parsed["gemini-exp-1206"]).toBeUndefined();
    expect(parsed["gemini-3.8-flash-latest"]).toBeUndefined();
  });

  it("skips a model id with no dollar amounts nearby", () => {
    expect(parsePublishedGeminiPrices("gemini-3.9-flash has no prices here")).toEqual({});
  });

  it("reads Standard Input/Output rows from Google's pricing HTML and ignores grounding $14", () => {
    const html = `
      <h2 id="gemini-3.8-flash-preview">Preview</h2>
      <table><tr><td>Input price</td><td>$0.10</td></tr><tr><td>Output price</td><td>$0.40</td></tr></table>
      <h2 id="gemini-3.8-flash" data-text="Gemini 3.8 Flash">Gemini 3.8 Flash</h2>
      <em><code>gemini-3.8-flash</code></em>
      <section><h3 id="standard">Standard</h3><table>
        <tr><td>Input price</td><td>$0.75 through December 31, 2026.<br>$1.50 starting January 1, 2027.</td></tr>
        <tr><td>Output price (including thinking tokens)</td><td>$3.75 through December 31, 2026.<br>$7.50 starting January 1, 2027.</td></tr>
        <tr><td>Context caching price</td><td>$0.15<br>$1.00 / 1,000,000 tokens per hour</td></tr>
        <tr><td>Grounding with Google Search</td><td>then $14 per 1,000 requests.</td></tr>
      </table></section>
      <section><h3 id="batch">Batch</h3><table>
        <tr><td>Input price</td><td>$0.375</td></tr>
        <tr><td>Output price</td><td>$1.875</td></tr>
      </table></section>
      <h2 id="gemini-3.7-flash">Gemini 3.7 Flash</h2>
      <table>
        <tr><td>Input price</td><td>$1.50</td></tr>
        <tr><td>Output price</td><td>$7.50</td></tr>
      </table>
    `;
    const parsed = parsePublishedGeminiPrices(html);
    expect(parsed["gemini-3.8-flash"]).toEqual({ in: 1.5, out: 7.5 });
    expect(parsed["gemini-3.7-flash"]).toEqual({ in: 1.5, out: 7.5 });
    expect(parsed["gemini-3.8-flash-preview"]).toBeUndefined();
  });

  it("skips an HTML section that has no usable Standard input/output pair", () => {
    const html = `
      <h2 id="gemini-9.9-flash">Nine</h2>
      <p>no table</p>
      <h2 id="gemini-9.8-flash">Inverted</h2>
      <table>
        <tr><td>Input price</td><td>$9</td></tr>
        <tr><td>Output price</td><td>$1</td></tr>
      </table>
      <h2 id="gemini-9.7-flash">Input only</h2>
      <table>
        <tr><td>Input price</td><td>$1.50</td></tr>
      </table>
      <h2 id="gemini-9.6-flash">Output only</h2>
      <table>
        <tr><td>Output price</td><td>$7.50</td></tr>
      </table>
    `;
    expect(parsePublishedGeminiPrices(html)).toEqual({});
  });

  it("still reads a Standard row when the table omits </tr>", () => {
    const html = `
      <h2 id="gemini-3.9-flash">Three nine</h2>
      Input price $0.40 $0.80
      Output price $2 $4
      <h3>Batch</h3>
      Input price $0.10
      Output price $0.20
    `;
    expect(parsePublishedGeminiPrices(html)["gemini-3.9-flash"]).toEqual({ in: 0.8, out: 4 });
  });

  it("reads the Standard tab even when Priority markup comes first and rows are long", () => {
    const padding = "x".repeat(700);
    const html = `
      <h2 data-text="Gemini Hydrogen" id="gemini-4-hydrogen">Gemini Hydrogen</h2>
      <div role="tab">Priority</div>
      <table>
        <tr><td>Input price</td><td>$2.70</td></tr>
        <tr><td>Output price</td><td>$13.50</td></tr>
        <tr><td>Context caching price</td><td>$0.135</td></tr>
        <tr><td>Grounding with Google Search</td><td>then $14 per 1,000 requests</td></tr>
      </table>
      <div role="tab">Standard</div>
      <table>
        <tr><td>Input price</td><td data-padding="${padding}">Free of charge</td><td>$1.50</td></tr>
        <tr><td>Output price (including thinking tokens)</td><td data-padding="${padding}">Free of charge</td><td>$7.50</td></tr>
        <tr><td>Context caching price</td><td>$0.075</td></tr>
        <tr><td>Grounding with Google Search</td><td>then $14 per 1,000 requests</td></tr>
      </table>
      <div role="tab">Batch</div>
      <table>
        <tr><td>Input price</td><td>$0.75</td></tr>
        <tr><td>Output price</td><td>$3.75</td></tr>
      </table>
      <h2 id="gemini-helium">Gemini Helium</h2>
      <div role="tab">Standard</div>
      <table>
        <tr><td>Input price</td><td>Free of charge</td><td>$1.50</td></tr>
        <tr><td>Output price (including thinking tokens)</td><td>Free of charge</td><td>$7.50</td></tr>
      </table>
    `;
    const parsed = parsePublishedGeminiPrices(html);
    expect(parsed["gemini-4-hydrogen"]).toEqual({ in: 1.5, out: 7.5 });
    expect(parsed["gemini-helium"]).toEqual({ in: 1.5, out: 7.5 });
    expect(parsed["gemini-4-helium"]).toEqual({ in: 1.5, out: 7.5 });
  });

  it("skips a Standard tab label when the Standard panel comes after the tab list", () => {
    const html = `
      <h2 id="gemini-4-carbon">Gemini Carbon</h2>
      <div role="tab">Standard</div><div role="tab">Batch</div><div role="tab">Priority</div>
      <h3 id="standard-panel">Standard</h3>
      <table>
        <tr><td>Input price</td><td>$4.00</td></tr>
        <tr><td>Output price</td><td>$20.00</td></tr>
      </table>
      <h3 id="batch-panel">Batch</h3>
      <table>
        <tr><td>Input price</td><td>$2.00</td></tr>
        <tr><td>Output price</td><td>$10.00</td></tr>
      </table>
      <h2 id="gemini-4-neon">Gemini Neon</h2>
      <h3 id="standard-neon">Standard</h3>
      <table><tr><td>Input price</td><td>$3.00</td></tr></table>
      <h3 id="priority-neon">Priority</h3>
      <table>
        <tr><td>Input price</td><td>$5.40</td></tr>
        <tr><td>Output price</td><td>$27.00</td></tr>
      </table>
      <h2 id="gemini-4-xenon">Gemini Xenon</h2>
      <h3 id="standard-xenon">Standard</h3>
      <table><tr><td>Input price</td><td>$1.00</td></tr></table>
    `;
    const parsed = parsePublishedGeminiPrices(html);
    expect(parsed["gemini-4-carbon"]).toEqual({ in: 4, out: 20 });
    expect(parsed["gemini-4-neon"]).toBeUndefined();
    expect(parsed["gemini-4-xenon"]).toBeUndefined();
  });

  it("parses the unversioned helium id from compact pricing text and aliases it", () => {
    const parsed = parsePublishedGeminiPrices(
      "gemini-helium input $1.50 output $7.50 gemini-4-hydrogen input $1.50 output $7.50"
    );
    expect(parsed["gemini-helium"]).toEqual({ in: 1.5, out: 7.5 });
    expect(parsed["gemini-4-helium"]).toEqual({ in: 1.5, out: 7.5 });
    expect(parsed["gemini-4-hydrogen"]).toEqual({ in: 1.5, out: 7.5 });
  });

  it("skips HTML Standard rows that name Input/Output but have no dollar amounts", () => {
    const html = `
      <h2 id="gemini-9.4-flash"><h2 id="gemini-9.3-flash">Free</h2>
      <table>
        <tr><td>Input price</td><td>Free of charge</td></tr>
        <tr><td>Output price</td><td>Free of charge</td></tr>
      </table>
    `;
    expect(parsePublishedGeminiPrices(html)).toEqual({});
  });
});

describe("resolveCandidatePrice", () => {
  it("prefers cli, then table, then docs, then predecessor", () => {
    expect(
      resolveCandidatePrice("gemini-3.7-flash", GEMINI_MODEL_PINS, PRICES, {}, { in: 9, out: 9 })
    ).toEqual({ price: { in: 9, out: 9 }, source: "cli" });
    expect(resolveCandidatePrice("gemini-3.8-flash", GEMINI_MODEL_PINS, PRICES)).toEqual({
      price: { in: 1.5, out: 7.5 },
      source: "table"
    });
    expect(
      resolveCandidatePrice("models/gemini-9.9-flash", GEMINI_MODEL_PINS, PRICES, {
        "gemini-9.9-flash": { in: 2, out: 8 }
      })
    ).toEqual({ price: { in: 2, out: 8 }, source: "docs" });
    expect(resolveCandidatePrice("gemini-3.9-flash", GEMINI_MODEL_PINS, PRICES)).toEqual({
      price: { in: 1.5, out: 7.5 },
      source: "predecessor"
    });
    expect(resolveCandidatePrice("gemini-9-embedding", GEMINI_MODEL_PINS, PRICES)).toEqual({
      price: null,
      source: "unknown"
    });
  });

  it("maps the gemini-4-helium alias to gemini-helium table and docs prices", () => {
    expect(canonicalGeminiPriceId("models/gemini-4-helium")).toBe("gemini-helium");
    expect(canonicalGeminiPriceId("gemini-4-hydrogen")).toBe("gemini-4-hydrogen");
    expect(PRICES["gemini-helium"]).toEqual({ in: 1.5, out: 7.5 });
    expect(PRICES["gemini-4-helium"]).toEqual({ in: 1.5, out: 7.5 });
    expect(PRICES["gemini-4-hydrogen"]).toEqual({ in: 1.5, out: 7.5 });
    expect(
      resolveCandidatePrice("gemini-4-helium", GEMINI_MODEL_PINS, {}, {
        "gemini-helium": { in: 1.5, out: 7.5 }
      })
    ).toEqual({ price: { in: 1.5, out: 7.5 }, source: "docs" });
    expect(
      resolveCandidatePrice("gemini-4-helium", GEMINI_MODEL_PINS, {
        "gemini-helium": { in: 1.5, out: 7.5 }
      })
    ).toEqual({ price: { in: 1.5, out: 7.5 }, source: "table" });
  });

  it("ignores a docs intro promo that undercuts the post-intro predecessor", () => {
    expect(
      resolveCandidatePrice("gemini-3.9-flash", GEMINI_MODEL_PINS, PRICES, {
        "gemini-3.9-flash": { in: 0.75, out: 3.75 }
      })
    ).toEqual({ price: { in: 1.5, out: 7.5 }, source: "predecessor" });
  });
});

describe("recommendForPin", () => {
  const ctx = {
    probe: okProbe("gemini-3.9-flash"),
    candidatePrice: { in: 1.5, out: 7.5 } as GeminiPrice,
    pinPrice: { in: 1.5, out: 7.5 } as GeminiPrice
  };

  it("waits on a live-family successor and skips a text Flash on the live pin", () => {
    const rec = recommendForPin(pinByIdRequired("gemini-live"), "gemini-5-live", ctx);
    expect(rec.verdict).toBe("wait");
    expect(recommendForPin(pinByIdRequired("gemini-live"), "gemini-live-1", ctx).verdict).toBe(
      "already"
    );
    expect(recommendForPin(pinByIdRequired("gemini-live"), "gemini-3.8-live", ctx).verdict).toBe(
      "skip"
    );
    expect(recommendForPin(pinByIdRequired("gemini-live"), "gemini-4-live", ctx).verdict).toBe(
      "skip"
    );
    expect(
      recommendForPin(pinByIdRequired("gemini-live"), "gemini-live-duplex-1", ctx).verdict
    ).toBe("skip");
    // Same numeric version as the GA pin: extended-thinking is a different
    // product (async tools), not a newer voice. Issue #1879.
    expect(
      recommendForPin(pinByIdRequired("gemini-live"), "gemini-3.8-live-extended-thinking", ctx)
        .verdict
    ).toBe("skip");
    expect(
      recommendForPin(pinByIdRequired("gemini-live"), "gemini-3.1-flash-native-audio", ctx).verdict
    ).toBe("skip");
    expect(recommendForPin(pinByIdRequired("gemini-live"), "gemini-3.8-flash", ctx).verdict).toBe(
      "skip"
    );
    expect(recommendForPin(pinByIdRequired("gemini-live"), "gemini-3.1-flash-lite", ctx).verdict).toBe(
      "skip"
    );
    expect(
      recommendForPin(pinByIdRequired("gemini-live"), "gemini-3.0-flash-native-audio", ctx).verdict
    ).toBe("skip");
  });

  it("waits when a GA live id replaces a same-version preview pin", () => {
    const preview = fakePin({
      id: "live-preview",
      defaultModel: "gemini-2.5-flash-live-preview",
      family: "live",
      acceptsFamilies: ["live"],
      autoAdopt: false
    });
    expect(recommendForPin(preview, "gemini-2.5-flash-live", ctx).verdict).toBe("wait");
    expect(recommendForPin(preview, "gemini-2.0-flash-live", ctx).verdict).toBe("skip");
  });

  it("does not wait on a same-version live id when the pin is already GA", () => {
    const gaLive = fakePin({
      id: "live-ga",
      defaultModel: "gemini-3.1-flash-native-audio",
      family: "live",
      acceptsFamilies: ["live"],
      autoAdopt: false
    });
    expect(recommendForPin(gaLive, "gemini-3.1-flash-live", ctx).verdict).toBe("skip");
    expect(recommendForPin(gaLive, "gemini-3.2-flash-native-audio", ctx).verdict).toBe("wait");
  });

  it("skips unparseable, unstable, and family-mismatched candidates", () => {
    expect(recommendForPin(pinByIdRequired("sms-chat"), "not-gemini", ctx).verdict).toBe("skip");
    expect(
      recommendForPin(pinByIdRequired("sms-chat"), "gemini-3.8-flash-preview", ctx).verdict
    ).toBe("skip");
    expect(recommendForPin(pinByIdRequired("sms-chat"), "gemini-3.9-flash", ctx).verdict).toBe(
      "skip"
    );
  });

  it("returns already when the pin is already on the candidate", () => {
    expect(
      recommendForPin(pinByIdRequired("voice-task"), "gemini-3.8-flash", ctx).verdict
    ).toBe("already");
  });

  it("skips a candidate that is not newer", () => {
    expect(
      recommendForPin(pinByIdRequired("voice-task"), "gemini-3.6-flash", ctx).verdict
    ).toBe("skip");
    const majorOnly = fakePin({
      id: "major-only",
      defaultModel: "gemini-3-flash",
      family: "flagship",
      acceptsFamilies: ["flagship"]
    });
    const rec = recommendForPin(majorOnly, "gemini-2-flash", ctx);
    expect(rec.verdict).toBe("skip");
    expect(rec.reasons[0]).toContain("(3 vs candidate 2)");
  });

  it("skips generateContent failures and OpenAI-compat failures on router pins", () => {
    const genFail = {
      ...ctx,
      probe: { ...okProbe("gemini-3.9-flash"), generateContent: { ok: false, status: 404 } }
    };
    expect(recommendForPin(pinByIdRequired("voice-task"), "gemini-3.9-flash", genFail).verdict).toBe(
      "skip"
    );
    const oaiFail = {
      ...ctx,
      probe: { ...okProbe("gemini-3.9-flash"), openAiCompat: { ok: false, status: 404 } }
    };
    expect(recommendForPin(pinByIdRequired("voice-task"), "gemini-3.9-flash", oaiFail).verdict).toBe(
      "skip"
    );
    expect(recommendForPin(pinByIdRequired("aiflow-compile"), "gemini-3.9-flash", oaiFail).verdict).toBe(
      "adopt"
    );
  });

  it("waits when price is unknown and skips when the candidate costs more", () => {
    expect(
      recommendForPin(pinByIdRequired("voice-task"), "gemini-3.9-flash", {
        ...ctx,
        candidatePrice: null
      }).verdict
    ).toBe("wait");
    expect(
      recommendForPin(pinByIdRequired("webchat"), "gemini-3.9-flash", {
        ...ctx,
        pinPrice: { in: 0.1, out: 0.4 }
      }).verdict
    ).toBe("skip");
  });

  it("waits when both thinking levels are rejected", () => {
    expect(
      recommendForPin(pinByIdRequired("voice-task"), "gemini-3.9-flash", {
        ...ctx,
        probe: {
          ...okProbe("gemini-3.9-flash"),
          thinkingMinimal: "rejected",
          thinkingLow: "rejected"
        }
      }).verdict
    ).toBe("wait");
  });

  it("adopts a same-price flagship successor and notes a missing list entry", () => {
    const rec = recommendForPin(pinByIdRequired("voice-task"), "gemini-3.9-flash", {
      ...ctx,
      probe: { ...okProbe("gemini-3.9-flash", false), thinkingMinimal: "rejected" }
    });
    expect(rec.verdict).toBe("adopt");
    expect(rec.reasons.some((r) => r.includes("OpenAI-compat"))).toBe(true);
    expect(rec.reasons.some((r) => r.includes("minimal"))).toBe(true);
    expect(rec.reasons.some((r) => r.includes("models.list"))).toBe(true);
  });

  it("adopts without the optional notes when list+thinking are clean and no router", () => {
    const rec = recommendForPin(pinByIdRequired("aiflow-compile"), "gemini-3.9-flash", {
      ...ctx,
      probe: { ...okProbe("gemini-3.9-flash"), thinkingMinimal: "supported" }
    });
    expect(rec.verdict).toBe("adopt");
    expect(rec.reasons.some((r) => r.includes("OpenAI-compat"))).toBe(false);
    expect(rec.reasons.some((r) => r.includes("minimal"))).toBe(false);
    expect(rec.reasons.some((r) => r.includes("models.list"))).toBe(false);
  });

  it("throws when a non-live pin default is unparseable", () => {
    const bad = fakePin({
      id: "broken",
      defaultModel: "not-a-model",
      family: "flagship",
      acceptsFamilies: ["flagship"]
    });
    expect(() => recommendForPin(bad, "gemini-3.9-flash", ctx)).toThrow(/unparseable default/);
  });
});

describe("deprecated Gemini models", () => {
  it("records Argon's deprecation date and Google replacements", () => {
    expect(deprecatedGeminiModel("models/gemini-4-argon")).toEqual({
      id: "gemini-4-argon",
      deprecatedOn: "2026-12-15",
      replacements: ["gemini-4-carbon", "gemini-4-neon"]
    });
    expect(deprecatedGeminiModel("gemini-4-carbon")).toBeNull();
  });
  it("does not surface gemini-4-argon as a candidate and reports its replacements", () => {
    expect(
      findNewerCandidates(["gemini-4-argon", "gemini-4-neon"], GEMINI_MODEL_PINS, PRICES)
    ).toEqual(["gemini-4-neon"]);
    const report = evaluateListedModels({
      listedIds: ["gemini-4-argon"],
      pins: GEMINI_MODEL_PINS,
      probes: {},
      prices: PRICES,
      generatedAt: "t"
    });
    expect(report.newerThanPins).toEqual([]);
    expect(formatEvalReport(report)).toContain(
      "Deprecated listed model: gemini-4-argon (deprecated 2026-12-15; Google replacements: gemini-4-carbon, gemini-4-neon)."
    );
  });

  it("skips gemini-4-argon on every pin even if a caller probes it", () => {
    const rec = recommendForPin(pinByIdRequired("voice-task"), "gemini-4-argon", {
      probe: okProbe("gemini-4-argon"),
      candidatePrice: { in: 1.5, out: 7.5 },
      pinPrice: { in: 1.5, out: 7.5 }
    });
    expect(rec.verdict).toBe("skip");
    expect(rec.reasons.join(" ")).toContain("Deprecated 2026-12-15");
    expect(rec.reasons.join(" ")).toContain("gemini-4-carbon");
    expect(rec.reasons.join(" ")).toContain("gemini-4-neon");
  });
});

describe("findNewerCandidates / evaluateListedModels", () => {
  it("ignores unstable, pro, other, already-pinned, and not-newer ids", () => {
    expect(
      findNewerCandidates(
        [
          "models/gemini-3.8-flash",
          "gemini-3.5-flash-lite",
          "gemini-3.8-flash-preview",
          "gemini-3.1-pro",
          "gemini-3-embedding",
          "gpt-4",
          "gemini-3.9-flash",
          "gemini-3.9-flash"
        ],
        GEMINI_MODEL_PINS
      )
    ).toEqual(["gemini-3.9-flash"]);
  });

  it("keeps a newer GA live id for human review and drops the pinned id", () => {
    expect(
      findNewerCandidates(
        [
          "gemini-5-live",
          "gemini-live-1",
          "gemini-4-live",
          "gemini-3.8-live",
          "gemini-3.8-live-extended-thinking",
          "gemini-live-duplex-1",
          "gemini-3.1-flash-native-audio",
          "gemini-3.5-live-translate-preview",
          "gemini-2.5-flash-native-audio-preview-09-2025"
        ],
        GEMINI_MODEL_PINS,
        PRICES
      )
    ).toEqual(["gemini-5-live"]);
  });

  it("drops transcribe and translate Live SKUs as unstable, not wait candidates", () => {
    // Issue #1847: gemini-3.5-transcribe-live is family live but the wrong
    // product (speech-to-text), same lesson as live-translate-preview.
    expect(
      findNewerCandidates(
        [
          "gemini-3.5-transcribe-live",
          "gemini-3.5-live-translate",
          "gemini-live-duplex-1",
          "gemini-5-live"
        ],
        GEMINI_MODEL_PINS,
        PRICES
      )
    ).toEqual(["gemini-5-live"]);
  });

  it("surfaces a cheap-pin successor that is newer than webchat but older than the mid pins", () => {
    expect(
      findNewerCandidates(
        ["gemini-2.5-flash-lite", "gemini-2.6-flash-lite", "gemini-3.5-flash-lite"],
        GEMINI_MODEL_PINS
      )
    ).toEqual(["gemini-2.6-flash-lite"]);
  });

  it("still keeps a cheap successor when the meter table has no row for it", () => {
    expect(findNewerCandidates(["gemini-2.6-flash-lite"], GEMINI_MODEL_PINS, PRICES)).toEqual([
      "gemini-2.6-flash-lite"
    ]);
  });

  it("does not prune an unpriced id on an inferred predecessor rate", () => {
    // Newer than webchat only, absent from the meter table. A predecessor
    // guess (flagship $1.50/$7.50) would look worse than webchat and drop
    // it before the docs page can score wait/adopt.
    expect(findNewerCandidates(["gemini-2.7-flash"], GEMINI_MODEL_PINS, PRICES)).toEqual([
      "gemini-2.7-flash"
    ]);
  });

  it("does not treat older-than-pin text ids as newer just because webchat is on 2.5", () => {
    // Issue #1808: 3.1-flash-lite / 3.5-flash / 3.6-flash were listed as
    // "newer than our pins" because webchat accepts mid+flagship and is
    // still on 2.5-flash-lite. They are older or cost more than every pin
    // that would actually take them.
    expect(
      findNewerCandidates(
        [
          "gemini-3.1-flash-lite",
          "gemini-3.5-flash",
          "gemini-3.6-flash",
          "gemini-3.9-flash"
        ],
        GEMINI_MODEL_PINS,
        PRICES
      )
    ).toEqual(["gemini-3.9-flash"]);
  });

  it("does not open a wait/adopt report for the issue #1808 skip-only ids", () => {
    const report = evaluateListedModels({
      listedIds: [
        "gemini-3.1-flash-lite",
        "gemini-3.5-flash",
        "gemini-3.6-flash",
        "gemini-2.5-flash-lite",
        "gemini-3.5-flash-lite",
        "gemini-3.8-flash"
      ],
      pins: GEMINI_MODEL_PINS,
      probes: {
        "gemini-3.1-flash-lite": okProbe("gemini-3.1-flash-lite"),
        "gemini-3.5-flash": okProbe("gemini-3.5-flash"),
        "gemini-3.6-flash": okProbe("gemini-3.6-flash")
      },
      prices: PRICES,
      generatedAt: "2026-09-07T19:00:39.968Z"
    });
    expect(report.newerThanPins).toEqual([]);
    expect(report.evaluations).toEqual([]);
    expect(reportHasAdopt(report)).toBe(false);
    expect(reportHasWait(report)).toBe(false);
  });

  it("discovers a newer listed flagship without being told the id up front", () => {
    const report = evaluateListedModels({
      listedIds: [
        "gemini-2.5-flash-lite",
        "gemini-3.5-flash-lite",
        "gemini-3.8-flash",
        "models/gemini-3.9-flash"
      ],
      pins: GEMINI_MODEL_PINS,
      probes: { "gemini-3.9-flash": okProbe("gemini-3.9-flash") },
      prices: PRICES,
      generatedAt: "2026-09-03T00:00:00.000Z"
    });
    expect(report.newerThanPins).toEqual(["gemini-3.9-flash"]);
    expect(report.listedCount).toBe(4);
    const flagship = report.evaluations[0].recommendations.filter((r) => r.verdict === "adopt");
    expect(flagship.map((r) => r.pinId).sort()).toEqual(
      ["aiflow-compile", "agent-run", "blog-text", "dashboard-chat", "voice-task"].sort()
    );
    expect(
      report.evaluations[0].recommendations.find((r) => r.pinId === "sms-chat")?.verdict
    ).toBe("skip");
    expect(
      report.evaluations[0].recommendations.find((r) => r.pinId === "webchat")?.verdict
    ).toBe("skip");
    expect(reportHasAdopt(report)).toBe(true);
    expect(reportHasWait(report)).toBe(false);
    expect(
      report.evaluations[0].recommendations.find((r) => r.pinId === "gemini-live")?.verdict
    ).toBe("skip");
  });

  it("synthesizes a failed probe and still reports when Google lists a newer id we did not probe", () => {
    const report = evaluateListedModels({
      listedIds: ["gemini-3.9-flash"],
      pins: GEMINI_MODEL_PINS,
      probes: {},
      prices: PRICES,
      generatedAt: "t"
    });
    expect(report.evaluations[0].probe.generateContent.status).toBe(0);
    expect(report.evaluations[0].recommendations.every((r) => r.verdict !== "adopt")).toBe(true);
    expect(formatEvalReport(report)).toContain("generateContent=fail/0");
  });

  it("returns an empty evaluation when nothing listed is newer", () => {
    const report = evaluateListedModels({
      listedIds: ["gemini-3.8-flash", "gemini-3.5-flash-lite"],
      pins: GEMINI_MODEL_PINS,
      probes: {},
      prices: PRICES,
      generatedAt: "t"
    });
    expect(report.evaluations).toEqual([]);
    expect(formatEvalReport(report)).toContain("No candidates evaluated.");
    expect(reportHasAdopt(report)).toBe(false);
    expect(reportHasWait(report)).toBe(false);
  });
});

describe("Gemini 4 named models", () => {
  it("lists gemini-4-neon as a newer candidate and drops its preview id", () => {
    expect(
      findNewerCandidates(
        ["gemini-3.8-flash", "gemini-4-neon", "gemini-4-neon-preview"],
        GEMINI_MODEL_PINS,
        PRICES
      )
    ).toEqual(["gemini-4-neon"]);
  });

  it("skips gemini-4-neon on a flagship pin because it costs more, never adopts", () => {
    const rec = recommendForPin(pinByIdRequired("voice-task"), "gemini-4-neon", {
      probe: okProbe("gemini-4-neon"),
      candidatePrice: { in: 3, out: 15 },
      pinPrice: { in: 1.5, out: 7.5 }
    });
    expect(rec.verdict).toBe("skip");
    expect(rec.reasons.join(" ")).toContain("Costs more");
  });

  it("keeps mid, cheap, live, and image pins on skip for gemini-4-neon", () => {
    const ctx = {
      probe: okProbe("gemini-4-neon"),
      candidatePrice: { in: 3, out: 15 } as GeminiPrice,
      pinPrice: { in: 1.5, out: 7.5 } as GeminiPrice
    };
    expect(recommendForPin(pinByIdRequired("sms-chat"), "gemini-4-neon", ctx).verdict).toBe(
      "skip"
    );
    expect(recommendForPin(pinByIdRequired("webchat"), "gemini-4-neon", ctx).verdict).toBe(
      "skip"
    );
    expect(recommendForPin(pinByIdRequired("gemini-live"), "gemini-4-neon", ctx).verdict).toBe(
      "skip"
    );
    expect(recommendForPin(pinByIdRequired("images"), "gemini-4-neon", ctx).verdict).toBe("skip");
  });

  it("waits on a flagship pin for gemini-4-neon with no table row and no published price, never adopts", () => {
    expect(predecessorPriceFor("gemini-4-neon", GEMINI_MODEL_PINS, PRICES)).toBeNull();
    expect(resolveCandidatePrice("gemini-4-neon", GEMINI_MODEL_PINS, PRICES, {})).toEqual({
      price: null,
      source: "unknown"
    });
    const report = evaluateListedModels({
      listedIds: ["gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-4-neon"],
      pins: GEMINI_MODEL_PINS,
      probes: { "gemini-4-neon": okProbe("gemini-4-neon") },
      prices: PRICES,
      generatedAt: "t"
    });
    expect(report.evaluations).toHaveLength(1);
    expect(report.evaluations[0].price).toBeNull();
    expect(report.evaluations[0].priceSource).toBe("unknown");
    const flagship = report.evaluations[0].recommendations.find((r) => r.pinId === "voice-task");
    expect(flagship?.verdict).toBe("wait");
    expect(flagship?.reasons.join(" ")).toContain("No post-intro list price on file");
    expect(reportHasAdopt(report)).toBe(false);
  });

  it("does not let named gemini-4 models inherit a Flash predecessor price", () => {
    for (const name of ["neon", "hydrogen", "carbon", "argon", "xenon"]) {
      expect(predecessorPriceFor(`gemini-4-${name}`, GEMINI_MODEL_PINS, PRICES)).toBeNull();
    }
  });

  it("still lets a later gemini-4-flash inherit the newest older Flash pin price", () => {
    expect(predecessorPriceFor("gemini-4-flash", GEMINI_MODEL_PINS, PRICES)).toEqual({
      in: 1.5,
      out: 7.5
    });
  });

  it("shows gemini-4-neon in the report body as a newer candidate with a skip eval", () => {
    const report = evaluateListedModels({
      listedIds: ["gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-4-neon"],
      pins: GEMINI_MODEL_PINS,
      probes: { "gemini-4-neon": okProbe("gemini-4-neon") },
      prices: PRICES,
      published: { "gemini-4-neon": { in: 3, out: 15 } },
      generatedAt: "t"
    });
    expect(report.newerThanPins).toEqual(["gemini-4-neon"]);
    expect(report.evaluations).toHaveLength(1);
    expect(report.evaluations[0].price).toEqual({ in: 3, out: 15 });
    expect(report.evaluations[0].priceSource).toBe("docs");
    const flagship = report.evaluations[0].recommendations.find((r) => r.pinId === "voice-task");
    expect(flagship?.verdict).toBe("skip");
    expect(flagship?.reasons.join(" ")).toContain("Costs more");
    expect(report.evaluations[0].recommendations.some((r) => r.verdict === "adopt")).toBe(false);
    expect(reportHasAdopt(report)).toBe(false);
    expect(formatEvalReport(report)).toContain("## gemini-4-neon");
    expect(formatEvalReport(report)).toContain("### skip");
  });
});

describe("formatEvalReport", () => {
  it("renders adopt/wait/skip/already groups and an unknown price", () => {
    const report = evaluateListedModels({
      listedIds: ["gemini-3.9-flash"],
      pins: GEMINI_MODEL_PINS,
      probes: { "gemini-3.9-flash": okProbe("gemini-3.9-flash") },
      prices: PRICES,
      generatedAt: "t"
    });
    const text = formatEvalReport(report);
    expect(text).toContain("## gemini-3.9-flash");
    expect(text).toContain("### adopt");
    expect(text).toContain("### skip");
    expect(text).not.toContain("### wait");
  });

  it("renders wait for a live-family successor, not for a text Flash", () => {
    const report = evaluateListedModels({
      listedIds: ["gemini-5-live"],
      pins: GEMINI_MODEL_PINS,
      probes: { "gemini-5-live": okProbe("gemini-5-live") },
      prices: PRICES,
      generatedAt: "t"
    });
    const text = formatEvalReport(report);
    expect(text).toContain("## gemini-5-live");
    expect(text).toContain("### wait");
    expect(text).not.toContain("### adopt");
    expect(reportHasWait(report)).toBe(true);
    expect(reportHasAdopt(report)).toBe(false);
  });

  it("prints Google's failed-probe messages, not only HTTP statuses", () => {
    const probe: CandidateProbe = {
      ...okProbe("gemini-3.9-flash"),
      generateContent: {
        ok: false,
        status: 404,
        errorMessage: "models/gemini-3.9-flash is not found"
      },
      openAiCompat: { ok: false, status: 404, errorMessage: "model not found" },
      thinkingMinimal: "unknown",
      thinkingLow: "unknown",
      thinkingMinimalError: "minimal probe failed",
      thinkingLowError: "low probe failed"
    };
    const report = evaluateListedModels({
      listedIds: ["gemini-3.9-flash"],
      pins: GEMINI_MODEL_PINS,
      probes: { "gemini-3.9-flash": probe },
      prices: PRICES,
      generatedAt: "t"
    });
    const text = formatEvalReport(report);
    expect(text).toContain("generateContent error: models/gemini-3.9-flash is not found");
    expect(text).toContain("openai error: model not found");
    expect(text).toContain("thinking.minimal error: minimal probe failed");
    expect(text).toContain("thinking.low error: low probe failed");
    expect(text).toContain("generateContent failed HTTP 404: models/gemini-3.9-flash is not found");
  });

  it("prints price unknown when the candidate has no rate", () => {
    const report = evaluateListedModels({
      listedIds: ["gemini-9.9-flash"],
      pins: [
        fakePin({
          id: "flag",
          defaultModel: "gemini-9.0-flash",
          family: "flagship",
          acceptsFamilies: ["flagship"]
        })
      ],
      probes: { "gemini-9.9-flash": okProbe("gemini-9.9-flash") },
      prices: {},
      generatedAt: "t"
    });
    expect(formatEvalReport(report)).toContain("price: unknown");
    expect(reportHasWait(report)).toBe(true);
  });
});

describe("recommendAllPins", () => {
  it("prices each pin from its own default, so webchat does not inherit flagship rates", () => {
    const rows = recommendAllPins(GEMINI_MODEL_PINS, "gemini-3.9-flash", {
      probe: okProbe("gemini-3.9-flash"),
      candidatePrice: { in: 1.5, out: 7.5 },
      prices: PRICES
    });
    expect(rows.find((r) => r.pinId === "webchat")?.verdict).toBe("skip");
    expect(rows.find((r) => r.pinId === "voice-task")?.verdict).toBe("adopt");
  });
});

describe("debug/gemini-model-eval.ts", () => {
  it("never takes a --model flag; Google's models.list is the only candidate source", () => {
    const src = readFileSync(join(__dirname, "../debug/gemini-model-eval.ts"), "utf8");
    expect(src).not.toMatch(/argValue\(\s*["']--model["']\s*\)/);
    expect(src).not.toMatch(/process\.argv\.includes\(["']--model["']\)/);
    expect(src).toContain("listGeminiModels");
    expect(src).toContain("findNewerCandidates(listed, GEMINI_MODEL_PINS, textPrices())");
    expect(src).toContain("extractGeminiProbeErrorMessage");
    expect(src).toContain("https://aistudio.google.com/docs/pricing");
  });
});

function pinByIdRequired(id: string): GeminiModelPin {
  const pin = GEMINI_MODEL_PINS.find((p) => p.id === id);
  if (!pin) throw new Error(`missing pin ${id}`);
  return pin;
}
