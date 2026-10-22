import { describe, expect, it } from "vitest";
import { withTransientRetry } from "./worker-integration/harness";

/**
 * The local data API drops its database connection mid-query and answers
 * "invalid response was received from the upstream server". That blip
 * failed sms_bonus_texts_remaining on main CI (2026-10-22) and skipped
 * the production deploy. Reads retry. A real error does not.
 */

const UPSTREAM = "An invalid response was received from the upstream server";

describe("withTransientRetry", () => {
  it("retries a transient upstream error and returns the next success", async () => {
    let calls = 0;
    const result = await withTransientRetry("smsBonusRemaining", async () => {
      calls += 1;
      if (calls < 3) return { data: null, error: { message: UPSTREAM } };
      return { data: 7, error: null };
    });
    expect(result.data).toBe(7);
    expect(calls).toBe(3);
  });

  it("does not retry a real database error", async () => {
    let calls = 0;
    await expect(
      withTransientRetry("smsBonusRemaining", async () => {
        calls += 1;
        return { data: null, error: { message: "function does not exist" } };
      })
    ).rejects.toThrow("smsBonusRemaining: function does not exist");
    expect(calls).toBe(1);
  });

  it("gives up after three transient failures", async () => {
    let calls = 0;
    await expect(
      withTransientRetry("countGrants(voice_bonus_grants)", async () => {
        calls += 1;
        return { count: null, error: { message: `prefix ${UPSTREAM}` } };
      })
    ).rejects.toThrow(`countGrants(voice_bonus_grants): prefix ${UPSTREAM}`);
    expect(calls).toBe(3);
  });
});
