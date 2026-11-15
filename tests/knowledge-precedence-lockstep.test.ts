import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The voice bridge image only copies vps/voice-bridge/src, so it cannot
 * import the shared module. The two files stay byte-identical.
 */
describe("knowledge precedence lockstep", () => {
  it("the voice bridge copy matches the shared module", () => {
    const shared = readFileSync("supabase/functions/_shared/knowledge_precedence.ts", "utf8");
    const voice = readFileSync("vps/voice-bridge/src/knowledge-precedence.ts", "utf8");
    expect(voice).toBe(shared);
  });
});
