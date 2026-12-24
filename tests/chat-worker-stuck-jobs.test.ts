import { describe, expect, it } from "vitest";
import {
  STUCK_JOB_CHECK_INTERVAL_MS,
  STUCK_JOB_REPEAT_MS,
  STUCK_JOB_THRESHOLD_MS,
  createStuckJobWarner
} from "../vps/chat-worker/stuck-jobs.mjs";

/**
 * The stuck check runs at the end of drain(), after both claim loops, so a
 * warning means a job stayed 'queued' past the threshold even though the
 * worker had its pass at claiming it. The warner is the pure decision half:
 * warn once per stuck episode, suppress repeats for the same oldest job,
 * warn again when a different job becomes the stuck oldest, and reset when
 * the queue drains.
 */

const T0 = 1_800_000_000_000;

describe("createStuckJobWarner", () => {
  it("warns with count, oldest age and threshold once past about 2 minutes", () => {
    expect(STUCK_JOB_THRESHOLD_MS).toBe(120_000);
    const warner = createStuckJobWarner();
    const warning = warner.check(
      "webchat",
      { count: 3, oldestCreatedAtMs: T0 - 150_000 },
      T0
    );
    expect(warning).toEqual({
      queue: "webchat",
      count: 3,
      oldestAgeMs: 150_000,
      thresholdMs: 120_000
    });
  });

  it("stays silent at or under the threshold, and for an empty queue", () => {
    const warner = createStuckJobWarner();
    expect(
      warner.check("webchat", { count: 1, oldestCreatedAtMs: T0 - 120_000 }, T0)
    ).toBeNull();
    expect(
      warner.check("webchat", { count: 1, oldestCreatedAtMs: T0 - 30_000 }, T0)
    ).toBeNull();
    expect(warner.check("webchat", { count: 0, oldestCreatedAtMs: null }, T0)).toBeNull();
    expect(warner.check("webchat", {}, T0)).toBeNull();
    // Clock skew (oldest created_at in the future) is not stuck.
    expect(
      warner.check("webchat", { count: 1, oldestCreatedAtMs: T0 + 60_000 }, T0)
    ).toBeNull();
  });

  it("does not repeat the same warning every poll", () => {
    const warner = createStuckJobWarner();
    const snapshot = { count: 1, oldestCreatedAtMs: T0 - 150_000 };
    expect(warner.check("webchat", snapshot, T0)).not.toBeNull();
    // Sweep polls every 30s, the check runs at most once a minute: neither
    // cadence may re-warn for the same oldest job inside the repeat window.
    expect(warner.check("webchat", snapshot, T0 + 30_000)).toBeNull();
    expect(warner.check("webchat", snapshot, T0 + STUCK_JOB_CHECK_INTERVAL_MS)).toBeNull();
    expect(warner.check("webchat", snapshot, T0 + STUCK_JOB_REPEAT_MS - 1)).toBeNull();
    // Still stuck after the repeat window: warn again so a long wedge stays
    // visible without spamming.
    expect(warner.check("webchat", snapshot, T0 + STUCK_JOB_REPEAT_MS)).toMatchObject({
      queue: "webchat",
      count: 1,
      oldestAgeMs: 150_000 + STUCK_JOB_REPEAT_MS
    });
  });

  it("warns immediately when a different job becomes the stuck oldest", () => {
    const warner = createStuckJobWarner();
    expect(
      warner.check("webchat", { count: 2, oldestCreatedAtMs: T0 - 300_000 }, T0)
    ).not.toBeNull();
    // The first oldest finally claimed; the next job is also past threshold.
    expect(
      warner.check("webchat", { count: 1, oldestCreatedAtMs: T0 - 200_000 }, T0 + 60_000)
    ).toMatchObject({ count: 1, oldestAgeMs: 260_000 });
  });

  it("resets when the queue drains so the next episode warns promptly", () => {
    const warner = createStuckJobWarner();
    const snapshot = { count: 1, oldestCreatedAtMs: T0 - 150_000 };
    expect(warner.check("webchat", snapshot, T0)).not.toBeNull();
    expect(warner.check("webchat", { count: 0, oldestCreatedAtMs: null }, T0 + 60_000)).toBeNull();
    // Same oldest timestamp seen again after a drain (e.g. re-queued): not
    // suppressed by the earlier episode's repeat window.
    expect(warner.check("webchat", snapshot, T0 + 120_000)).not.toBeNull();
  });

  it("tracks the webchat and dashboard queues separately", () => {
    const warner = createStuckJobWarner();
    const snapshot = { count: 1, oldestCreatedAtMs: T0 - 150_000 };
    expect(warner.check("webchat", snapshot, T0)).not.toBeNull();
    expect(warner.check("dashboard", snapshot, T0)).toMatchObject({ queue: "dashboard" });
    expect(warner.check("webchat", snapshot, T0 + 60_000)).toBeNull();
    expect(warner.check("dashboard", snapshot, T0 + 60_000)).toBeNull();
  });

  it("honors custom threshold and repeat windows", () => {
    const warner = createStuckJobWarner({ thresholdMs: 5_000, repeatMs: 20_000 });
    const snapshot = { count: 1, oldestCreatedAtMs: T0 - 6_000 };
    expect(warner.check("webchat", snapshot, T0)).toMatchObject({ thresholdMs: 5_000 });
    expect(warner.check("webchat", snapshot, T0 + 19_999)).toBeNull();
    expect(warner.check("webchat", snapshot, T0 + 20_000)).not.toBeNull();
  });
});
