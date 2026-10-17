import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  HOST_REPORT_SILENCE_MS,
  HOST_RETURN_GRACE_MS,
  RECOVERY_ATTEMPT_WINDOW_MS,
  RECOVERY_COOLDOWN_MS,
  RECOVERY_CONSECUTIVE_GAP_MS,
  RECOVERY_MAX_ATTEMPTS,
  formatRecoveryAlert,
  hostReportGate,
  performPlannedRecovery,
  planBridgeRecovery,
  requestBridgeContainerRestart,
  requestPlatformFailoverSweep,
  requestPlatformVmPower,
  requestPlatformVmRead,
  runStaleBridgeRecoveries,
  staleCheckStreak
} from "../supabase/functions/_shared/voice_bridge_recover";

const NOW = Date.parse("2026-10-16T18:00:00.000Z");
const BIZ = "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3";

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

describe("staleCheckStreak", () => {
  it("counts this check as 1 when there is no prior row", () => {
    expect(staleCheckStreak([], NOW)).toBe(1);
  });

  it("extends through prior rows inside the gap, newest first, and stops at a gap", () => {
    const recent = iso(NOW - 5 * 60 * 1000);
    const also = iso(NOW - 10 * 60 * 1000);
    const old = iso(NOW - 30 * 60 * 1000);
    expect(staleCheckStreak([recent, also, old], NOW)).toBe(3);
    expect(staleCheckStreak([recent, old, also], NOW)).toBe(2);
  });

  it("counts a prior row that lands exactly on the gap", () => {
    const edge = iso(NOW - RECOVERY_CONSECUTIVE_GAP_MS);
    expect(staleCheckStreak([edge], NOW, RECOVERY_CONSECUTIVE_GAP_MS)).toBe(2);
    expect(staleCheckStreak([iso(NOW - RECOVERY_CONSECUTIVE_GAP_MS - 1)], NOW)).toBe(1);
  });

  it("skips an unparseable timestamp and still counts a later in-gap row", () => {
    const recent = iso(NOW - 60 * 1000);
    expect(staleCheckStreak(["not-a-date", recent], NOW)).toBe(2);
  });
});

describe("planBridgeRecovery", () => {
  const base = {
    streak: 2,
    vmId: "42",
    vmState: "stopped",
    attemptAts: [] as string[],
    nowMs: NOW
  };

  it("observes until the second consecutive check, even if the VM is stopped", () => {
    expect(planBridgeRecovery({ ...base, streak: 1 })).toBe("observing");
  });

  it("does nothing without a vm id or a readable state", () => {
    expect(planBridgeRecovery({ ...base, vmId: null })).toBe("no_vm");
    expect(planBridgeRecovery({ ...base, vmId: "   " })).toBe("no_vm");
    expect(planBridgeRecovery({ ...base, vmState: null })).toBe("restart_unknown");
    expect(planBridgeRecovery({ ...base, vmState: "  " })).toBe("restart_unknown");
  });

  it("stops after the max attempts in the window, ignoring junk and out-of-window rows", () => {
    const attempts = [
      "nope",
      iso(NOW - RECOVERY_ATTEMPT_WINDOW_MS - 1000),
      iso(NOW + 1000),
      iso(NOW - 60 * 60 * 1000),
      iso(NOW - 2 * 60 * 60 * 1000),
      iso(NOW - 3 * 60 * 60 * 1000)
    ];
    expect(planBridgeRecovery({ ...base, attemptAts: attempts })).toBe("max_attempts");
    expect(attempts.filter((s) => s !== "nope").length).toBeGreaterThan(RECOVERY_MAX_ATTEMPTS);
  });

  it("cools down when the latest in-window attempt is under 30 minutes old", () => {
    const recent = iso(NOW - RECOVERY_COOLDOWN_MS + 1);
    expect(planBridgeRecovery({ ...base, attemptAts: [recent] })).toBe("cooldown");
  });

  it("acts again once the cooldown has fully elapsed", () => {
    const ready = iso(NOW - RECOVERY_COOLDOWN_MS);
    expect(planBridgeRecovery({ ...base, attemptAts: [ready], vmState: "Stopped" })).toBe(
      "start_vm"
    );
  });

  it("starts a stopped VM and restarts a bridge that is up, and does not touch other states", () => {
    expect(planBridgeRecovery(base)).toBe("start_vm");
    expect(planBridgeRecovery({ ...base, vmState: "running" })).toBe("restart_bridge");
    expect(planBridgeRecovery({ ...base, vmState: "suspended" })).toBe("none");
    expect(planBridgeRecovery({ ...base, vmState: "installing" })).toBe("none");
    expect(planBridgeRecovery({ ...base, vmState: "starting" })).toBe("none");
    expect(planBridgeRecovery({ ...base, vmState: "maintenance" })).toBe("none");
    expect(planBridgeRecovery({ ...base, vmState: " Maintenance " })).toBe("none");
    const full = [
      iso(NOW - 60 * 60 * 1000),
      iso(NOW - 2 * 60 * 60 * 1000),
      iso(NOW - 3 * 60 * 60 * 1000)
    ];
    expect(planBridgeRecovery({ ...base, vmState: "maintenance", attemptAts: full })).toBe("none");
  });

  it("ignores attempts outside the window so an old cap does not stick forever", () => {
    const ancient = [
      iso(NOW - RECOVERY_ATTEMPT_WINDOW_MS - 1),
      iso(NOW - RECOVERY_ATTEMPT_WINDOW_MS - 2),
      iso(NOW - RECOVERY_ATTEMPT_WINDOW_MS - 3)
    ];
    expect(planBridgeRecovery({ ...base, attemptAts: ancient, vmState: "running" })).toBe(
      "restart_bridge"
    );
  });
});

describe("formatRecoveryAlert", () => {
  it("names success and failure, and substitutes a blank vm id", () => {
    const ok = formatRecoveryAlert({
      businessId: BIZ,
      vmId: "42",
      performed: "start_vm",
      ok: true,
      detail: "started"
    });
    expect(ok.subject).toBe(`Voice bridge auto-recovery succeeded: ${BIZ}`);
    expect(ok.text).toContain("VM 42.");
    expect(ok.text).toContain("Action: start_vm.");
    const failed = formatRecoveryAlert({
      businessId: BIZ,
      vmId: "  ",
      performed: "restart_vm",
      ok: false,
      detail: "restart_http_500"
    });
    expect(failed.subject).toContain("failed");
    expect(failed.text).toContain("VM unknown.");
    const deferred = formatRecoveryAlert({
      businessId: BIZ,
      vmId: "42",
      performed: "restart_vm",
      ok: false,
      detail: "hostinger_busy:403;container_failed:exit_1"
    });
    expect(deferred.subject).toContain("deferred");
    expect(deferred.subject).not.toContain("failed");
    const page = formatRecoveryAlert({
      businessId: BIZ,
      vmId: "42",
      performed: "restart_vm",
      ok: true,
      detail: "container_failed:http_502:<!DOCTYPE html>"
    });
    expect(page.subject).toContain("failed");
    expect(page.subject).not.toContain("succeeded");
    const confirmed = formatRecoveryAlert({
      businessId: BIZ,
      vmId: "42",
      performed: "restart_vm",
      ok: true,
      detail: 'container_failed:http_502:{"ok":false,"error":{"message":"exit_1"}}'
    });
    expect(confirmed.subject).toContain("succeeded");
    expect(confirmed.subject).not.toContain("failed");
  });
});

describe("requestBridgeContainerRestart", () => {
  it("fails closed when the platform URL or the cron bearer is missing", async () => {
    const fetchImpl = vi.fn();
    await expect(
      requestBridgeContainerRestart({
        businessId: BIZ,
        vmId: "42",
        platformBaseUrl: "  ",
        bearer: "secret",
        fetchImpl
      })
    ).resolves.toEqual({ ok: false, detail: "platform_unconfigured" });
    await expect(
      requestBridgeContainerRestart({
        businessId: BIZ,
        vmId: "42",
        platformBaseUrl: "https://app.example",
        bearer: "  ",
        fetchImpl
      })
    ).resolves.toEqual({ ok: false, detail: "platform_unconfigured" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("POSTs the tenant and vm id and strips one trailing slash", async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, text: async () => "" }));
    await expect(
      requestBridgeContainerRestart({
        businessId: BIZ,
        vmId: "42",
        platformBaseUrl: "https://app.example/",
        bearer: "secret",
        fetchImpl
      })
    ).resolves.toEqual({ ok: true, detail: "container_restart_requested" });
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://app.example/api/internal/voice-bridge-auto-recover",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer secret",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ businessId: BIZ, vmId: "42" })
      }
    );
  });

  it("includes a sliced error body when the route refuses", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 502,
      text: async () => "x".repeat(200)
    }));
    const out = await requestBridgeContainerRestart({
      businessId: BIZ,
      vmId: "42",
      platformBaseUrl: "https://app.example",
      bearer: "secret",
      fetchImpl
    });
    expect(out.ok).toBe(false);
    expect(out.detail).toBe(`http_502:${"x".repeat(120)}`);
  });

  it("still reports the status when the error body cannot be read", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 500,
      text: async () => {
        throw new Error("body");
      }
    }));
    await expect(
      requestBridgeContainerRestart({
        businessId: BIZ,
        vmId: "42",
        platformBaseUrl: "https://app.example",
        bearer: "secret",
        fetchImpl
      })
    ).resolves.toEqual({ ok: false, detail: "http_500:" });
  });

  it("returns the thrown message, or a fallback when there is none", async () => {
    const network = vi.fn(async () => {
      throw new Error("network");
    });
    await expect(
      requestBridgeContainerRestart({
        businessId: BIZ,
        vmId: "42",
        platformBaseUrl: "https://app.example",
        bearer: "secret",
        fetchImpl: network
      })
    ).resolves.toEqual({ ok: false, detail: "network" });

    const blank = vi.fn(async () => {
      throw new Error("");
    });
    await expect(
      requestBridgeContainerRestart({
        businessId: BIZ,
        vmId: "42",
        platformBaseUrl: "https://app.example",
        bearer: "secret",
        fetchImpl: blank
      })
    ).resolves.toEqual({ ok: false, detail: "container_restart_threw" });

    const text = vi.fn(async () => {
      throw "reset";
    });
    await expect(
      requestBridgeContainerRestart({
        businessId: BIZ,
        vmId: "42",
        platformBaseUrl: "https://app.example",
        bearer: "secret",
        fetchImpl: text
      })
    ).resolves.toEqual({ ok: false, detail: "container_restart_threw" });
  });
});

describe("performPlannedRecovery", () => {
  it("starts a stopped VM and reports an HTTP failure", async () => {
    const post = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce({ ok: false, status: 500 });
    await expect(
      performPlannedRecovery({
        action: "start_vm",
        vmId: "42",
        postVmAction: post,
        restartContainer: async () => ({ ok: true, detail: "nope" })
      })
    ).resolves.toEqual({ performed: "start_vm", ok: true, detail: "started" });
    expect(post).toHaveBeenCalledWith("42", "start");
    await expect(
      performPlannedRecovery({
        action: "start_vm",
        vmId: "42",
        postVmAction: post,
        restartContainer: async () => ({ ok: true, detail: "nope" })
      })
    ).resolves.toEqual({ performed: "start_vm", ok: false, detail: "start_http_500" });
  });

  it("uses the thrown message when start throws, and a fallback otherwise", async () => {
    await expect(
      performPlannedRecovery({
        action: "start_vm",
        vmId: "42",
        postVmAction: async () => {
          throw new Error("api down");
        },
        restartContainer: async () => ({ ok: true, detail: "nope" })
      })
    ).resolves.toEqual({ performed: "start_vm", ok: false, detail: "api down" });
    await expect(
      performPlannedRecovery({
        action: "start_vm",
        vmId: "42",
        postVmAction: async () => {
          throw new Error("");
        },
        restartContainer: async () => ({ ok: true, detail: "nope" })
      })
    ).resolves.toEqual({ performed: "start_vm", ok: false, detail: "start_threw" });
    await expect(
      performPlannedRecovery({
        action: "start_vm",
        vmId: "42",
        postVmAction: async () => {
          throw "reset";
        },
        restartContainer: async () => ({ ok: true, detail: "nope" })
      })
    ).resolves.toEqual({ performed: "start_vm", ok: false, detail: "start_threw" });
  });

  it("keeps a successful container restart and does not reboot the VM", async () => {
    const post = vi.fn();
    await expect(
      performPlannedRecovery({
        action: "restart_bridge",
        vmId: "42",
        postVmAction: post,
        restartContainer: async () => ({ ok: true, detail: "restarted" })
      })
    ).resolves.toEqual({ performed: "restart_bridge", ok: true, detail: "restarted" });
    expect(post).not.toHaveBeenCalled();
  });

  it("falls back to a VM restart when the container restart fails", async () => {
    const post = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce({ ok: false, status: 502 });
    await expect(
      performPlannedRecovery({
        action: "restart_bridge",
        vmId: "42",
        postVmAction: post,
        restartContainer: async () => ({ ok: false, detail: "platform_unconfigured" })
      })
    ).resolves.toEqual({
      performed: "restart_vm",
      ok: true,
      detail: "container_failed:platform_unconfigured"
    });
    expect(post).toHaveBeenCalledWith("42", "restart");
    await expect(
      performPlannedRecovery({
        action: "restart_bridge",
        vmId: "42",
        postVmAction: post,
        restartContainer: async () => ({ ok: false, detail: "exit_1" })
      })
    ).resolves.toEqual({
      performed: "restart_vm",
      ok: false,
      detail: "container_failed:exit_1;restart_http_502"
    });
  });

  it("treats a thrown container restart as a failure and still tries the VM", async () => {
    const post = vi.fn(async () => ({ ok: true, status: 200 }));
    await expect(
      performPlannedRecovery({
        action: "restart_bridge",
        vmId: "42",
        postVmAction: post,
        restartContainer: async () => {
          throw new Error("ssh");
        }
      })
    ).resolves.toEqual({
      performed: "restart_vm",
      ok: true,
      detail: "container_failed:ssh"
    });
    await expect(
      performPlannedRecovery({
        action: "restart_bridge",
        vmId: "42",
        postVmAction: post,
        restartContainer: async () => {
          throw "nope";
        }
      })
    ).resolves.toEqual({
      performed: "restart_vm",
      ok: true,
      detail: "container_failed:container_restart_threw"
    });
  });

  it("reports a thrown VM restart after the container already failed", async () => {
    await expect(
      performPlannedRecovery({
        action: "restart_bridge",
        vmId: "42",
        postVmAction: async () => {
          throw new Error("boom");
        },
        restartContainer: async () => ({ ok: false, detail: "exit_1" })
      })
    ).resolves.toEqual({
      performed: "restart_vm",
      ok: false,
      detail: "container_failed:exit_1;boom"
    });
    await expect(
      performPlannedRecovery({
        action: "restart_bridge",
        vmId: "42",
        postVmAction: async () => {
          throw new Error("");
        },
        restartContainer: async () => ({ ok: false, detail: "exit_1" })
      })
    ).resolves.toEqual({
      performed: "restart_vm",
      ok: false,
      detail: "container_failed:exit_1;restart_threw"
    });
  });

  it("chains SSH, restart, and start when the VM state was unreadable", async () => {
    const post = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 409 })
      .mockResolvedValueOnce({ ok: true, status: 200 });
    await expect(
      performPlannedRecovery({
        action: "restart_unknown",
        vmId: "42",
        postVmAction: post,
        restartContainer: async () => ({ ok: false, detail: "ssh" })
      })
    ).resolves.toEqual({
      performed: "start_vm",
      ok: true,
      detail: "container_failed:ssh;restart_http_409;started"
    });
    expect(post).toHaveBeenNthCalledWith(1, "42", "restart");
    expect(post).toHaveBeenNthCalledWith(2, "42", "start");

    const restartOk = vi.fn(async () => ({ ok: true, status: 200 }));
    await expect(
      performPlannedRecovery({
        action: "restart_unknown",
        vmId: "42",
        postVmAction: restartOk,
        restartContainer: async () => ({ ok: false, detail: "ssh" })
      })
    ).resolves.toEqual({
      performed: "restart_vm",
      ok: true,
      detail: "container_failed:ssh"
    });
    expect(restartOk).toHaveBeenCalledTimes(1);

    await expect(
      performPlannedRecovery({
        action: "restart_unknown",
        vmId: "42",
        postVmAction: async () => {
          throw new Error("");
        },
        restartContainer: async () => ({ ok: false, detail: "ssh" })
      })
    ).resolves.toMatchObject({
      performed: "start_vm",
      ok: false,
      detail: "container_failed:ssh;restart_threw;start_threw"
    });

    await expect(
      performPlannedRecovery({
        action: "restart_unknown",
        vmId: "42",
        postVmAction: async (_vm, action) => {
          if (action === "restart") return { ok: false, status: 500 };
          throw "nope";
        },
        restartContainer: async () => ({ ok: false, detail: "ssh" })
      })
    ).resolves.toEqual({
      performed: "start_vm",
      ok: false,
      detail: "container_failed:ssh;restart_http_500;start_threw"
    });

    await expect(
      performPlannedRecovery({
        action: "restart_unknown",
        vmId: "42",
        postVmAction: async (_vm, action) => {
          if (action === "restart") return { ok: false, status: 409 };
          return { ok: false, status: 503 };
        },
        restartContainer: async () => ({ ok: false, detail: "ssh" })
      })
    ).resolves.toEqual({
      performed: "start_vm",
      ok: false,
      detail: "container_failed:ssh;restart_http_409;start_http_503"
    });
  });
});

describe("runStaleBridgeRecoveries", () => {
  function harness(overrides: {
    prior?: string[] | null;
    priorThrows?: boolean;
    attempts?: string[] | null;
    attemptsThrows?: boolean;
    post?: { ok: boolean; status: number };
    container?: { ok: boolean; detail: string };
    recordThrows?: boolean;
    logThrows?: boolean;
    notifyThrows?: boolean;
  } = {}) {
    const loadPriorStaleAts = vi.fn(async () => {
      if (overrides.priorThrows) throw new Error("log down");
      return overrides.prior === undefined ? [] : overrides.prior;
    });
    const loadAttemptAts = vi.fn(async () => {
      if (overrides.attemptsThrows) throw new Error("telemetry down");
      return overrides.attempts === undefined ? [] : overrides.attempts;
    });
    const postVmAction = vi.fn(async () => overrides.post ?? { ok: true, status: 200 });
    const restartContainer = vi.fn(async () => overrides.container ?? { ok: true, detail: "restarted" });
    const recordAttempt = vi.fn(async () => {
      if (overrides.recordThrows) throw new Error("record");
    });
    const logAttempt = vi.fn(async () => {
      if (overrides.logThrows) throw new Error("log");
    });
    const notifyOwner = vi.fn(async (_message: { subject: string; text: string }) => {
      if (overrides.notifyThrows) throw new Error("mail");
    });
    return {
      loadPriorStaleAts,
      loadAttemptAts,
      postVmAction,
      restartContainer,
      recordAttempt,
      logAttempt,
      notifyOwner
    };
  }

  it("returns no rows when nothing is stale", async () => {
    const h = harness();
    await expect(
      runStaleBridgeRecoveries({ bridges: [], nowMs: NOW, ...h })
    ).resolves.toEqual([]);
    expect(h.loadPriorStaleAts).not.toHaveBeenCalled();
  });

  it("does not start a VM the tenant does not have", async () => {
    const h = harness({ prior: [iso(NOW - 5 * 60 * 1000)] });
    const [row] = await runStaleBridgeRecoveries({
      bridges: [{ businessId: BIZ, vmId: null, vmState: "stopped" }],
      nowMs: NOW,
      ...h
    });
    expect(row).toMatchObject({ action: "no_vm", performed: "none", notified: false });
    expect(h.postVmAction).not.toHaveBeenCalled();
  });

  it("does not act on the first stale check, and does not read attempt history", async () => {
    const h = harness({ prior: [] });
    const [row] = await runStaleBridgeRecoveries({
      bridges: [{ businessId: BIZ, vmId: "42", vmState: "stopped" }],
      nowMs: NOW,
      ...h
    });
    expect(row).toMatchObject({ action: "observing", performed: "none", notified: false });
    expect(h.loadAttemptAts).not.toHaveBeenCalled();
    expect(h.notifyOwner).not.toHaveBeenCalled();
    expect(h.recordAttempt).not.toHaveBeenCalled();
  });

  it("does not recover when the stale history cannot be read", async () => {
    const unread = harness({ prior: null });
    const [fromNull] = await runStaleBridgeRecoveries({
      bridges: [{ businessId: BIZ, vmId: "42", vmState: "stopped" }],
      nowMs: NOW,
      ...unread
    });
    expect(fromNull.action).toBe("history_unread");
    expect(fromNull.detail).toBe("stale_history_unread");

    const thrown = harness({ priorThrows: true });
    const [fromThrow] = await runStaleBridgeRecoveries({
      bridges: [{ businessId: BIZ, vmId: "42", vmState: "stopped" }],
      nowMs: NOW,
      ...thrown
    });
    expect(fromThrow.detail).toBe("stale_history_unread");
    expect(thrown.loadAttemptAts).not.toHaveBeenCalled();
  });

  it("does not recover when the attempt history cannot be read", async () => {
    const prior = [iso(NOW - 5 * 60 * 1000)];
    const unread = harness({ prior, attempts: null });
    const [fromNull] = await runStaleBridgeRecoveries({
      bridges: [{ businessId: BIZ, vmId: "42", vmState: "stopped" }],
      nowMs: NOW,
      ...unread
    });
    expect(fromNull.detail).toBe("attempt_history_unread");
    expect(unread.postVmAction).not.toHaveBeenCalled();

    const thrown = harness({ prior, attemptsThrows: true });
    const [fromThrow] = await runStaleBridgeRecoveries({
      bridges: [{ businessId: BIZ, vmId: "42", vmState: "running" }],
      nowMs: NOW,
      ...thrown
    });
    expect(fromThrow.detail).toBe("attempt_history_unread");
  });

  it("starts a stopped VM on the second check, records it, logs it, and emails the owner", async () => {
    const h = harness({ prior: [iso(NOW - 5 * 60 * 1000)] });
    const [row] = await runStaleBridgeRecoveries({
      bridges: [{ businessId: BIZ, vmId: " 42 ", vmState: "stopped" }],
      nowMs: NOW,
      ...h
    });
    expect(row).toMatchObject({
      action: "start_vm",
      performed: "start_vm",
      ok: true,
      detail: "started",
      notified: true
    });
    expect(h.postVmAction).toHaveBeenCalledWith("42", "start");
    expect(h.restartContainer).not.toHaveBeenCalled();
    expect(h.recordAttempt).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        vmId: "42",
        performed: "start_vm",
        ok: false,
        detail: "claimed"
      })
    );
    expect(h.recordAttempt.mock.invocationCallOrder[0]).toBeLessThan(
      h.postVmAction.mock.invocationCallOrder[0]
    );
    expect(h.logAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("succeeded") })
    );
    expect(h.notifyOwner).toHaveBeenCalledWith(
      expect.objectContaining({ subject: expect.stringContaining(BIZ) })
    );
  });

  it("restarts the container when the VM is running", async () => {
    const h = harness({
      prior: [iso(NOW - 5 * 60 * 1000)],
      container: { ok: true, detail: "restarted" }
    });
    const [row] = await runStaleBridgeRecoveries({
      bridges: [{ businessId: BIZ, vmId: "42", vmState: "running" }],
      nowMs: NOW,
      ...h
    });
    expect(row.performed).toBe("restart_bridge");
    expect(h.restartContainer).toHaveBeenCalledWith(BIZ, "42");
    expect(h.postVmAction).not.toHaveBeenCalled();
  });

  it("does not start the VM when the attempt row cannot be written", async () => {
    const h = harness({
      prior: [iso(NOW - 5 * 60 * 1000)],
      recordThrows: true
    });
    const [row] = await runStaleBridgeRecoveries({
      bridges: [{ businessId: BIZ, vmId: "42", vmState: "stopped" }],
      nowMs: NOW,
      ...h
    });
    expect(row).toMatchObject({
      action: "history_unread",
      performed: "none",
      ok: false,
      detail: "attempt_record_failed",
      notified: false
    });
    expect(h.postVmAction).not.toHaveBeenCalled();
    expect(h.notifyOwner).not.toHaveBeenCalled();
  });

  it("still emails when the log throws after the attempt was claimed", async () => {
    const h = harness({
      prior: [iso(NOW - 5 * 60 * 1000)],
      logThrows: true
    });
    const [row] = await runStaleBridgeRecoveries({
      bridges: [{ businessId: BIZ, vmId: "42", vmState: "stopped" }],
      nowMs: NOW,
      ...h
    });
    expect(row.notified).toBe(true);
    expect(row.ok).toBe(true);
    expect(h.postVmAction).toHaveBeenCalledTimes(1);
    expect(h.notifyOwner).toHaveBeenCalledTimes(1);
  });

  it("reports notified false when the email throws, and continues with the next tenant", async () => {
    const h = harness({
      prior: [iso(NOW - 5 * 60 * 1000)],
      notifyThrows: true
    });
    const rows = await runStaleBridgeRecoveries({
      bridges: [
        { businessId: BIZ, vmId: "42", vmState: "stopped" },
        { businessId: "other", vmId: "9", vmState: "stopped" }
      ],
      nowMs: NOW,
      ...h
    });
    expect(rows).toHaveLength(2);
    expect(rows[0].notified).toBe(false);
    expect(rows[1].businessId).toBe("other");
    expect(rows[1].performed).toBe("start_vm");
  });

  it("skips a dark host, releases the cap on a 403, and still emails Brian", async () => {
    const dark = harness({ prior: [iso(NOW - 5 * 60 * 1000)] });
    const [skipped] = await runStaleBridgeRecoveries({
      bridges: [{ businessId: BIZ, vmId: "42", vmState: "running" }],
      nowMs: NOW,
      ...dark,
      loadHostMetricAts: async () => []
    });
    expect(skipped).toMatchObject({ action: "host_dark", performed: "none", notified: false });
    expect(dark.recordAttempt).not.toHaveBeenCalled();
    expect(dark.postVmAction).not.toHaveBeenCalled();

    const unread = harness({ prior: [iso(NOW - 5 * 60 * 1000)] });
    const [failedRead] = await runStaleBridgeRecoveries({
      bridges: [{ businessId: BIZ, vmId: "42", vmState: "running" }],
      nowMs: NOW,
      ...unread,
      loadHostMetricAts: async () => null
    });
    expect(failedRead.detail).toBe("host_metrics_unread");
    const thrownMetrics = harness({ prior: [iso(NOW - 5 * 60 * 1000)] });
    const [thrownRow] = await runStaleBridgeRecoveries({
      bridges: [{ businessId: BIZ, vmId: "42", vmState: "running" }],
      nowMs: NOW,
      ...thrownMetrics,
      loadHostMetricAts: async () => {
        throw new Error("db");
      }
    });
    expect(thrownRow.detail).toBe("host_metrics_unread");

    const capDown = harness({ prior: [iso(NOW - 5 * 60 * 1000)] });
    const [capRow] = await runStaleBridgeRecoveries({
      bridges: [{ businessId: BIZ, vmId: "42", vmState: "stopped" }],
      nowMs: NOW,
      ...capDown,
      loadCapAttemptAts: async () => null
    });
    expect(capRow.detail).toBe("cap_history_unread");
    const capThrow = harness({ prior: [iso(NOW - 5 * 60 * 1000)] });
    const [capThrown] = await runStaleBridgeRecoveries({
      bridges: [{ businessId: BIZ, vmId: "42", vmState: "stopped" }],
      nowMs: NOW,
      ...capThrow,
      loadCapAttemptAts: async () => {
        throw new Error("db");
      }
    });
    expect(capThrown.detail).toBe("cap_history_unread");

    const busy = harness({
      prior: [iso(NOW - 5 * 60 * 1000)],
      container: { ok: false, detail: "exit_1" },
      post: { ok: false, status: 403 }
    });
    const releaseCap = vi.fn(async () => {
      throw new Error("update");
    });
    const [busyRow] = await runStaleBridgeRecoveries({
      bridges: [{ businessId: BIZ, vmId: "42", vmState: "running" }],
      nowMs: NOW,
      ...busy,
      loadCapAttemptAts: async () => [],
      loadHostMetricAts: async () => [iso(NOW - 60 * 1000)],
      releaseCap
    });
    expect(busyRow).toMatchObject({
      performed: "restart_vm",
      ok: false,
      notified: true,
      detail: "hostinger_busy:403;container_failed:exit_1"
    });
    const mailed = busy.notifyOwner.mock.calls[0]?.[0];
    expect(mailed?.subject).toContain("deferred");
    expect(releaseCap).toHaveBeenCalledWith(BIZ);

    const released = harness({
      prior: [iso(NOW - 5 * 60 * 1000)],
      container: { ok: false, detail: "exit_1" },
      post: { ok: false, status: 403 }
    });
    const releaseOk = vi.fn(async () => undefined);
    await runStaleBridgeRecoveries({
      bridges: [{ businessId: BIZ, vmId: "42", vmState: "running" }],
      nowMs: NOW,
      ...released,
      loadCapAttemptAts: async () => [iso(NOW - RECOVERY_COOLDOWN_MS - 60 * 1000)],
      loadHostMetricAts: async () => [iso(NOW - 60 * 1000)],
      releaseCap: releaseOk
    });
    expect(releaseOk).toHaveBeenCalledWith(BIZ);
  });
});

describe("likely cause on the recovery email", () => {
  function localHarness() {
    const notifyOwner = vi.fn(async (_email: { text: string }) => undefined);
    const restartContainer = vi.fn(async () => ({ ok: true, detail: "restarted" }));
    return {
      notifyOwner,
      restartContainer,
      loadPriorStaleAts: async () => [iso(NOW - 5 * 60 * 1000)],
      loadAttemptAts: async () => [] as string[],
      postVmAction: async () => ({ ok: true, status: 200 }),
      recordAttempt: async () => undefined,
      logAttempt: async () => undefined
    };
  }

  it("appends a trimmed cause and ignores a blank one", async () => {
    const named = localHarness();
    await runStaleBridgeRecoveries({
      bridges: [{ businessId: BIZ, vmId: "42", vmState: "stopped" }],
      nowMs: NOW,
      ...named,
      likelyCause: () => "  oom killer  "
    });
    expect(named.notifyOwner.mock.calls[0][0].text).toContain("Likely cause: oom killer");

    const blank = localHarness();
    await runStaleBridgeRecoveries({
      bridges: [{ businessId: BIZ, vmId: "42", vmState: null }],
      nowMs: NOW,
      ...blank,
      likelyCause: () => "   "
    });
    expect(blank.notifyOwner.mock.calls[0][0].text).not.toContain("Likely cause");
    expect(blank.restartContainer).toHaveBeenCalled();
  });
});

describe("recovery attempt history query", () => {
  it("filters telemetry by this tenant before the 500-row limit", () => {
    const handler = readFileSync(
      join(__dirname, "../supabase/functions/voice-bridge-health-alerts/index.ts"),
      "utf8"
    );
    const filter = handler.indexOf('.eq("payload->>business_id", businessId)');
    const limit = handler.indexOf(".limit(500)", filter);
    expect(filter).toBeGreaterThan(-1);
    expect(limit).toBeGreaterThan(filter);
    expect(handler).toContain('.select("created_at,payload")');
    expect(handler).toContain('cap: "yes"');
    expect(handler).toContain('payload?.cap !== "no"');
    expect(handler).toContain('eq("kind", "host_metrics")');
    expect(handler).toContain("HOST_REPORT_LOOKBACK_MS");
    const staleLog = handler.indexOf('event: "voice_bridge_stale"');
    const sweep = handler.lastIndexOf("requestPlatformFailoverSweep");
    expect(sweep).toBeGreaterThan(staleLog);
    expect(handler).not.toContain("/api/internal/vps-failover");
    expect(handler).toContain("requestPlatformVmPower");
    expect(handler).toContain("isHostingerMaintenanceState");
  });
});

describe("requestPlatformVmRead", () => {
  const args = {
    businessId: BIZ,
    vmId: "42",
    platformBaseUrl: "https://app.example/",
    bearer: "secret"
  };

  it("fails closed without a platform URL or bearer", async () => {
    const fetchImpl = vi.fn();
    await expect(
      requestPlatformVmRead({ ...args, platformBaseUrl: " ", fetchImpl })
    ).resolves.toEqual({ power: "unknown", state: null, reason: "platform_unconfigured" });
    await expect(
      requestPlatformVmRead({ ...args, bearer: "", fetchImpl })
    ).resolves.toEqual({ power: "unknown", state: null, reason: "platform_unconfigured" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reads the success envelope and a bare body", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ data: { state: "running", power: "running" } })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ state: "stopped", power: "stopped", reason: null })
      });
    await expect(requestPlatformVmRead({ ...args, fetchImpl })).resolves.toEqual({
      power: "running",
      state: "running",
      reason: null
    });
    await expect(requestPlatformVmRead({ ...args, fetchImpl })).resolves.toEqual({
      power: "stopped",
      state: "stopped",
      reason: null
    });
    expect(fetchImpl.mock.calls[0][0]).toBe(
      "https://app.example/api/internal/voice-bridge-auto-recover"
    );
  });

  it("names HTTP errors, unreadable bodies, a missing reason, and transport failures", async () => {
    const http = vi.fn(async () => ({ ok: false, status: 502, text: async () => "nope" }));
    await expect(requestPlatformVmRead({ ...args, fetchImpl: http })).resolves.toMatchObject({
      reason: "platform_http_502:nope"
    });
    const textThrow = vi.fn(async () => ({
      ok: false,
      status: 500,
      text: async () => {
        throw new Error("body");
      }
    }));
    await expect(requestPlatformVmRead({ ...args, fetchImpl: textThrow })).resolves.toMatchObject({
      reason: "platform_http_500:"
    });
    const bad = vi.fn(async () => ({ ok: true, status: 200, text: async () => "not-json" }));
    await expect(requestPlatformVmRead({ ...args, fetchImpl: bad })).resolves.toMatchObject({
      reason: "platform_unreadable"
    });
    const noReason = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: { power: "other", state: 1 } })
    }));
    await expect(requestPlatformVmRead({ ...args, fetchImpl: noReason })).resolves.toEqual({
      power: "unknown",
      state: null,
      reason: "platform_no_reason"
    });
    const notObject = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => "null"
    }));
    await expect(requestPlatformVmRead({ ...args, fetchImpl: notObject })).resolves.toEqual({
      power: "unknown",
      state: null,
      reason: "platform_no_reason"
    });
    const numberBody = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => "4"
    }));
    await expect(requestPlatformVmRead({ ...args, fetchImpl: numberBody })).resolves.toEqual({
      power: "unknown",
      state: null,
      reason: "platform_no_reason"
    });
    const dataNotObject = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: "x" })
    }));
    await expect(requestPlatformVmRead({ ...args, fetchImpl: dataNotObject })).resolves.toEqual({
      power: "unknown",
      state: null,
      reason: "platform_no_reason"
    });
    const named = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ power: "unknown", state: "maintenance", reason: "maintenance" })
    }));
    await expect(requestPlatformVmRead({ ...args, fetchImpl: named })).resolves.toEqual({
      power: "unknown",
      state: "maintenance",
      reason: "maintenance"
    });
    const boom = vi.fn(async () => {
      throw new Error("down");
    });
    await expect(requestPlatformVmRead({ ...args, fetchImpl: boom })).resolves.toMatchObject({
      reason: "platform_transport:down"
    });
    const text = vi.fn(async () => {
      throw "down";
    });
    await expect(requestPlatformVmRead({ ...args, fetchImpl: text })).resolves.toMatchObject({
      reason: "platform_transport:threw"
    });
  });
});

describe("requestPlatformVmPower", () => {
  const args = {
    businessId: BIZ,
    vmId: "42",
    action: "start" as const,
    platformBaseUrl: "https://app.example",
    bearer: "secret"
  };

  it("fails closed when the platform is not configured", async () => {
    await expect(
      requestPlatformVmPower({ ...args, bearer: " ", fetchImpl: vi.fn() })
    ).resolves.toEqual({ ok: false, status: 0 });
  });

  it("reads data.ok and data.status, and treats a bad body as a failure", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ data: { ok: true, status: 200 } })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ data: { ok: false } })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 202,
        text: async () => JSON.stringify({ ok: true })
      })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => "nope" })
      .mockResolvedValueOnce({ ok: false, status: 502, text: async () => "" })
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        text: async () => {
          throw new Error("body");
        }
      });
    await expect(requestPlatformVmPower({ ...args, fetchImpl })).resolves.toEqual({
      ok: true,
      status: 200
    });
    await expect(requestPlatformVmPower({ ...args, action: "restart", fetchImpl })).resolves.toEqual({
      ok: false,
      status: 200
    });
    await expect(requestPlatformVmPower({ ...args, fetchImpl })).resolves.toEqual({
      ok: false,
      status: 202
    });
    await expect(requestPlatformVmPower({ ...args, fetchImpl })).resolves.toEqual({
      ok: false,
      status: 200
    });
    await expect(requestPlatformVmPower({ ...args, fetchImpl })).resolves.toEqual({
      ok: false,
      status: 502
    });
    await expect(requestPlatformVmPower({ ...args, fetchImpl })).resolves.toEqual({
      ok: false,
      status: 500
    });
    const boom = vi.fn(async () => {
      throw new Error("down");
    });
    await expect(requestPlatformVmPower({ ...args, fetchImpl: boom })).resolves.toEqual({
      ok: false,
      status: 0
    });
  });
});

describe("requestPlatformFailoverSweep", () => {
  it("posts candidates and reports configuration, HTTP, and transport failures", async () => {
    const fetchImpl = vi.fn();
    await expect(
      requestPlatformFailoverSweep({
        platformBaseUrl: "",
        bearer: "secret",
        candidates: [],
        fetchImpl
      })
    ).resolves.toEqual({ ok: false, detail: "platform_unconfigured" });

    const ok = vi.fn(async (_url: string) => ({ ok: true, status: 200, text: async () => "" }));
    await expect(
      requestPlatformFailoverSweep({
        platformBaseUrl: "https://app.example/",
        bearer: "secret",
        candidates: [{ businessId: BIZ, vmId: "42", vmState: "maintenance", streak: 2 }],
        fetchImpl: ok
      })
    ).resolves.toEqual({ ok: true, detail: "sweep_requested" });
    expect(ok.mock.calls[0][0]).toBe("https://app.example/api/internal/vps-failover");

    const http = vi.fn(async () => ({ ok: false, status: 500, text: async () => "x".repeat(100) }));
    const refused = await requestPlatformFailoverSweep({
      platformBaseUrl: "https://app.example",
      bearer: "secret",
      candidates: [],
      fetchImpl: http
    });
    expect(refused.detail).toBe(`http_500:${"x".repeat(80)}`);

    const textThrow = vi.fn(async () => ({
      ok: false,
      status: 502,
      text: async () => {
        throw new Error("body");
      }
    }));
    await expect(
      requestPlatformFailoverSweep({
        platformBaseUrl: "https://app.example",
        bearer: "secret",
        candidates: [],
        fetchImpl: textThrow
      })
    ).resolves.toEqual({ ok: false, detail: "http_502:" });

    const boom = vi.fn(async () => {
      throw new Error("");
    });
    await expect(
      requestPlatformFailoverSweep({
        platformBaseUrl: "https://app.example",
        bearer: "secret",
        candidates: [],
        fetchImpl: boom
      })
    ).resolves.toEqual({ ok: false, detail: "failover_sweep_threw" });
  });
});

describe("host reporting gate", () => {
  const fresh = iso(NOW - 60 * 1000);

  it("treats silence and an empty history as a dark host", () => {
    expect(hostReportGate([], NOW)).toBe("host_dark");
    expect(hostReportGate(["not-a-date"], NOW)).toBe("host_dark");
    expect(hostReportGate([iso(NOW - HOST_REPORT_SILENCE_MS - 1)], NOW)).toBe("host_dark");
    expect(hostReportGate([iso(NOW - HOST_REPORT_SILENCE_MS)], NOW)).toBe("ok");
  });

  it("waits 12 minutes after a reporting gap, then allows action", () => {
    const back = iso(NOW - 10 * 60 * 1000);
    const before = iso(NOW - 10 * 60 * 1000 - HOST_REPORT_SILENCE_MS - 1);
    expect(hostReportGate([fresh, back, before], NOW)).toBe("host_grace");
    // Newest sample is fresh. The cluster reaches back exactly 12 minutes,
    // with no gap larger than the silence threshold, then an older sample.
    const newest = iso(NOW - 2 * 60 * 1000);
    const mid = iso(NOW - 7 * 60 * 1000);
    const start = iso(NOW - HOST_RETURN_GRACE_MS);
    const older = iso(NOW - HOST_RETURN_GRACE_MS - HOST_REPORT_SILENCE_MS - 1);
    expect(hostReportGate([newest, mid, start, older], NOW)).toBe("ok");
    const younger = iso(NOW - HOST_RETURN_GRACE_MS + 1000);
    expect(hostReportGate([younger, older], NOW)).toBe("host_grace");
    expect(hostReportGate([fresh, iso(NOW - 2 * 60 * 1000)], NOW)).toBe("ok");
  });

  it("treats a quiet 15 minute snapshot cadence as still reporting", () => {
    const script = readFileSync(join(__dirname, "../vps/scripts/box-telemetry.sh"), "utf8");
    const match = script.match(/SNAPSHOT_INTERVAL=(\d+)/);
    expect(match).not.toBeNull();
    const intervalMs = Number(match?.[1]) * 1000;
    expect(HOST_REPORT_SILENCE_MS).toBeGreaterThan(intervalMs);
    const quiet = [0, 1, 2].map((n) => iso(NOW - 60 * 1000 - n * intervalMs));
    expect(hostReportGate(quiet, NOW)).toBe("ok");
    const returned = [
      iso(NOW - 60 * 1000),
      iso(NOW - 60 * 1000 - HOST_REPORT_SILENCE_MS - 1)
    ];
    expect(hostReportGate(returned, NOW)).toBe("host_grace");
  });

  it("does not restart a running box that is dark or just came back, and still starts a stopped one", () => {
    const base = {
      streak: 2,
      vmId: "42",
      vmState: "running",
      attemptAts: [] as string[],
      nowMs: NOW
    };
    expect(planBridgeRecovery({ ...base, hostMetricsAts: [] })).toBe("host_dark");
    expect(planBridgeRecovery({ ...base, vmState: null, hostMetricsAts: [] })).toBe("host_dark");
    const back = iso(NOW - 2 * 60 * 1000);
    const before = iso(NOW - 2 * 60 * 1000 - HOST_REPORT_SILENCE_MS - 1);
    expect(planBridgeRecovery({ ...base, hostMetricsAts: [back, before] })).toBe("host_grace");
    expect(planBridgeRecovery({ ...base, vmState: "stopped", hostMetricsAts: [] })).toBe("start_vm");
    expect(planBridgeRecovery({ ...base, hostMetricsAts: [fresh] })).toBe("restart_bridge");
  });

  it("keeps the cooldown for a busy 403 and does not let it burn the daily cap", () => {
    const recent = iso(NOW - 5 * 60 * 1000);
    const base = {
      streak: 2,
      vmId: "42",
      vmState: "running",
      attemptAts: [recent],
      capAttemptAts: [] as string[],
      hostMetricsAts: [fresh],
      nowMs: NOW
    };
    expect(planBridgeRecovery(base)).toBe("cooldown");
    const old = iso(NOW - RECOVERY_COOLDOWN_MS);
    const capped = [old, iso(NOW - 2 * 60 * 60 * 1000), iso(NOW - 3 * 60 * 60 * 1000)];
    expect(
      planBridgeRecovery({
        ...base,
        attemptAts: capped,
        capAttemptAts: [],
        vmState: "running"
      })
    ).toBe("restart_bridge");
    expect(planBridgeRecovery({ ...base, attemptAts: capped, capAttemptAts: capped })).toBe(
      "max_attempts"
    );
  });
});

describe("recovery outcomes that must not look successful", () => {
  it("does not restart the VM when the bridge restart returned an HTML 502", async () => {
    const post = vi.fn();
    await expect(
      performPlannedRecovery({
        action: "restart_bridge",
        vmId: "42",
        postVmAction: post,
        restartContainer: async () => ({ ok: false, detail: "http_502:<!DOCTYPE html>" })
      })
    ).resolves.toEqual({
      performed: "restart_bridge",
      ok: false,
      detail: "http_502:<!DOCTYPE html>"
    });
    expect(post).not.toHaveBeenCalled();

    const sshFailed = vi.fn(async () => ({ ok: true, status: 200 }));
    await expect(
      performPlannedRecovery({
        action: "restart_bridge",
        vmId: "42",
        postVmAction: sshFailed,
        restartContainer: async () => ({
          ok: false,
          detail: 'http_502:{"ok":false,"error":{"message":"exit_1"}}'
        })
      })
    ).resolves.toEqual({
      performed: "restart_vm",
      ok: true,
      detail: 'container_failed:http_502:{"ok":false,"error":{"message":"exit_1"}}'
    });
    expect(sshFailed).toHaveBeenCalledTimes(1);
  });

  it("treats a Hostinger 403 on the fallback start as busy", async () => {
    const post = vi.fn(async (_vm: string, action: "start" | "restart") => {
      if (action === "restart") return { ok: false, status: 500 };
      return { ok: false, status: 403 };
    });
    await expect(
      performPlannedRecovery({
        action: "restart_unknown",
        vmId: "42",
        postVmAction: post,
        restartContainer: async () => ({ ok: false, detail: "exit_1" })
      })
    ).resolves.toEqual({
      performed: "start_vm",
      ok: false,
      detail: "hostinger_busy:403;container_failed:exit_1;restart_http_500"
    });
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("treats a Hostinger 403 as busy and does not chain a start after it", async () => {
    const post = vi.fn(async () => ({ ok: false, status: 403 }));
    await expect(
      performPlannedRecovery({
        action: "restart_unknown",
        vmId: "42",
        postVmAction: post,
        restartContainer: async () => ({ ok: false, detail: "exit_1" })
      })
    ).resolves.toEqual({
      performed: "restart_vm",
      ok: false,
      detail: "hostinger_busy:403;container_failed:exit_1"
    });
    expect(post).toHaveBeenCalledTimes(1);
    await expect(
      performPlannedRecovery({
        action: "start_vm",
        vmId: "42",
        postVmAction: post,
        restartContainer: async () => ({ ok: true, detail: "nope" })
      })
    ).resolves.toEqual({ performed: "start_vm", ok: false, detail: "hostinger_busy:403" });
  });
});
