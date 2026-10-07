import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  THINKING_BUDGET_BY_LEVEL,
  geminiModelMajor,
  geminiTextGenerationConfig,
  geminiUsesThinkingLevel,
  thinkingLevelForBudget,
  type GeminiThinkingLevel
} from "../supabase/functions/_shared/gemini_thinking";

const LEVELS: GeminiThinkingLevel[] = ["minimal", "low", "medium", "high"];

/** Fields Google says upcoming Gemini models will reject. */
function expectNoLegacyGeminiFields(config: Record<string, unknown>) {
  expect(config).not.toHaveProperty("temperature");
  expect(config).not.toHaveProperty("topP");
  expect(config).not.toHaveProperty("topK");
  expect(config).not.toHaveProperty("top_p");
  expect(config).not.toHaveProperty("top_k");
  const thinking = config.thinkingConfig as Record<string, unknown> | undefined;
  expect(thinking ?? {}).not.toHaveProperty("thinkingBudget");
  expect(thinking ?? {}).not.toHaveProperty("thinking_budget");
  expect(JSON.stringify(config)).not.toMatch(/thinkingBudget|thinking_budget|"topP"|"topK"|"top_p"|"top_k"/);
}

describe("geminiModelMajor / geminiUsesThinkingLevel", () => {
  it("treats Gemini 3 and newer as thinkingLevel models", () => {
    expect(geminiModelMajor("gemini-3.8-flash")).toBe(3);
    expect(geminiModelMajor("models/gemini-3.5-flash-lite")).toBe(3);
    expect(geminiModelMajor("  gemini-2.5-flash-lite")).toBe(2);
    expect(geminiModelMajor("gemini-2.0-flash")).toBe(2);
    expect(geminiModelMajor("gemini-flash-preview")).toBeNull();
    expect(geminiModelMajor("qwen3:4b-instruct")).toBeNull();
    expect(geminiUsesThinkingLevel("gemini-3.8-flash")).toBe(true);
    expect(geminiUsesThinkingLevel("gemini-3.1-flash-lite-image")).toBe(true);
    expect(geminiUsesThinkingLevel("gemini-2.5-flash-lite")).toBe(false);
    expect(geminiUsesThinkingLevel("not-a-model")).toBe(false);
    expect(geminiModelMajor(`gemini-${"9".repeat(400)}`)).toBeNull();
  });
});

describe("thinkingLevelForBudget", () => {
  it("follows the cookbook migration table and round-trips each level", () => {
    expect(thinkingLevelForBudget(0)).toBe("minimal");
    expect(thinkingLevelForBudget(1024)).toBe("low");
    expect(thinkingLevelForBudget(4096)).toBe("medium");
    expect(thinkingLevelForBudget(8192)).toBe("medium");
    expect(thinkingLevelForBudget(24576)).toBe("high");
    expect(thinkingLevelForBudget(-1)).toBe("high");
    expect(thinkingLevelForBudget(Number.NaN)).toBeNull();
    expect(thinkingLevelForBudget("1024" as unknown as number)).toBeNull();
    for (const level of LEVELS) {
      expect(thinkingLevelForBudget(THINKING_BUDGET_BY_LEVEL[level])).toBe(level);
    }
  });
});

describe("geminiTextGenerationConfig", () => {
  it("sends thinkingLevel and no legacy sampling fields for a 3.x model", () => {
    const config = geminiTextGenerationConfig({
      model: "gemini-3.8-flash",
      maxOutputTokens: 1500,
      responseMimeType: "application/json",
      temperature: 0,
      thinkingLevel: "minimal"
    });
    expectNoLegacyGeminiFields(config);
    expect(config).toEqual({
      maxOutputTokens: 1500,
      responseMimeType: "application/json",
      thinkingConfig: { thinkingLevel: "minimal" }
    });
  });

  it("maps a raw thinkingBudget to a level on Gemini 3 and does not send the number", () => {
    const config = geminiTextGenerationConfig({
      model: "gemini-3.5-flash-lite",
      thinkingBudget: 1024,
      temperature: 0.2,
      maxOutputTokens: 300
    });
    expectNoLegacyGeminiFields(config);
    expect(config.thinkingConfig).toEqual({ thinkingLevel: "low" });
  });

  it("sends a mapped thinkingBudget and keeps temperature on Gemini 2.5", () => {
    const config = geminiTextGenerationConfig({
      model: "gemini-2.5-flash-lite",
      temperature: 0.3,
      maxOutputTokens: 1500,
      thinkingLevel: "minimal"
    });
    expect(config).toEqual({
      maxOutputTokens: 1500,
      temperature: 0.3,
      thinkingConfig: { thinkingBudget: 0 }
    });
    expect(config).not.toHaveProperty("topP");
    expect(config).not.toHaveProperty("topK");
    expect(JSON.stringify(config)).not.toContain("thinkingLevel");
  });

  it("keeps a caller-supplied budget number on 2.5 when no level was named", () => {
    const config = geminiTextGenerationConfig({
      model: "gemini-2.5-flash",
      thinkingBudget: 512,
      temperature: null
    });
    expect(config).toEqual({ thinkingConfig: { thinkingBudget: 512 } });
  });

  it("defaults temperature to 0.2 for an unversioned id and omits thinking when unset", () => {
    expect(geminiTextGenerationConfig({ model: "m", maxOutputTokens: 1500 })).toEqual({
      maxOutputTokens: 1500,
      temperature: 0.2
    });
  });

  it("ignores an unknown level and a non-finite budget", () => {
    const unknown = geminiTextGenerationConfig({
      model: "gemini-3.5-flash-lite",
      thinkingLevel: "turbo" as unknown as GeminiThinkingLevel,
      thinkingBudget: 1024,
      maxOutputTokens: 100
    });
    expect(unknown.thinkingConfig).toEqual({ thinkingLevel: "low" });
    const nan = geminiTextGenerationConfig({
      model: "gemini-2.5-flash",
      thinkingBudget: Number.NaN,
      temperature: null
    });
    expect(nan).toEqual({});
  });

  it("prefers an explicit level over a raw budget", () => {
    const config = geminiTextGenerationConfig({
      model: "gemini-3.7-flash",
      thinkingLevel: "high",
      thinkingBudget: 0
    });
    expect(config.thinkingConfig).toEqual({ thinkingLevel: "high" });
  });
});

describe("production Gemini builders use the helper", () => {
  it("the AiFlow worker builds its JSON generationConfig through the helper", () => {
    const src = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");
    const start = src.indexOf("async function geminiJsonForPrompt");
    const end = src.indexOf("async function extractFields");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const fn = src.slice(start, end);
    expect(fn).toContain("geminiTextGenerationConfig");
    expect(fn).not.toMatch(/generationConfig:\s*\{/);
    expect(fn).not.toMatch(/thinkingBudget\s*:/);
  });

  it("the llm-router strips legacy sampling fields before forwarding Gemini 3", () => {
    const src = readFileSync("vps/llm-router/src/index.js", "utf8");
    expect(src).toContain("sanitizeGeminiOpenAiBody");
  });
});
