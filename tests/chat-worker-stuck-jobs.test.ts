import { describe, expect, it } from "vitest";
import {
  STUCK_JOB_CHECK_INTERVAL_MS,
  STUCK_JOB_REPEAT_MS,
  STUCK_JOB_THRESHOLD_MS,
  createStuckJobWarner,
  shouldRunWebchatStuckCheck,
  stuckJobCutoffMs
} from "../vps/chat-worker/stuck-jobs.mjs";

/**
 * The stuck check runs at the end of drain(). A warning means a job stayed
 * 'queued' past the threshold even though its own queue's claim loop had a
 * pass at it (stuckJobCutoffMs watermark), and -- for webchat -- the tenant
 * is not on the gemini reply engine that claim_webchat_job deliberately
 * skips (shouldRunWebchatStuckCheck). The warner is the pure decision
 * half: warn once per stuck episode, suppress repeats for the same oldest
 * job, warn again when a different job becomes the stuck oldest, and
 * reset when the queue drains.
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

  it("does not count a job that arrived after its queue's last claim attempt", () => {
    // Dashboard loop's last claim attempt at T0, then a long webchat turn:
    // a dashboard job arriving at T0+10s is 170s old at the end-of-drain
    // check but was never claimable, so the cutoff excludes it.
    const cutoff = stuckJobCutoffMs(T0 + 180_000, STUCK_JOB_THRESHOLD_MS, T0);
    expect(cutoff).toBe(T0);
    expect(T0 + 10_000).toBeGreaterThan(cutoff);
    // Once the next dashboard pass attempts a claim and still leaves it
    // queued, the same job counts: the cutoff advances past its arrival
    // (bounded by the age threshold).
    const nextCutoff = stuckJobCutoffMs(
      T0 + 240_000,
      STUCK_JOB_THRESHOLD_MS,
      T0 + 190_000
    );
    expect(nextCutoff).toBe(T0 + 120_000);
    expect(T0 + 10_000).toBeLessThan(nextCutoff);
  });

  it("still counts jobs when the claim loop keeps attempting and failing", () => {
    // Wedged claim loop: attempts keep landing every drain (each returning
    // null / erroring), so the cutoff is the plain age threshold and a job
    // queued since T0+10s warns once it is past the threshold. This is
    // also the drain-error path: checkStuckJobs runs after a failed drain,
    // and the failed attempts have stamped the watermark.
    const cutoff = stuckJobCutoffMs(
      T0 + 180_000,
      STUCK_JOB_THRESHOLD_MS,
      T0 + 175_000
    );
    expect(cutoff).toBe(T0 + 60_000);
    expect(T0 + 10_000).toBeLessThan(cutoff);
  });

  it("falls back to the age threshold with no claim attempt recorded", () => {
    // Worker just started, or drain keeps failing before the loops: no
    // watermark yet, so age alone decides and a wedged-from-the-start
    // claim path still warns.
    for (const attempt of [0, null, undefined]) {
      expect(stuckJobCutoffMs(T0, STUCK_JOB_THRESHOLD_MS, attempt)).toBe(
        T0 - STUCK_JOB_THRESHOLD_MS
      );
    }
  });

  it("honors custom threshold and repeat windows", () => {
    const warner = createStuckJobWarner({ thresholdMs: 5_000, repeatMs: 20_000 });
    const snapshot = { count: 1, oldestCreatedAtMs: T0 - 6_000 };
    expect(warner.check("webchat", snapshot, T0)).toMatchObject({ thresholdMs: 5_000 });
    expect(warner.check("webchat", snapshot, T0 + 19_999)).toBeNull();
    expect(warner.check("webchat", snapshot, T0 + 20_000)).not.toBeNull();
  });
});

describe("shouldRunWebchatStuckCheck", () => {
  it("skips tenants on the gemini reply engine claim_webchat_job never claims", () => {
    expect(shouldRunWebchatStuckCheck("gemini")).toBe(false);
  });

  it("checks vps tenants and defaults to checking on missing settings", () => {
    expect(shouldRunWebchatStuckCheck("vps")).toBe(true);
    // No chat_widget_settings row, or the lookup errored: the worker
    // passes null/undefined and the check still runs, matching the claim
    // RPC's 'vps' default.
    expect(shouldRunWebchatStuckCheck(null)).toBe(true);
    expect(shouldRunWebchatStuckCheck(undefined)).toBe(true);
    expect(shouldRunWebchatStuckCheck("")).toBe(true);
  });
});
