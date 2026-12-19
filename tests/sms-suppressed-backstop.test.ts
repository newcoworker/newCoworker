import { describe, expect, it, vi } from "vitest";
import {
  decideSuppressedSmsBackstop,
  isSuppressedBackstopCandidate,
  SMS_SUPPRESSED_BACKSTOP_GRACE_MS,
  SMS_SUPPRESSED_BACKSTOP_MAX_WAIT_MS,
  SMS_SUPPRESSED_BACKSTOP_RECHECK_MS,
  SMS_SUPPRESSED_BACKSTOP_TELEMETRY,
  suppressedSmsBackstopRecheckAtMs,
  sweepSuppressedSmsBackstop,
  type SuppressedSmsBackstopDeps,
  type SuppressedSmsCandidate,
  type SuppressedSmsEvidence
} from "../supabase/functions/_shared/sms_suppressed_backstop";

/**
 * The safety net: a flow-suppressed lead text with zero reply and zero
 * team alert must page the team, while an intentional suppression that
 * already replied or alerted stays untouched.
 */

const NOW = Date.parse("2026-12-18T20:00:00.000Z");
const RUN_ID = "00000000-0000-4000-8000-0000000000aa";

function candidate(over: Partial<SuppressedSmsCandidate> = {}): SuppressedSmsCandidate {
  return {
    id: "00000000-0000-4000-8000-0000000000bb",
    businessId: "00000000-0000-4000-8000-000000000001",
    customerE164: "+15555550123",
    inboundText: "Can we talk Tuesday?",
    createdAt: new Date(NOW - 20 * 60_000).toISOString(),
    replyDecisionFinalAt: new Date(NOW - 20 * 60_000).toISOString(),
    suppressingRunIds: [RUN_ID],
    status: "done",
    lastError: "suppressed_by_ai_flow",
    suppressReply: true,
    ...over
  };
}

function evidence(over: Partial<SuppressedSmsEvidence> = {}): SuppressedSmsEvidence {
  return { leadReplied: false, teamAlerted: false, runStatuses: ["done"], ...over };
}

describe("isSuppressedBackstopCandidate", () => {
  it("accepts a closed flow-suppressed row and a pending one", () => {
    expect(isSuppressedBackstopCandidate(candidate())).toBe(true);
    expect(
      isSuppressedBackstopCandidate(candidate({ status: "pending", lastError: null }))
    ).toBe(true);
  });

  it("accepts a fallback-closed row with no owner and no final decision", () => {
    expect(
      isSuppressedBackstopCandidate(
        candidate({ suppressingRunIds: null, replyDecisionFinalAt: null })
      )
    ).toBe(true);
  });

  it("leaves terminal-by-design suppressions alone", () => {
    // Safe Mode, duplicate, and explicit-stop rows: final decision, no
    // owner array. The team already has the text or it was handled.
    expect(isSuppressedBackstopCandidate(candidate({ suppressingRunIds: null }))).toBe(false);
    expect(
      isSuppressedBackstopCandidate(
        candidate({ status: "pending", lastError: null, suppressingRunIds: null })
      )
    ).toBe(false);
  });

  it("accepts unsuppress-race residue: closed suppressed after an unsuppress decision", () => {
    // Final decision, no owner, but suppress_reply false: the webhook said
    // reply and the worker still closed it suppressed. Nobody owns it.
    expect(
      isSuppressedBackstopCandidate(
        candidate({ suppressingRunIds: null, suppressReply: false })
      )
    ).toBe(true);
    // A pending unsuppressed row is on the normal reply path, not residue.
    expect(
      isSuppressedBackstopCandidate(
        candidate({
          status: "pending",
          lastError: null,
          suppressingRunIds: null,
          suppressReply: false
        })
      )
    ).toBe(false);
  });

  it("rejects rows that are not suppressed closes or pending", () => {
    expect(isSuppressedBackstopCandidate(candidate({ status: "processing" }))).toBe(false);
    expect(isSuppressedBackstopCandidate(candidate({ lastError: "coalesced_into:x" }))).toBe(
      false
    );
    expect(isSuppressedBackstopCandidate(candidate({ status: "dead_letter" }))).toBe(false);
  });
});

describe("decideSuppressedSmsBackstop", () => {
  it("handled when the owning run replied to the lead, even inside grace", () => {
    const fresh = candidate({
      replyDecisionFinalAt: new Date(NOW - 60_000).toISOString()
    });
    expect(decideSuppressedSmsBackstop(fresh, evidence({ leadReplied: true }), NOW)).toEqual({
      action: "handled",
      reason: "lead_replied"
    });
  });

  it("handled when the team was already alerted or routed", () => {
    expect(decideSuppressedSmsBackstop(candidate(), evidence({ teamAlerted: true }), NOW)).toEqual(
      { action: "handled", reason: "team_alerted" }
    );
  });

  it("waits out the grace window after the decision", () => {
    const fresh = candidate({
      replyDecisionFinalAt: new Date(NOW - SMS_SUPPRESSED_BACKSTOP_GRACE_MS + 1).toISOString()
    });
    expect(decideSuppressedSmsBackstop(fresh, evidence(), NOW)).toEqual({
      action: "wait",
      reason: "grace"
    });
  });

  it("measures grace from insert when the decision never went final", () => {
    const fallback = candidate({
      suppressingRunIds: null,
      replyDecisionFinalAt: null,
      createdAt: new Date(NOW - 5 * 60_000).toISOString()
    });
    expect(decideSuppressedSmsBackstop(fallback, evidence({ runStatuses: [] }), NOW)).toEqual({
      action: "wait",
      reason: "grace"
    });
  });

  it("waits while an owning run is nonterminal, up to the max wait", () => {
    for (const status of [
      "queued",
      "running",
      "awaiting_approval",
      "awaiting_agent",
      "awaiting_reply",
      "awaiting_call"
    ]) {
      expect(
        decideSuppressedSmsBackstop(candidate(), evidence({ runStatuses: [status] }), NOW),
        status
      ).toEqual({ action: "wait", reason: "run_active" });
    }
  });

  it("alerts once a nonterminal run outlives the max wait", () => {
    const old = candidate({
      replyDecisionFinalAt: new Date(NOW - SMS_SUPPRESSED_BACKSTOP_MAX_WAIT_MS).toISOString()
    });
    expect(
      decideSuppressedSmsBackstop(old, evidence({ runStatuses: ["awaiting_reply"] }), NOW)
    ).toEqual({ action: "alert", reason: "run_active_timeout" });
  });

  it("alerts when every owning run is terminal or gone with no reply or alert", () => {
    expect(
      decideSuppressedSmsBackstop(candidate(), evidence({ runStatuses: ["failed"] }), NOW)
    ).toEqual({ action: "alert", reason: "run_terminal" });
    expect(decideSuppressedSmsBackstop(candidate(), evidence({ runStatuses: [] }), NOW)).toEqual({
      action: "alert",
      reason: "run_terminal"
    });
  });

  it("alerts when no owner was recorded", () => {
    expect(
      decideSuppressedSmsBackstop(
        candidate({ suppressingRunIds: [] }),
        evidence({ runStatuses: [] }),
        NOW
      )
    ).toEqual({ action: "alert", reason: "no_owner_recorded" });
    expect(
      decideSuppressedSmsBackstop(
        candidate({ suppressingRunIds: null, replyDecisionFinalAt: null }),
        evidence({ runStatuses: [] }),
        NOW
      )
    ).toEqual({ action: "alert", reason: "no_owner_recorded" });
  });

  it("alerts on an unparseable decision stamp rather than swallowing", () => {
    expect(
      decideSuppressedSmsBackstop(
        candidate({ replyDecisionFinalAt: "not-a-date" }),
        evidence(),
        NOW
      )
    ).toEqual({ action: "alert", reason: "run_terminal" });
  });
});

function makeDeps(over: Partial<SuppressedSmsBackstopDeps> = {}) {
  const calls = {
    claimed: [] as string[],
    released: [] as string[],
    waiting: [] as Array<{ id: string; recheckAtIso: string }>,
    alerts: [] as string[],
    telemetry: [] as Array<{ event: string; payload: Record<string, unknown> }>
  };
  const deps: SuppressedSmsBackstopDeps = {
    nowMs: NOW,
    listCandidates: async () => [candidate()],
    loadEvidence: async () => evidence(),
    claimMarker: async (c) => {
      calls.claimed.push(c.id);
      return true;
    },
    releaseMarker: async (c) => {
      calls.released.push(c.id);
    },
    markWaiting: async (c, recheckAtIso) => {
      calls.waiting.push({ id: c.id, recheckAtIso });
    },
    sendTeamAlert: async (c) => {
      calls.alerts.push(c.id);
      return true;
    },
    recordTelemetry: async (event, payload) => {
      calls.telemetry.push({ event, payload });
    },
    ...over
  };
  return { deps, calls };
}

describe("sweepSuppressedSmsBackstop", () => {
  it("alerts the team and records telemetry when nothing handled the text", async () => {
    const { deps, calls } = makeDeps();
    const summary = await sweepSuppressedSmsBackstop(deps);
    expect(summary).toEqual({
      checked: 1,
      handled: 0,
      alerted: 1,
      waiting: 0,
      skipped: 0,
      failed: 0
    });
    expect(calls.alerts).toHaveLength(1);
    expect(calls.released).toHaveLength(0);
    expect(calls.telemetry).toEqual([
      {
        event: SMS_SUPPRESSED_BACKSTOP_TELEMETRY,
        payload: {
          business_id: candidate().businessId,
          job_id: candidate().id,
          customer_e164: "+15555550123",
          suppressing_run_ids: [RUN_ID],
          reason: "run_terminal"
        }
      }
    ]);
  });

  it("stamps handled rows without alerting when the flow replied", async () => {
    const { deps, calls } = makeDeps({
      loadEvidence: async () => evidence({ leadReplied: true })
    });
    const summary = await sweepSuppressedSmsBackstop(deps);
    expect(summary.handled).toBe(1);
    expect(calls.claimed).toHaveLength(1);
    expect(calls.alerts).toHaveLength(0);
    expect(calls.telemetry).toHaveLength(0);
  });

  it("waits inside grace and while the run is active, claiming nothing", async () => {
    const { deps, calls } = makeDeps({
      listCandidates: async () => [
        candidate({
          id: "fresh",
          replyDecisionFinalAt: new Date(NOW - 60_000).toISOString()
        }),
        candidate({ id: "active" })
      ],
      loadEvidence: async (c) =>
        c.id === "active" ? evidence({ runStatuses: ["queued"] }) : evidence()
    });
    const summary = await sweepSuppressedSmsBackstop(deps);
    expect(summary.waiting).toBe(2);
    expect(calls.claimed).toHaveLength(0);
    expect(calls.alerts).toHaveLength(0);
    // Waiting rows leave the candidate window until their recheck time:
    // grace ends 15 minutes after the decision, an active run polls.
    expect(calls.waiting).toEqual([
      {
        id: "fresh",
        recheckAtIso: new Date(NOW - 60_000 + SMS_SUPPRESSED_BACKSTOP_GRACE_MS).toISOString()
      },
      {
        id: "active",
        recheckAtIso: new Date(NOW + SMS_SUPPRESSED_BACKSTOP_RECHECK_MS).toISOString()
      }
    ]);
  });

  it("caps the active-run recheck at the max wait and survives a stamp failure", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const old = candidate({
      replyDecisionFinalAt: new Date(
        NOW - SMS_SUPPRESSED_BACKSTOP_MAX_WAIT_MS + 60_000
      ).toISOString()
    });
    expect(
      suppressedSmsBackstopRecheckAtMs(old, { action: "wait", reason: "run_active" }, NOW)
    ).toBe(NOW + 60_000);
    // No decision stamp: grace anchors on insert.
    const fallback = candidate({
      suppressingRunIds: null,
      replyDecisionFinalAt: null,
      createdAt: new Date(NOW - 60_000).toISOString()
    });
    expect(
      suppressedSmsBackstopRecheckAtMs(fallback, { action: "wait", reason: "grace" }, NOW)
    ).toBe(NOW - 60_000 + SMS_SUPPRESSED_BACKSTOP_GRACE_MS);
    const { deps } = makeDeps({
      listCandidates: async () => [
        candidate({
          replyDecisionFinalAt: new Date(NOW - 60_000).toISOString()
        })
      ],
      markWaiting: async () => {
        throw new Error("db down");
      }
    });
    const summary = await sweepSuppressedSmsBackstop(deps);
    expect(summary.waiting).toBe(1);
    expect(summary.failed).toBe(1);
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it("alerts unsuppress-race residue with no owner recorded", async () => {
    const { deps, calls } = makeDeps({
      listCandidates: async () => [
        candidate({ suppressingRunIds: null, suppressReply: false })
      ],
      loadEvidence: async () => evidence({ runStatuses: [] })
    });
    const summary = await sweepSuppressedSmsBackstop(deps);
    expect(summary.alerted).toBe(1);
    expect(calls.telemetry[0].payload.reason).toBe("no_owner_recorded");
  });

  it("skips ineligible rows and rows another sweep claimed", async () => {
    const { deps, calls } = makeDeps({
      listCandidates: async () => [
        candidate({ id: "terminal", suppressingRunIds: null }),
        candidate({ id: "raced" })
      ],
      claimMarker: async () => false
    });
    const summary = await sweepSuppressedSmsBackstop(deps);
    expect(summary).toEqual({
      checked: 2,
      handled: 0,
      alerted: 0,
      waiting: 0,
      skipped: 2,
      failed: 0
    });
    expect(calls.alerts).toHaveLength(0);
  });

  it("releases the marker when the alert fails so the next sweep retries", async () => {
    const { deps, calls } = makeDeps({ sendTeamAlert: async () => false });
    const summary = await sweepSuppressedSmsBackstop(deps);
    expect(summary.failed).toBe(1);
    expect(summary.alerted).toBe(0);
    expect(calls.released).toEqual([candidate().id]);
    expect(calls.telemetry).toHaveLength(0);
  });

  it("releases the marker when the alert throws, and survives a release failure", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { deps } = makeDeps({
      sendTeamAlert: async () => {
        throw new Error("notify down");
      },
      releaseMarker: async () => {
        throw new Error("db down");
      }
    });
    const summary = await sweepSuppressedSmsBackstop(deps);
    expect(summary.failed).toBe(1);
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it("counts a marker claim failure and keeps sweeping", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { deps, calls } = makeDeps({
      listCandidates: async () => [candidate({ id: "boom" }), candidate({ id: "fine" })],
      claimMarker: async (c) => {
        if (c.id === "boom") throw new Error("db down");
        calls.claimed.push(c.id);
        return true;
      }
    });
    const summary = await sweepSuppressedSmsBackstop(deps);
    expect(summary.failed).toBe(1);
    expect(summary.alerted).toBe(1);
    log.mockRestore();
  });

  it("alerts on unknown evidence past grace instead of swallowing", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { deps, calls } = makeDeps({
      loadEvidence: async () => {
        throw new Error("box unreachable");
      }
    });
    const summary = await sweepSuppressedSmsBackstop(deps);
    expect(summary.alerted).toBe(1);
    expect(calls.alerts).toHaveLength(1);
    log.mockRestore();
  });

  it("returns a failed pass when listing candidates throws", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { deps } = makeDeps({
      listCandidates: async () => {
        throw new Error("db down");
      }
    });
    const summary = await sweepSuppressedSmsBackstop(deps);
    expect(summary).toEqual({
      checked: 0,
      handled: 0,
      alerted: 0,
      waiting: 0,
      skipped: 0,
      failed: 1
    });
    log.mockRestore();
  });

  it("alerts a fallback-closed row with no owner recorded", async () => {
    const { deps, calls } = makeDeps({
      listCandidates: async () => [
        candidate({ suppressingRunIds: null, replyDecisionFinalAt: null })
      ],
      loadEvidence: async () => evidence({ runStatuses: [] })
    });
    const summary = await sweepSuppressedSmsBackstop(deps);
    expect(summary.alerted).toBe(1);
    expect(calls.telemetry[0].payload.suppressing_run_ids).toEqual([]);
    expect(calls.telemetry[0].payload.reason).toBe("no_owner_recorded");
  });

  it("defaults to the wall clock when nowMs is omitted", async () => {
    const { deps } = makeDeps({
      nowMs: undefined,
      listCandidates: async () => [
        candidate({
          createdAt: new Date(Date.now() - 20 * 60_000).toISOString(),
          replyDecisionFinalAt: new Date(Date.now() - 20 * 60_000).toISOString()
        })
      ]
    });
    const summary = await sweepSuppressedSmsBackstop(deps);
    expect(summary.alerted).toBe(1);
  });
});
