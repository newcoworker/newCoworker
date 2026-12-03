import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  awaitSafeHourMargin,
  SAFE_HOUR_MAX_WAIT_MS
} from "./worker-integration/safe-hour-margin";

describe("awaitSafeHourMargin", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits until 5 seconds past the next hour when the clock is 2 minutes out", async () => {
    // 17:58:30 Chicago: 90s to the hour, plus the 5s pad is 95s.
    vi.setSystemTime(new Date("2026-11-23T17:58:30-06:00"));
    let resolved = false;
    const p = awaitSafeHourMargin("America/Chicago").then(() => {
      resolved = true;
    });
    expect(vi.getTimerCount()).toBe(1);
    expect(resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(94_999);
    expect(resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(resolved).toBe(true);
    await p;
    // The wait lands at 18:00:05, not just anywhere past the hour.
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Chicago",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
      hourCycle: "h23"
    }).formatToParts(new Date());
    const get = (type: string) =>
      Number(parts.find((part) => part.type === type)?.value ?? 0);
    expect([get("hour"), get("minute"), get("second")]).toEqual([18, 0, 5]);
  });

  it("returns immediately when the clock is nowhere near the hour", async () => {
    vi.setSystemTime(new Date("2026-11-23T17:30:00-06:00"));
    const p = awaitSafeHourMargin("America/Chicago");
    expect(vi.getTimerCount()).toBe(0);
    await expect(p).resolves.toBeUndefined();
  });

  it("honors an explicit margin: 17:57:30 waits with margin 5, not with the default 2", async () => {
    vi.setSystemTime(new Date("2026-11-23T17:57:30-06:00"));
    const defaultMargin = awaitSafeHourMargin("America/Chicago");
    expect(vi.getTimerCount()).toBe(0);
    await expect(defaultMargin).resolves.toBeUndefined();
    let resolved = false;
    const wideMargin = awaitSafeHourMargin("America/Chicago", 5).then(() => {
      resolved = true;
    });
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(154_999);
    expect(resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(resolved).toBe(true);
    await wideMargin;
  });

  it("the longest default wait plus a 60s run budget fits inside the locked-gate itest timeout", () => {
    // Round 16 item 3: the locked-gate itest gives itself a 240_000 ms
    // timeout, so the longest default wait (margin 2: 125_000 ms) plus a
    // 60s run budget must fit inside it.
    expect(SAFE_HOUR_MAX_WAIT_MS()).toBe(125_000);
    expect(SAFE_HOUR_MAX_WAIT_MS() + 60_000).toBeLessThanOrEqual(240_000);
  });
});
