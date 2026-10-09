import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DASHBOARD_CHAT_INLINE_SYNC_MS,
  DASHBOARD_CHAT_TURN_BUDGET_MS,
  raceInlineTurn,
  releaseBackgroundTurnLease,
  settlementForInlineResult
} from "@/lib/dashboard-chat/inline-background";

const BUDGET_REPLY =
  "I couldn't finish that in time. Please send it again and I'll continue from here.";
const ATTACHMENT_FAILURE =
  "I couldn't read that attachment right now, please try again in a moment.";
import { logger } from "@/lib/logger";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

afterEach(() => {
  vi.useRealTimers();
});

describe("dashboard chat inline budget constants", () => {
  it("stops the turn before the 300s function limit and answers before Cloudflare's ~100s", () => {
    expect(DASHBOARD_CHAT_TURN_BUDGET_MS).toBe(240_000);
    expect(DASHBOARD_CHAT_INLINE_SYNC_MS).toBe(45_000);
    expect(DASHBOARD_CHAT_INLINE_SYNC_MS).toBeLessThan(60_000);
    expect(DASHBOARD_CHAT_TURN_BUDGET_MS).toBeLessThan(300_000);
  });
});

describe("settlementForInlineResult", () => {
  it("keeps a successful reply, including its drafts, and captures memory", () => {
    const drafts = [
      {
        kind: "agent" as const,
        name: "Helper",
        instructions: "Help.",
        outputFormat: "markdown" as const
      }
    ];
    expect(
      settlementForInlineResult({ ok: true, content: "Done.", drafts }, false)
    ).toEqual({
      kind: "reply",
      content: "Done.",
      drafts,
      captureMemory: true
    });
  });

  it("stores an honest reply when the turn budget runs out, even on an attachment", () => {
    const missed = settlementForInlineResult(
      { ok: false, error: "model_failed", detail: "budget_exhausted" },
      true
    );
    expect(missed).toEqual({
      kind: "reply",
      content: BUDGET_REPLY,
      drafts: [],
      captureMemory: false
    });
    expect(BUDGET_REPLY).not.toContain("\u2014");
  });

  it("stores the attachment failure instead of handing the turn to the worker", () => {
    expect(
      settlementForInlineResult({ ok: false, error: "model_failed", detail: "gemini_http_500" }, true)
    ).toEqual({
      kind: "reply",
      content: ATTACHMENT_FAILURE,
      drafts: [],
      captureMemory: false
    });
  });

  it("hands a text failure to the worker", () => {
    expect(
      settlementForInlineResult({ ok: false, error: "empty" }, false)
    ).toEqual({ kind: "worker" });
  });
});

describe("raceInlineTurn", () => {
  it("returns ready and cancels the sync timer when the turn finishes first", async () => {
    vi.useFakeTimers();
    const raced = raceInlineTurn(Promise.resolve("hi"), 45_000);
    await vi.advanceTimersByTimeAsync(0);
    await expect(raced).resolves.toEqual({ status: "ready", result: "hi" });
    await vi.advanceTimersByTimeAsync(45_000);
  });

  it("ignores a sync timer that still fires after the turn already won", async () => {
    vi.useFakeTimers();
    const cleared = vi.spyOn(global, "clearTimeout").mockImplementation(() => undefined);
    const raced = raceInlineTurn(Promise.resolve("hi"), 1_000);
    await vi.advanceTimersByTimeAsync(0);
    await expect(raced).resolves.toEqual({ status: "ready", result: "hi" });
    await vi.advanceTimersByTimeAsync(1_000);
    cleared.mockRestore();
  });

  it("returns background when the sync window elapses, and ignores a later result", async () => {
    vi.useFakeTimers();
    let resolveTurn: (value: string) => void = () => undefined;
    const turn = new Promise<string>((resolve) => {
      resolveTurn = resolve;
    });
    const raced = raceInlineTurn(turn, 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(raced).resolves.toEqual({ status: "background" });
    resolveTurn("late");
    await Promise.resolve();
  });

  it("rejects when the turn rejects inside the sync window", async () => {
    vi.useFakeTimers();
    const raced = raceInlineTurn(Promise.reject(new Error("boom")), 45_000);
    await expect(raced).rejects.toThrow("boom");
  });

  it("ignores a rejection that arrives after the window", async () => {
    vi.useFakeTimers();
    let rejectTurn: (err: Error) => void = () => undefined;
    const turn = new Promise<string>((_resolve, reject) => {
      rejectTurn = reject;
    });
    const raced = raceInlineTurn(turn, 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(raced).resolves.toEqual({ status: "background" });
    rejectTurn(new Error("late"));
    await Promise.resolve();
  });

  it("releases a background turn lease, and ignores a missing or stale one", async () => {
    await releaseBackgroundTurnLease(null);
    expect(logger.warn).not.toHaveBeenCalled();

    const release = vi.fn(async () => true);
    await releaseBackgroundTurnLease(release);
    expect(release).toHaveBeenCalledTimes(1);
    expect(logger.warn).not.toHaveBeenCalled();

    await releaseBackgroundTurnLease(async () => false);
    expect(logger.info).toHaveBeenCalledWith(
      "dashboard chat: background turn lease was already released"
    );
    expect(logger.warn).not.toHaveBeenCalled();

    await releaseBackgroundTurnLease(async () => {
      throw new Error("db down");
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "dashboard chat: background turn lease release failed",
      { error: "db down" }
    );

    await releaseBackgroundTurnLease(async () => {
      throw "string blast";
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "dashboard chat: background turn lease release failed",
      { error: "string blast" }
    );
  });

  it("uses the default sync window when none is passed", async () => {
    vi.useFakeTimers();
    let resolveTurn: (value: string) => void = () => undefined;
    const turn = new Promise<string>((resolve) => {
      resolveTurn = resolve;
    });
    const raced = raceInlineTurn(turn);
    await vi.advanceTimersByTimeAsync(DASHBOARD_CHAT_INLINE_SYNC_MS);
    await expect(raced).resolves.toEqual({ status: "background" });
    resolveTurn("late");
  });
});
