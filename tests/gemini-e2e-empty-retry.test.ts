import { describe, expect, it } from "vitest";
import { shouldRetryEmptyGeminiCompletion } from "./e2e/gemini";

/**
 * The chat-path empty retry in tests/e2e/gemini.ts. A stuck model with
 * no text and no tool call is retried once. MALFORMED_FUNCTION_CALL is
 * the model trying to invoke a tool the request did not declare, and
 * retrying that draw asks for prose instead of surfacing the finish
 * reason. A parsed function call with empty text is the tool call.
 */
const EMPTY = {
  text: "",
  functionCallCount: 0,
  finishReason: "STOP" as string | null,
  emptyRetryLeft: 1,
  attempt: 1,
  maxAttempts: 5
};

describe("shouldRetryEmptyGeminiCompletion", () => {
  it("retries a genuinely empty chat completion once", () => {
    expect(shouldRetryEmptyGeminiCompletion(EMPTY)).toBe(true); // pragma: allowlist secret
  });

  it("retries when the candidate omitted finishReason", () => {
    expect(shouldRetryEmptyGeminiCompletion({ ...EMPTY, finishReason: null })).toBe(true); // pragma: allowlist secret
  });

  it("does not retry MALFORMED_FUNCTION_CALL as an empty text draw", () => {
    expect(
      shouldRetryEmptyGeminiCompletion({ ...EMPTY, finishReason: "MALFORMED_FUNCTION_CALL" })
    ).toBe(false);
  });

  it("does not retry when the model returned a function call and no text", () => {
    expect(shouldRetryEmptyGeminiCompletion({ ...EMPTY, functionCallCount: 1 })).toBe(false);
  });

  it("does not retry MALFORMED_FUNCTION_CALL that still parsed a function call", () => {
    expect(
      shouldRetryEmptyGeminiCompletion({
        ...EMPTY,
        functionCallCount: 1,
        finishReason: "MALFORMED_FUNCTION_CALL"
      })
    ).toBe(false);
  });

  it("does not retry when text is present", () => {
    expect(shouldRetryEmptyGeminiCompletion({ ...EMPTY, text: "ok" })).toBe(false);
  });

  it("does not retry after the one empty retry is spent", () => {
    expect(shouldRetryEmptyGeminiCompletion({ ...EMPTY, emptyRetryLeft: 0 })).toBe(false);
  });

  it("does not retry on the last attempt", () => {
    expect(shouldRetryEmptyGeminiCompletion({ ...EMPTY, attempt: 5 })).toBe(false);
  });
});
