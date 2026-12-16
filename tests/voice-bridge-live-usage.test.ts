import { describe, expect, it } from "vitest";
import { liveUsageCostProxy, readLiveUsage } from "../vps/voice-bridge/src/live-usage";

describe("voice-bridge readLiveUsage", () => {
  it("returns null when the message carries no usageMetadata", () => {
    expect(readLiveUsage(null)).toBeNull();
    expect(readLiveUsage({})).toBeNull();
    expect(readLiveUsage({ serverContent: {} })).toBeNull();
  });

  it("reads cumulative totals and splits the AUDIO modality from prompt/response details", () => {
    const usage = readLiveUsage({
      usageMetadata: {
        promptTokenCount: 10_000,
        responseTokenCount: 20_000,
        totalTokenCount: 30_000,
        promptTokensDetails: [
          { modality: "AUDIO", tokenCount: 9_000 },
          { modality: "TEXT", tokenCount: 1_000 }
        ],
        responseTokensDetails: [
          { modality: "AUDIO", tokenCount: 19_500 },
          { modality: "TEXT", tokenCount: 500 }
        ]
      }
    });
    expect(usage).toEqual({
      promptTokens: 10_000,
      outputTokens: 20_000,
      promptAudioTokens: 9_000,
      outputAudioTokens: 19_500,
      cachedPromptTokens: 0,
      totalTokens: 30_000
    });
  });

  it("is case-insensitive on the modality label and ignores non-numeric token counts", () => {
    const usage = readLiveUsage({
      usageMetadata: {
        promptTokenCount: 100,
        responseTokenCount: 50,
        totalTokenCount: 150,
        promptTokensDetails: [
          { modality: "audio", tokenCount: 40 },
          { modality: "AUDIO", tokenCount: "oops" },
          { modality: "TEXT", tokenCount: 60 }
        ],
        responseTokensDetails: [{ modality: "Audio", tokenCount: 50 }]
      }
    });
    expect(usage).toEqual({
      promptTokens: 100,
      outputTokens: 50,
      promptAudioTokens: 40,
      outputAudioTokens: 50,
      cachedPromptTokens: 0,
      totalTokens: 150
    });
  });

  it("defaults missing totals and details to 0 (usage present but sparse)", () => {
    const usage = readLiveUsage({ usageMetadata: { promptTokenCount: 12 } });
    expect(usage).toEqual({
      promptTokens: 12,
      outputTokens: 0,
      promptAudioTokens: 0,
      outputAudioTokens: 0,
      cachedPromptTokens: 0,
      totalTokens: 0
    });
  });

  it("reads cachedContentTokenCount and ignores a non-numeric cache count", () => {
    const usage = readLiveUsage({
      usageMetadata: {
        promptTokenCount: 4_000,
        responseTokenCount: 100,
        totalTokenCount: 4_100,
        cachedContentTokenCount: 3_200
      }
    });
    expect(usage?.cachedPromptTokens).toBe(3_200);
    expect(
      readLiveUsage({
        usageMetadata: { promptTokenCount: 10, cachedContentTokenCount: "800" }
      })?.cachedPromptTokens
    ).toBe(0);
  });
});

describe("liveUsageCostProxy", () => {
  it("discounts only the reported cached slice and returns 0 for no usage", () => {
    expect(liveUsageCostProxy(null)).toBe(0);
    expect(
      liveUsageCostProxy({
        promptTokens: 100,
        outputTokens: 10,
        promptAudioTokens: 0,
        outputAudioTokens: 0,
        cachedPromptTokens: 80,
        totalTokens: 110
      })
    ).toBe(20 * 3 + 80 * 0.15 + 10 * 12);
  });
});
