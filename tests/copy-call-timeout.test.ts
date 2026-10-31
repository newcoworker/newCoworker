import { describe, expect, it, vi } from "vitest";
import {
  SCREENSHOT_COPY_CALL_TIMEOUT_MS,
  runBoundedCopyCall,
  screenshotCopyCallBudgetMs
} from "@/lib/email/copy-call-timeout";

/** 150s route ceiling minus the 8s reserve. Matches the private hard stop. */
const HARD_STOP_FROM_START_MS = 142_000;

describe("screenshot copy call timeout", () => {
  it("caps a call at 8s and at the time left before the 142s hard stop", () => {
    const startedAt = 1_000_000;
    expect(screenshotCopyCallBudgetMs(startedAt, startedAt)).toBe(SCREENSHOT_COPY_CALL_TIMEOUT_MS);
    expect(screenshotCopyCallBudgetMs(startedAt, startedAt + 140_000)).toBe(2_000);
    expect(screenshotCopyCallBudgetMs(startedAt, startedAt + HARD_STOP_FROM_START_MS)).toBe(0);
    expect(screenshotCopyCallBudgetMs(startedAt, startedAt + 200_000)).toBe(0);
  });

  it("returns the call result, rethrows its error, and aborts when the budget ends", async () => {
    await expect(runBoundedCopyCall(1_000, async () => "ok")).resolves.toBe("ok");
    await expect(
      runBoundedCopyCall(1_000, async () => {
        throw new Error("disk full");
      })
    ).rejects.toThrow("disk full");
    await expect(
      runBoundedCopyCall(1_000, async () => {
        throw "disk full";
      })
    ).rejects.toThrow("disk full");

    let sawSignal = false;
    await expect(
      runBoundedCopyCall(20, (signal) => {
        sawSignal = signal instanceof AbortSignal;
        return new Promise(() => {});
      })
    ).rejects.toThrow("screenshot copy call timed out");
    expect(sawSignal).toBe(true);

    const started = vi.fn(async () => "nope");
    await expect(runBoundedCopyCall(0, started)).rejects.toThrow("screenshot copy call timed out");
    expect(started).not.toHaveBeenCalled();
  });
});
