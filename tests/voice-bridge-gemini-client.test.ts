import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  GEMINI_DEVELOPER_API_VERSION,
  geminiDeveloperClientOptions
} from "../vps/voice-bridge/src/gemini-client";

const BRIDGE = join(__dirname, "../vps/voice-bridge/src/gemini-telnyx-bridge.ts");

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/[^\n]*/g, "$1");
}

describe("voice-bridge Gemini Developer API version pin", () => {
  it("builds GoogleGenAI options that pin the Developer API to v1beta", () => {
    expect(GEMINI_DEVELOPER_API_VERSION).toBe("v1beta");
    expect(geminiDeveloperClientOptions("test-gemini-key")).toEqual({
      apiKey: "test-gemini-key",
      apiVersion: "v1beta"
    });
  });

  it("passes an empty key through unchanged", () => {
    expect(geminiDeveloperClientOptions("").apiKey).toBe("");
    expect(geminiDeveloperClientOptions("").apiVersion).toBe("v1beta");
  });

  it("constructs the Live client only through the pinned options", () => {
    const src = stripComments(readFileSync(BRIDGE, "utf8"));
    const constructions = src.match(/new GoogleGenAI\(/g) ?? [];
    expect(constructions).toHaveLength(1);
    expect(src).toContain("new GoogleGenAI(geminiDeveloperClientOptions(opts.apiKey))");
    expect(src).not.toMatch(/new GoogleGenAI\(\s*\{/);
    expect(src).toContain("api_version: GEMINI_DEVELOPER_API_VERSION");
  });
});
