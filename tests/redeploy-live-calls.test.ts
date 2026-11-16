/**
 * Live-call drain for `scripts/redeploy-deploy-client.ts`.
 *
 * A full client redeploy force-recreates Rowboat, the voice bridge, the chat
 * worker and render, which hangs up on any caller mid-sentence. Before each
 * box the script now polls `voice_active_sessions` until no call is live,
 * bounded by a timeout. On timeout the box is skipped, never redeployed.
 *
 * These tests pin that contract: the poll waits while calls are live, stops
 * at the bounded timeout, fails closed when the check itself cannot run, and
 * never treats a leaked (stale) row as a live call. The drain check is a
 * read-only Supabase query, so a dry run can report live-call state without
 * changing anything.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  REDEPLOY_DRAIN_POLL_INTERVAL_MS,
  REDEPLOY_DRAIN_TIMEOUT_SECS_DEFAULT,
  describeDrainTimeout,
  formatLiveCallState,
  readLiveCallState,
  waitForLiveCallsToEnd,
  type LiveCallState
} from "../scripts/lib/redeploy-live-calls";
import { parseTenantVpsRedeployArgs } from "../scripts/lib/redeploy-tenant-vps";

const USAGE = "Usage: tsx scripts/redeploy-deploy-client.ts [--ref main]\n";

type SessionRow = {
  call_control_id: string;
  ended_at: string | null;
  last_seen_at: string | null;
  media_started_at: string | null;
};

function session(ageMs: number, id: string): SessionRow {
  const stamp = new Date(Date.now() - ageMs).toISOString();
  return {
    call_control_id: id,
    ended_at: null,
    last_seen_at: stamp,
    media_started_at: stamp
  };
}

function sessionsQuery(
  rows: SessionRow[] | null,
  error: { message: string } | null = null
) {
  const chain = {
    from: vi.fn(),
    select: vi.fn(),
    eq: vi.fn(),
    is: vi.fn().mockResolvedValue({ data: rows, error })
  };
  chain.from.mockReturnValue(chain);
  chain.select.mockReturnValue(chain);
  chain.eq.mockReturnValue(chain);
  return chain;
}

function state(live: number, stale = 0): LiveCallState {
  return {
    live,
    stale,
    liveCallControlIds: Array.from({ length: live }, (_, i) => `call-${i}`)
  };
}

describe("waitForLiveCallsToEnd", () => {
  it("drains immediately when no call is live, without sleeping", async () => {
    const slept: number[] = [];
    const checks: string[] = [];
    const result = await waitForLiveCallsToEnd("biz-1", {
      timeoutMs: 10_000,
      pollIntervalMs: 1_000,
      checkLive: async (businessId) => {
        checks.push(businessId);
        return state(0);
      },
      sleep: async (ms) => {
        slept.push(ms);
      }
    });
    expect(result).toEqual({
      drained: true,
      timedOut: false,
      checkFailed: false,
      live: 0,
      stale: 0,
      liveAtStart: 0,
      waitedMs: 0
    });
    expect(checks).toEqual(["biz-1"]);
    expect(slept).toEqual([]);
  });

  it("polls while calls are live and drains when the last one ends", async () => {
    const slept: number[] = [];
    const queue = [state(2), state(1), state(0)];
    const result = await waitForLiveCallsToEnd("biz-1", {
      timeoutMs: 10_000,
      pollIntervalMs: 1_000,
      checkLive: async () => queue.shift() ?? state(0),
      sleep: async (ms) => {
        slept.push(ms);
      }
    });
    expect(result.drained).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(result.live).toBe(0);
    expect(result.liveAtStart).toBe(2);
    expect(result.waitedMs).toBe(2_000);
    expect(slept).toEqual([1_000, 1_000]);
  });

  it("times out bounded: it never waits past the timeout and reports the calls still live", async () => {
    const slept: number[] = [];
    const result = await waitForLiveCallsToEnd("biz-1", {
      timeoutMs: 5_000,
      pollIntervalMs: 1_000,
      checkLive: async () => state(2),
      sleep: async (ms) => {
        slept.push(ms);
      }
    });
    expect(result.drained).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.checkFailed).toBe(false);
    expect(result.live).toBe(2);
    expect(result.waitedMs).toBe(5_000);
    expect(slept.reduce((a, b) => a + b, 0)).toBe(5_000);
  });

  it("with a zero timeout it checks once and never waits", async () => {
    const slept: number[] = [];
    let checks = 0;
    const result = await waitForLiveCallsToEnd("biz-1", {
      timeoutMs: 0,
      pollIntervalMs: 1_000,
      checkLive: async () => {
        checks += 1;
        return state(1);
      },
      sleep: async (ms) => {
        slept.push(ms);
      }
    });
    expect(result).toEqual({
      drained: false,
      timedOut: true,
      checkFailed: false,
      live: 1,
      stale: 0,
      liveAtStart: 1,
      waitedMs: 0
    });
    expect(checks).toBe(1);
    expect(slept).toEqual([]);
  });

  it("fails closed when the live-call check cannot run: no waiting, no drain", async () => {
    const slept: number[] = [];
    const result = await waitForLiveCallsToEnd("biz-1", {
      timeoutMs: 10_000,
      pollIntervalMs: 1_000,
      checkLive: async () => null,
      sleep: async (ms) => {
        slept.push(ms);
      }
    });
    expect(result).toEqual({
      drained: false,
      timedOut: false,
      checkFailed: true,
      live: 0,
      stale: 0,
      liveAtStart: 0,
      waitedMs: 0
    });
    expect(slept).toEqual([]);
  });

  it("does not wait on leaked rows: stale sessions never block a drain", async () => {
    const slept: number[] = [];
    const result = await waitForLiveCallsToEnd("biz-1", {
      timeoutMs: 10_000,
      pollIntervalMs: 1_000,
      checkLive: async () => state(0, 3),
      sleep: async (ms) => {
        slept.push(ms);
      }
    });
    expect(result.drained).toBe(true);
    expect(result.stale).toBe(3);
    expect(slept).toEqual([]);
  });

  it("the default poll interval matches the bridge heartbeat cadence", () => {
    expect(REDEPLOY_DRAIN_POLL_INTERVAL_MS).toBe(15_000);
  });
});

describe("readLiveCallState", () => {
  it("counts live calls from voice_active_sessions and ignores leaked rows", async () => {
    const chain = sessionsQuery([
      session(0, "call-live"),
      session(15_000, "call-live-2"),
      session(3 * 60 * 60 * 1000, "leaked")
    ]);
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(chain as never);
    const result = await readLiveCallState("biz-1");
    expect(result).toEqual({
      live: 2,
      stale: 1,
      liveCallControlIds: ["call-live", "call-live-2"]
    });
    expect(chain.from).toHaveBeenCalledWith("voice_active_sessions");
    expect(chain.select).toHaveBeenCalledWith(
      "call_control_id, ended_at, last_seen_at, media_started_at"
    );
    expect(chain.eq).toHaveBeenCalledWith("business_id", "biz-1");
    expect(chain.is).toHaveBeenCalledWith("ended_at", null);
  });

  it("returns null when the query errors, so the caller fails closed", async () => {
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(
      sessionsQuery(null, { message: "db down" }) as never
    );
    await expect(readLiveCallState("biz-1")).resolves.toBeNull();
  });

  it("returns null when the client cannot be created", async () => {
    vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("no env"));
    await expect(readLiveCallState("biz-1")).resolves.toBeNull();
  });
});

describe("formatLiveCallState", () => {
  it("prints live and stale counts", () => {
    expect(formatLiveCallState(state(2, 1))).toBe("live=2 stale=1");
    expect(formatLiveCallState(state(0))).toBe("live=0 stale=0");
  });

  it("says plainly when the state could not be read", () => {
    expect(formatLiveCallState(null)).toBe(
      "live=unknown (could not read voice_active_sessions; a real run would skip this box)"
    );
  });

  it("with --force, an unreadable state says the box would be redeployed anyway", () => {
    expect(formatLiveCallState(null, true)).toBe(
      "live=unknown (could not read voice_active_sessions; --force: box would be redeployed anyway and any live calls hung up)"
    );
  });

  it("with --force, the live count is still printed so the operator sees who would be dropped", () => {
    expect(formatLiveCallState(state(2, 1), true)).toBe("live=2 stale=1");
    expect(formatLiveCallState(null, false)).toBe(
      "live=unknown (could not read voice_active_sessions; a real run would skip this box)"
    );
  });
});

describe("describeDrainTimeout", () => {
  it("states plainly that the box was not redeployed and what to do next", () => {
    expect(
      describeDrainTimeout(
        {
          drained: false,
          timedOut: true,
          checkFailed: false,
          live: 2,
          stale: 0,
          liveAtStart: 2,
          waitedMs: 600_000
        },
        600_000
      )
    ).toBe(
      "drain timeout: 2 call(s) still live after 600s; box skipped, no deploy ran; re-run later or pass --force to redeploy anyway and hang up the live calls"
    );
  });

  it("states plainly when the check itself failed", () => {
    expect(
      describeDrainTimeout(
        {
          drained: false,
          timedOut: false,
          checkFailed: true,
          live: 0,
          stale: 0,
          liveAtStart: 0,
          waitedMs: 0
        },
        600_000
      )
    ).toBe(
      "could not check for live calls (voice_active_sessions read failed); box skipped, no deploy ran"
    );
  });
});

describe("parseTenantVpsRedeployArgs drain flags", () => {
  it("defaults to waiting, with a 10 minute drain timeout", () => {
    const args = parseTenantVpsRedeployArgs([], USAGE);
    expect(args.force).toBe(false);
    expect(args.drainTimeoutSecs).toBe(REDEPLOY_DRAIN_TIMEOUT_SECS_DEFAULT);
    expect(REDEPLOY_DRAIN_TIMEOUT_SECS_DEFAULT).toBe(600);
  });

  it("parses --force and --drain-timeout-secs", () => {
    const args = parseTenantVpsRedeployArgs(
      ["--force", "--drain-timeout-secs", "60"],
      USAGE
    );
    expect(args.force).toBe(true);
    expect(args.drainTimeoutSecs).toBe(60);
  });

  it("accepts a zero timeout: check once, do not wait", () => {
    const args = parseTenantVpsRedeployArgs(["--drain-timeout-secs", "0"], USAGE);
    expect(args.drainTimeoutSecs).toBe(0);
  });

  it.each(["-1", "3601", "abc", "1.5"])(
    "rejects an invalid --drain-timeout-secs value %s",
    (value) => {
      expect(() =>
        parseTenantVpsRedeployArgs(["--drain-timeout-secs", value], USAGE)
      ).toThrow(/drain-timeout-secs/);
    }
  );

  it("rejects a missing --drain-timeout-secs value", () => {
    expect(() =>
      parseTenantVpsRedeployArgs(["--drain-timeout-secs"], USAGE)
    ).toThrow(/drain-timeout-secs/);
  });
});

describe("redeploy-deploy-client drain wiring", () => {
  const text = readFileSync(
    join(__dirname, "../scripts/redeploy-deploy-client.ts"),
    "utf8"
  );
  const lib = readFileSync(
    join(__dirname, "../scripts/lib/redeploy-live-calls.ts"),
    "utf8"
  );

  it("waits for live calls to end before the per-box deploy, and never after", () => {
    expect(text).toContain("await waitForLiveCallsToEnd(");
    expect(text.indexOf("await waitForLiveCallsToEnd(")).toBeLessThan(
      text.indexOf("await redeployDeployClientTarget(")
    );
  });

  it("a dry run reports the live-call state for every target", () => {
    const dryRunAt = text.indexOf('process.argv.includes("--dry-run")');
    expect(dryRunAt).toBeGreaterThan(-1);
    expect(text.indexOf("readLiveCallState", dryRunAt)).toBeGreaterThan(dryRunAt);
    expect(text.indexOf("formatLiveCallState", dryRunAt)).toBeGreaterThan(dryRunAt);
    // The literal live= line is built by formatLiveCallState in the lib module.
    expect(lib).toContain("live=");
  });

  it("a --force dry run predicts an immediate redeploy, not a wait and skip", () => {
    const dryRunAt = text.indexOf('process.argv.includes("--dry-run")');
    expect(dryRunAt).toBeGreaterThan(-1);
    const dryRunEnd = text.indexOf("process.exit(0);", dryRunAt);
    expect(dryRunEnd).toBeGreaterThan(dryRunAt);
    const dryRun = text.slice(dryRunAt, dryRunEnd);
    expect(dryRun).toContain("formatLiveCallState(state, args.force)");
    expect(dryRun).toContain("would be redeployed immediately");
    expect(dryRun).toContain("live calls would be hung up");
  });

  it("states the timeout behavior in plain words in the script output", () => {
    expect(text).toContain("describeDrainTimeout");
    // The plain timeout sentence lives in describeDrainTimeout and the
    // script prints its return value when a box is skipped.
    expect(lib).toContain("box skipped, no deploy ran");
    expect(text).toContain("--force");
    expect(text).toContain("--drain-timeout-secs");
  });

  it("the drain reads the same live-call source as the voice-bridge guard", () => {
    expect(lib).toContain("voice_active_sessions");
    expect(lib).toContain("partitionVoiceSessions");
  });

  it("adds no em dashes to the new or changed files", () => {
    const tenantVps = readFileSync(
      join(__dirname, "../scripts/lib/redeploy-tenant-vps.ts"),
      "utf8"
    );
    for (const [name, content] of [
      ["redeploy-deploy-client.ts", text],
      ["redeploy-live-calls.ts", lib],
      ["redeploy-tenant-vps.ts", tenantVps]
    ]) {
      expect(content, `${name} must not contain an em dash`).not.toContain("—");
    }
  });
});
