import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  decideSuppressedSmsBackstop,
  isSuppressedBackstopCandidate,
  SMS_SUPPRESSED_BACKSTOP_GRACE_MS,
  SMS_SUPPRESSED_BACKSTOP_MAX_WAIT_MS,
  SMS_SUPPRESSED_BACKSTOP_RECHECK_MS,
  SMS_SUPPRESSED_BACKSTOP_TELEMETRY,
  suppressedSmsBackstopRecheckAtMs,
  suppressedSmsCallControlIdsFromStepResults,
  suppressedSmsEmailTeamEvidence,
  suppressedSmsUncontestedStepCallControlIds,
  suppressedSmsVoiceSummaryTeamEvidence,
  sweepSuppressedSmsBackstop,
  VOICE_OWNER_SUMMARY_FAILED_EVENT,
  VOICE_OWNER_SUMMARY_SENT_EVENT,
  type SuppressedSmsBackstopDeps,
  type SuppressedSmsCandidate,
  type SuppressedSmsEmailEvidenceRow,
  type SuppressedSmsEvidence,
  type SuppressedSmsVoiceSummaryEvidenceRow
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
  return {
    leadReplied: false,
    teamAlerted: false,
    runs: [{ status: "failed", earliestClaimAt: null }],
    ...over
  };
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

  it("handled when an owning run completed normally, even with no send", () => {
    // A designed early end or skip finishes done with nothing to reply
    // or route. That completion is the handling, not a silent swallow.
    expect(
      decideSuppressedSmsBackstop(
        candidate(),
        evidence({ runs: [{ status: "done", earliestClaimAt: null }] }),
        NOW
      )
    ).toEqual({ action: "handled", reason: "run_completed" });
    // One normally completed owner is enough beside a failed owner.
    expect(
      decideSuppressedSmsBackstop(
        candidate(),
        evidence({
          runs: [
            { status: "failed", earliestClaimAt: null },
            { status: "done", earliestClaimAt: null }
          ]
        }),
        NOW
      )
    ).toEqual({ action: "handled", reason: "run_completed" });
  });

  it("waits when a completed owner has a still-active sibling owner", () => {
    // A done sibling must not claim the marker while another owning run
    // may still reply, route, or fail: the active sibling keeps the
    // usual run_active wait, and its timeout still alerts.
    const donePlusActive = evidence({
      runs: [
        { status: "done", earliestClaimAt: null },
        { status: "running", earliestClaimAt: null }
      ]
    });
    expect(decideSuppressedSmsBackstop(candidate(), donePlusActive, NOW)).toEqual({
      action: "wait",
      reason: "run_active"
    });
    const old = candidate({
      replyDecisionFinalAt: new Date(NOW - SMS_SUPPRESSED_BACKSTOP_MAX_WAIT_MS).toISOString()
    });
    expect(decideSuppressedSmsBackstop(old, donePlusActive, NOW)).toEqual({
      action: "alert",
      reason: "run_active_timeout"
    });
    // Inside grace the pair waits out grace like any active owner.
    const fresh = candidate({
      replyDecisionFinalAt: new Date(NOW - 60_000).toISOString()
    });
    expect(decideSuppressedSmsBackstop(fresh, donePlusActive, NOW)).toEqual({
      action: "wait",
      reason: "grace"
    });
  });

  it("waits when a completed owner has a parked sibling owner", () => {
    // Parked for a future resume past the max wait: the done sibling
    // does not end the wait early.
    const old = candidate({
      replyDecisionFinalAt: new Date(NOW - SMS_SUPPRESSED_BACKSTOP_MAX_WAIT_MS).toISOString()
    });
    const donePlusParked = evidence({
      runs: [
        { status: "done", earliestClaimAt: null },
        {
          status: "queued",
          earliestClaimAt: new Date(NOW + 2 * 60 * 60_000).toISOString()
        }
      ]
    });
    expect(decideSuppressedSmsBackstop(old, donePlusParked, NOW)).toEqual({
      action: "wait",
      reason: "run_active"
    });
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
    expect(decideSuppressedSmsBackstop(fallback, evidence({ runs: [] }), NOW)).toEqual({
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
        decideSuppressedSmsBackstop(candidate(), evidence({ runs: [{ status, earliestClaimAt: null }] }), NOW),
        status
      ).toEqual({ action: "wait", reason: "run_active" });
    }
  });

  it("alerts once a nonterminal run outlives the max wait", () => {
    const old = candidate({
      replyDecisionFinalAt: new Date(NOW - SMS_SUPPRESSED_BACKSTOP_MAX_WAIT_MS).toISOString()
    });
    expect(
      decideSuppressedSmsBackstop(old, evidence({ runs: [{ status: "awaiting_reply", earliestClaimAt: null }] }), NOW)
    ).toEqual({ action: "alert", reason: "run_active_timeout" });
  });

  it("waits past the max wait while a queued run is parked for a future resume", () => {
    // Sleep or quiet-hours park: decision 60 minutes ago, resume 2 hours
    // from now. The run is handling the text, so no owner page.
    const old = candidate({
      replyDecisionFinalAt: new Date(NOW - SMS_SUPPRESSED_BACKSTOP_MAX_WAIT_MS).toISOString()
    });
    const parked = evidence({
      runs: [
        {
          status: "queued",
          earliestClaimAt: new Date(NOW + 2 * 60 * 60_000).toISOString()
        }
      ]
    });
    expect(decideSuppressedSmsBackstop(old, parked, NOW)).toEqual({
      action: "wait",
      reason: "run_active"
    });
    // Overnight park: decision in the evening, resume next morning,
    // judged in the small hours.
    const evening = candidate({
      createdAt: "2026-12-18T02:00:00.000Z",
      replyDecisionFinalAt: "2026-12-18T02:00:00.000Z"
    });
    const overnight = evidence({
      runs: [{ status: "queued", earliestClaimAt: "2026-12-18T14:00:00.000Z" }]
    });
    expect(
      decideSuppressedSmsBackstop(evening, overnight, Date.parse("2026-12-18T08:00:00.000Z"))
    ).toEqual({ action: "wait", reason: "run_active" });
    // A terminal sibling run does not cancel the parked run's wait, and
    // the latest scheduled resume wins.
    const twoRuns = evidence({
      runs: [
        { status: "failed", earliestClaimAt: null },
        {
          status: "queued",
          earliestClaimAt: new Date(NOW + 30 * 60_000).toISOString()
        },
        {
          status: "queued",
          earliestClaimAt: new Date(NOW + 2 * 60 * 60_000).toISOString()
        }
      ]
    });
    expect(decideSuppressedSmsBackstop(old, twoRuns, NOW)).toEqual({
      action: "wait",
      reason: "run_active"
    });
  });

  it("gives a resumed run a full handling window after its scheduled resume", () => {
    // Decision 3 hours ago, resume 1 minute ago, run still queued for
    // claim: no immediate timeout alert. The window ends one max wait
    // after the resume, then a still-active run times out.
    const old = candidate({
      replyDecisionFinalAt: new Date(NOW - 3 * 60 * 60_000).toISOString()
    });
    const justResumed = evidence({
      runs: [
        {
          status: "queued",
          earliestClaimAt: new Date(NOW - 60_000).toISOString()
        }
      ]
    });
    expect(decideSuppressedSmsBackstop(old, justResumed, NOW)).toEqual({
      action: "wait",
      reason: "run_active"
    });
    const staleResume = evidence({
      runs: [
        {
          status: "queued",
          earliestClaimAt: new Date(NOW - SMS_SUPPRESSED_BACKSTOP_MAX_WAIT_MS).toISOString()
        }
      ]
    });
    expect(decideSuppressedSmsBackstop(old, staleResume, NOW)).toEqual({
      action: "alert",
      reason: "run_active_timeout"
    });
  });

  it("gives a just-woken run a full handling window after a long park", () => {
    // Decision 3 hours ago; the park's scheduled resume was a minute
    // ago. The claim cleared earliest_claim_at, but park_resume_at
    // kept the boundary, so no false page right after the wake.
    const old = candidate({
      replyDecisionFinalAt: new Date(NOW - 3 * 60 * 60_000).toISOString()
    });
    const justWoken = evidence({
      runs: [
        {
          status: "running",
          earliestClaimAt: null,
          parkResumeAt: new Date(NOW - 60_000).toISOString()
        }
      ]
    });
    expect(decideSuppressedSmsBackstop(old, justWoken, NOW)).toEqual({
      action: "wait",
      reason: "run_active"
    });
    // The recheck stays a bounded poll under the new deadline, and caps
    // at resume plus max wait when that lands inside the poll interval.
    expect(
      suppressedSmsBackstopRecheckAtMs(
        old,
        { action: "wait", reason: "run_active" },
        justWoken,
        NOW
      )
    ).toBe(NOW + SMS_SUPPRESSED_BACKSTOP_RECHECK_MS);
    const nearDeadline = evidence({
      runs: [
        {
          status: "running",
          earliestClaimAt: null,
          parkResumeAt: new Date(
            NOW - SMS_SUPPRESSED_BACKSTOP_MAX_WAIT_MS + 60_000
          ).toISOString()
        }
      ]
    });
    expect(decideSuppressedSmsBackstop(old, nearDeadline, NOW)).toEqual({
      action: "wait",
      reason: "run_active"
    });
    expect(
      suppressedSmsBackstopRecheckAtMs(
        old,
        { action: "wait", reason: "run_active" },
        nearDeadline,
        NOW
      )
    ).toBe(NOW + 60_000);
  });

  it("times out a woken run that makes no progress past the max wait", () => {
    // Scheduled resume was over a max wait ago and the run is still
    // nonterminal with no reply or alert: the timeout fires one max
    // wait after the resume, not never.
    const old = candidate({
      replyDecisionFinalAt: new Date(NOW - 3 * 60 * 60_000).toISOString()
    });
    const stuck = evidence({
      runs: [
        {
          status: "running",
          earliestClaimAt: null,
          parkResumeAt: new Date(
            NOW - SMS_SUPPRESSED_BACKSTOP_MAX_WAIT_MS - 60_000
          ).toISOString()
        }
      ]
    });
    expect(decideSuppressedSmsBackstop(old, stuck, NOW)).toEqual({
      action: "alert",
      reason: "run_active_timeout"
    });
  });

  it("repeated writes and re-claims cannot postpone the timeout", () => {
    // Regression: the deadline used to anchor on claimed_at/updated_at,
    // which ordinary row writes and stale-reclaim re-claims refresh, so
    // a stuck nonterminal run could push run_active_timeout forward
    // forever. The only anchors now are the decision and the scheduled
    // park resume, neither of which a write or re-claim moves: sweep
    // after sweep, the same stuck run waits until resume plus max wait
    // and then alerts, however often it was touched in between.
    const resumeMs = NOW - 3 * 60 * 60_000;
    const old = candidate({
      replyDecisionFinalAt: new Date(resumeMs - 2 * 60 * 60_000).toISOString()
    });
    const stuck = evidence({
      runs: [
        {
          status: "running",
          earliestClaimAt: null,
          parkResumeAt: new Date(resumeMs).toISOString()
        }
      ]
    });
    // Inside the post-wake window it waits; at and after resume plus
    // max wait it alerts, and later sweeps keep alerting.
    expect(
      decideSuppressedSmsBackstop(old, stuck, resumeMs + SMS_SUPPRESSED_BACKSTOP_MAX_WAIT_MS - 1)
    ).toEqual({ action: "wait", reason: "run_active" });
    for (const sweepMs of [
      resumeMs + SMS_SUPPRESSED_BACKSTOP_MAX_WAIT_MS,
      resumeMs + 2 * SMS_SUPPRESSED_BACKSTOP_MAX_WAIT_MS,
      NOW,
      NOW + 24 * 60 * 60_000
    ]) {
      expect(decideSuppressedSmsBackstop(old, stuck, sweepMs)).toEqual({
        action: "alert",
        reason: "run_active_timeout"
      });
    }
    // A run that was never parked gets no extension at all, however
    // recently it was claimed or written: no park boundary, plain cap.
    const neverParked = evidence({
      runs: [{ status: "running", earliestClaimAt: null, parkResumeAt: null }]
    });
    expect(decideSuppressedSmsBackstop(old, neverParked, NOW)).toEqual({
      action: "alert",
      reason: "run_active_timeout"
    });
  });

  it("keeps the post-wake window across an awaiting park", () => {
    // awaiting_call clears claimed_at and carries no schedule, but
    // park_resume_at still holds the wake boundary.
    const old = candidate({
      replyDecisionFinalAt: new Date(NOW - 3 * 60 * 60_000).toISOString()
    });
    const justParked = evidence({
      runs: [
        {
          status: "awaiting_call",
          earliestClaimAt: null,
          parkResumeAt: new Date(NOW - 60_000).toISOString()
        }
      ]
    });
    expect(decideSuppressedSmsBackstop(old, justParked, NOW)).toEqual({
      action: "wait",
      reason: "run_active"
    });
    const longParked = evidence({
      runs: [
        {
          status: "awaiting_call",
          earliestClaimAt: null,
          parkResumeAt: new Date(
            NOW - SMS_SUPPRESSED_BACKSTOP_MAX_WAIT_MS - 60_000
          ).toISOString()
        }
      ]
    });
    expect(decideSuppressedSmsBackstop(old, longParked, NOW)).toEqual({
      action: "alert",
      reason: "run_active_timeout"
    });
  });

  it("ignores unparseable or stale park anchors like a bad schedule", () => {
    const old = candidate({
      replyDecisionFinalAt: new Date(NOW - SMS_SUPPRESSED_BACKSTOP_MAX_WAIT_MS).toISOString()
    });
    for (const run of [
      {
        status: "running",
        earliestClaimAt: null,
        parkResumeAt: "not-a-date"
      },
      {
        status: "running",
        earliestClaimAt: null,
        parkResumeAt: new Date(NOW - 2 * SMS_SUPPRESSED_BACKSTOP_MAX_WAIT_MS).toISOString()
      }
    ]) {
      expect(decideSuppressedSmsBackstop(old, evidence({ runs: [run] }), NOW)).toEqual({
        action: "alert",
        reason: "run_active_timeout"
      });
    }
  });

  it("handled when a parked run later completes normally without a send", () => {
    const old = candidate({
      replyDecisionFinalAt: new Date(NOW - 3 * 60 * 60_000).toISOString()
    });
    // Terminal after the pause, even with a stale future schedule and a
    // fresh park boundary left on the row: no anchor extends a
    // terminal run.
    const done = evidence({
      runs: [
        {
          status: "done",
          earliestClaimAt: new Date(NOW + 2 * 60 * 60_000).toISOString(),
          parkResumeAt: new Date(NOW - 60_000).toISOString()
        }
      ]
    });
    expect(decideSuppressedSmsBackstop(old, done, NOW)).toEqual({
      action: "handled",
      reason: "run_completed"
    });
  });

  it("times out nonterminal runs with no future park past the max wait", () => {
    const old = candidate({
      replyDecisionFinalAt: new Date(NOW - SMS_SUPPRESSED_BACKSTOP_MAX_WAIT_MS).toISOString()
    });
    // Error retries re-queue with no future earliest_claim_at, and a
    // schedule only counts while queued: all of these stay under the cap.
    for (const run of [
      { status: "awaiting_reply", earliestClaimAt: null },
      { status: "running", earliestClaimAt: null },
      {
        status: "running",
        earliestClaimAt: new Date(NOW + 2 * 60 * 60_000).toISOString()
      },
      { status: "queued", earliestClaimAt: null },
      {
        status: "queued",
        earliestClaimAt: new Date(NOW - 2 * SMS_SUPPRESSED_BACKSTOP_MAX_WAIT_MS).toISOString()
      },
      { status: "queued", earliestClaimAt: "not-a-date" }
    ]) {
      expect(decideSuppressedSmsBackstop(old, evidence({ runs: [run] }), NOW), run.status).toEqual(
        { action: "alert", reason: "run_active_timeout" }
      );
    }
  });

  it("alerts when every owning run is terminal or gone with no reply or alert", () => {
    expect(
      decideSuppressedSmsBackstop(candidate(), evidence({ runs: [{ status: "failed", earliestClaimAt: null }] }), NOW)
    ).toEqual({ action: "alert", reason: "run_terminal" });
    expect(
      decideSuppressedSmsBackstop(
        candidate(),
        evidence({ runs: [{ status: "canceled", earliestClaimAt: null }] }),
        NOW
      )
    ).toEqual({ action: "alert", reason: "run_terminal" });
    expect(decideSuppressedSmsBackstop(candidate(), evidence({ runs: [] }), NOW)).toEqual({
      action: "alert",
      reason: "run_terminal"
    });
  });

  it("alerts when no owner was recorded", () => {
    expect(
      decideSuppressedSmsBackstop(
        candidate({ suppressingRunIds: [] }),
        evidence({ runs: [] }),
        NOW
      )
    ).toEqual({ action: "alert", reason: "no_owner_recorded" });
    expect(
      decideSuppressedSmsBackstop(
        candidate({ suppressingRunIds: null, replyDecisionFinalAt: null }),
        evidence({ runs: [] }),
        NOW
      )
    ).toEqual({ action: "alert", reason: "no_owner_recorded" });
  });

  it("anchors the parked wait on insert when the decision never went final", () => {
    const fallback = candidate({
      replyDecisionFinalAt: null,
      createdAt: new Date(NOW - SMS_SUPPRESSED_BACKSTOP_MAX_WAIT_MS).toISOString()
    });
    expect(
      decideSuppressedSmsBackstop(
        fallback,
        evidence({
          runs: [
            {
              status: "queued",
              earliestClaimAt: new Date(NOW + 2 * 60 * 60_000).toISOString()
            }
          ]
        }),
        NOW
      )
    ).toEqual({ action: "wait", reason: "run_active" });
  });

  it("alerts on an unparseable decision stamp even with a parked run", () => {
    expect(
      decideSuppressedSmsBackstop(
        candidate({ replyDecisionFinalAt: "not-a-date" }),
        evidence({
          runs: [
            {
              status: "queued",
              earliestClaimAt: new Date(NOW + 2 * 60 * 60_000).toISOString()
            }
          ]
        }),
        NOW
      )
    ).toEqual({ action: "alert", reason: "run_active_timeout" });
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

  it("stamps handled rows without alerting when the owning run completed", async () => {
    const { deps, calls } = makeDeps({
      loadEvidence: async () =>
        evidence({ runs: [{ status: "done", earliestClaimAt: null }] })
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
        c.id === "active" ? evidence({ runs: [{ status: "queued", earliestClaimAt: null }] }) : evidence()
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
      suppressedSmsBackstopRecheckAtMs(
        old,
        { action: "wait", reason: "run_active" },
        evidence({ runs: [{ status: "queued", earliestClaimAt: null }] }),
        NOW
      )
    ).toBe(NOW + 60_000);
    // No decision stamp: grace anchors on insert.
    const fallback = candidate({
      suppressingRunIds: null,
      replyDecisionFinalAt: null,
      createdAt: new Date(NOW - 60_000).toISOString()
    });
    expect(
      suppressedSmsBackstopRecheckAtMs(
        fallback,
        { action: "wait", reason: "grace" },
        evidence({ runs: [] }),
        NOW
      )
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

  it("waits on a parked run past the max wait with a bounded periodic recheck", async () => {
    const resumeMs = NOW + 2 * 60 * 60_000;
    const parked = evidence({
      runs: [{ status: "queued", earliestClaimAt: new Date(resumeMs).toISOString() }]
    });
    const { deps, calls } = makeDeps({
      listCandidates: async () => [
        candidate({
          replyDecisionFinalAt: new Date(
            NOW - SMS_SUPPRESSED_BACKSTOP_MAX_WAIT_MS
          ).toISOString()
        })
      ],
      loadEvidence: async () => parked
    });
    const summary = await sweepSuppressedSmsBackstop(deps);
    expect(summary.waiting).toBe(1);
    expect(calls.claimed).toHaveLength(0);
    expect(calls.alerts).toHaveLength(0);
    // The recheck passes decision plus max wait (already reached) but
    // stays a bounded poll, so the parked row cannot starve newer rows.
    expect(calls.waiting).toEqual([
      {
        id: candidate().id,
        recheckAtIso: new Date(NOW + SMS_SUPPRESSED_BACKSTOP_RECHECK_MS).toISOString()
      }
    ]);
    // Near the post-resume deadline the poll caps at resume plus max
    // wait, so the timeout alert is never delayed past it.
    const nearDeadline = candidate({
      replyDecisionFinalAt: new Date(NOW - 3 * 60 * 60_000).toISOString()
    });
    const soonResume = evidence({
      runs: [
        {
          status: "queued",
          earliestClaimAt: new Date(NOW - SMS_SUPPRESSED_BACKSTOP_MAX_WAIT_MS + 60_000).toISOString()
        }
      ]
    });
    expect(
      suppressedSmsBackstopRecheckAtMs(
        nearDeadline,
        { action: "wait", reason: "run_active" },
        soonResume,
        NOW
      )
    ).toBe(NOW + 60_000);
  });

  it("alerts unsuppress-race residue with no owner recorded", async () => {
    const { deps, calls } = makeDeps({
      listCandidates: async () => [
        candidate({ suppressingRunIds: null, suppressReply: false })
      ],
      loadEvidence: async () => evidence({ runs: [] })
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
      loadEvidence: async () => evidence({ runs: [] })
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

describe("email and voice-summary team evidence", () => {
  // The Dec 24/25 shape, synthetic: a partner referral text suppresses
  // the default reply, the owning Accept run parks for follow-up AI
  // calls, finishes the next morning, emails the owner the lead
  // summary, and the call summaries text a team member with a null
  // run_id. The run sends no SMS of its own, so SMS-only evidence
  // paged the owner about a lead that was already worked.
  const referral = () =>
    candidate({
      customerE164: "+13145550100",
      inboundText: "New referral: Pat Example, call (602) 555-0142 about selling.",
      createdAt: new Date(NOW - 20 * 60 * 60_000).toISOString(),
      replyDecisionFinalAt: new Date(NOW - 20 * 60 * 60_000).toISOString()
    });
  const teamEmails = ["owner@example.com", "agent@example.com"];
  const emailRow = (
    over: Partial<SuppressedSmsEmailEvidenceRow> = {}
  ): SuppressedSmsEmailEvidenceRow => ({
    businessId: referral().businessId,
    direction: "outbound",
    toEmail: "owner@example.com",
    ccEmail: null,
    subject: "Pat Example QT, Partner",
    bodyPreview: "Lead summary for Pat Example.",
    runId: RUN_ID,
    createdAt: new Date(NOW - 60_000).toISOString(),
    deletedAt: null,
    ...over
  });
  const summaryRow = (
    over: Partial<SuppressedSmsVoiceSummaryEvidenceRow> = {}
  ): SuppressedSmsVoiceSummaryEvidenceRow => ({
    businessId: referral().businessId,
    event: VOICE_OWNER_SUMMARY_SENT_EVENT,
    payload: { call_control_id: "call-1", notify_e164: "+16025550199" },
    createdAt: new Date(NOW - 2 * 60 * 60_000).toISOString(),
    ...over
  });

  it("counts the owning run's owner email after the referral text", () => {
    expect(suppressedSmsEmailTeamEvidence(referral(), [emailRow()], teamEmails)).toBe(true);
    // Case and cc lists do not matter.
    expect(
      suppressedSmsEmailTeamEvidence(
        referral(),
        [emailRow({ toEmail: "lead@example.com", ccEmail: "x@example.com, Agent@Example.com" })],
        teamEmails
      )
    ).toBe(true);
    // And the decision is handled, not run_terminal, once the parked
    // run has finished.
    const decision = decideSuppressedSmsBackstop(
      referral(),
      evidence({
        teamAlerted: suppressedSmsEmailTeamEvidence(referral(), [emailRow()], teamEmails),
        runs: [{ status: "done", earliestClaimAt: null, parkResumeAt: null }]
      }),
      NOW
    );
    expect(decision).toEqual({ action: "handled", reason: "team_alerted" });
  });

  it("counts a lead summary emailed outside the roster when it carries the lead's number", () => {
    expect(
      suppressedSmsEmailTeamEvidence(
        referral(),
        [
          emailRow({
            toEmail: "outside-agent@example.net",
            bodyPreview: "Call Pat at 602.555.0142 today."
          })
        ],
        teamEmails
      )
    ).toBe(true);
    // The sender relay number in the subject ties it too.
    expect(
      suppressedSmsEmailTeamEvidence(
        referral(),
        [emailRow({ toEmail: "outside-agent@example.net", subject: "Re: +1 314-555-0100" })],
        []
      )
    ).toBe(true);
  });

  it("ignores unrelated, early, foreign, inbound, and deleted email", () => {
    const rows = [
      // Unrelated later work: stranger recipient, no number from the text.
      emailRow({ toEmail: "stranger@example.net", subject: "Invoice", bodyPreview: "Paid." }),
      // Before the inbound text.
      emailRow({ createdAt: new Date(NOW - 21 * 60 * 60_000).toISOString() }),
      // Another run, another business.
      emailRow({ runId: "00000000-0000-4000-8000-0000000000cc" }),
      emailRow({ businessId: "00000000-0000-4000-8000-000000000002" }),
      // Inbound mail and a deleted send are not a team notice.
      emailRow({ direction: "inbound" }),
      emailRow({ deletedAt: new Date(NOW).toISOString() }),
      // Bare rows never count.
      emailRow({ runId: null }),
      emailRow({ createdAt: null }),
      emailRow({ createdAt: "not-a-date" }),
      emailRow({ businessId: null, direction: null, toEmail: null, subject: null, bodyPreview: null })
    ];
    expect(suppressedSmsEmailTeamEvidence(referral(), rows, teamEmails)).toBe(false);
    expect(suppressedSmsEmailTeamEvidence(referral(), [], teamEmails)).toBe(false);
    expect(
      suppressedSmsEmailTeamEvidence(
        candidate({ suppressingRunIds: null }),
        [emailRow()],
        teamEmails
      )
    ).toBe(false);
    expect(
      suppressedSmsEmailTeamEvidence(
        referral(),
        [emailRow({ toEmail: null, ccEmail: " ; " })],
        ["", "  "]
      )
    ).toBe(false);
    // No usable phone tie in the text and no team recipient: no count.
    expect(
      suppressedSmsEmailTeamEvidence(
        candidate({ customerE164: null, inboundText: "Please call me back." }),
        [emailRow({ toEmail: "stranger@example.net" })],
        teamEmails
      )
    ).toBe(false);
    expect(
      suppressedSmsEmailTeamEvidence(
        candidate({ customerE164: "+123", inboundText: "Please call me back." }),
        [emailRow({ toEmail: "stranger@example.net" })],
        teamEmails
      )
    ).toBe(false);
    // An unparseable inbound stamp cannot prove the email came after it.
    expect(
      suppressedSmsEmailTeamEvidence(
        candidate({ createdAt: "not-a-date" }),
        [emailRow()],
        teamEmails
      )
    ).toBe(false);
    expect(
      suppressedSmsVoiceSummaryTeamEvidence(candidate({ createdAt: "not-a-date" }), ["call-1"], [
        summaryRow()
      ])
    ).toBe(false);
    // Null subject and body preview carry no content tie.
    expect(
      suppressedSmsEmailTeamEvidence(
        referral(),
        [emailRow({ toEmail: "stranger@example.net", subject: null, bodyPreview: null })],
        teamEmails
      )
    ).toBe(false);
  });

  it("counts a delivered voice summary for a call the owning run placed", () => {
    expect(
      suppressedSmsVoiceSummaryTeamEvidence(referral(), ["call-1", "call-2"], [summaryRow()])
    ).toBe(true);
    // SMS failed but the email/push fallback delivered: team notified.
    expect(
      suppressedSmsVoiceSummaryTeamEvidence(
        referral(),
        ["call-1"],
        [
          summaryRow({
            event: VOICE_OWNER_SUMMARY_FAILED_EVENT,
            payload: { call_control_id: "call-1", fallback: "already_sent" }
          })
        ]
      )
    ).toBe(true);
  });

  it("ignores summaries for other calls and undelivered fallbacks", () => {
    const rows = [
      summaryRow({ payload: { call_control_id: "someone-elses-call" } }),
      summaryRow({
        event: VOICE_OWNER_SUMMARY_FAILED_EVENT,
        payload: { call_control_id: "call-1", fallback: "post_failed" }
      }),
      summaryRow({ event: "voice_something_else" }),
      summaryRow({ businessId: "00000000-0000-4000-8000-000000000002" }),
      summaryRow({ createdAt: new Date(NOW - 21 * 60 * 60_000).toISOString() }),
      summaryRow({ createdAt: null }),
      summaryRow({ payload: null }),
      summaryRow({ payload: { call_control_id: 42 } })
    ];
    expect(suppressedSmsVoiceSummaryTeamEvidence(referral(), ["call-1"], rows)).toBe(false);
    expect(suppressedSmsVoiceSummaryTeamEvidence(referral(), [], [summaryRow()])).toBe(false);
    expect(suppressedSmsVoiceSummaryTeamEvidence(referral(), ["", "  "], [summaryRow()])).toBe(
      false
    );
  });

  it("collects call ids from step results, folding blanks and duplicates", () => {
    expect(
      suppressedSmsCallControlIdsFromStepResults([
        { call_control_id: "call-1" },
        { call_control_id: " call-2 " },
        { call_control_id: "call-1" },
        { call_control_id: "" },
        { call_control_id: null },
        { outcome: "answered" },
        null,
        "call-3"
      ])
    ).toEqual(["call-1", "call-2"]);
  });

  it("still alerts when a parked run fails with no email or summary evidence", () => {
    const decision = decideSuppressedSmsBackstop(
      referral(),
      evidence({
        teamAlerted:
          suppressedSmsEmailTeamEvidence(referral(), [], teamEmails) ||
          suppressedSmsVoiceSummaryTeamEvidence(referral(), ["call-1"], []),
        runs: [{ status: "failed", earliestClaimAt: null, parkResumeAt: null }]
      }),
      NOW
    );
    expect(decision).toEqual({ action: "alert", reason: "run_terminal" });
  });

  it("drops step-result call ids another run claimed or owns", () => {
    const OTHER_RUN = "00000000-0000-4000-8000-0000000000cc";
    const uncontested = (
      over: Partial<Parameters<typeof suppressedSmsUncontestedStepCallControlIds>[0]> = {}
    ) =>
      suppressedSmsUncontestedStepCallControlIds({
        stepCallControlIds: ["call-1"],
        owningRunIds: [RUN_ID],
        stepClaims: [{ callControlId: "call-1", runId: RUN_ID }],
        sessionOwners: [{ callControlId: "call-1", ownerRunId: null }],
        ...over
      });
    // The unowned finished partner call recorded only by the owning
    // run still counts, so its summary is handled evidence.
    expect(uncontested()).toEqual(["call-1"]);
    expect(
      suppressedSmsVoiceSummaryTeamEvidence(referral(), uncontested(), [summaryRow()])
    ).toBe(true);
    // Two runs racing the same unlinked call both recorded it: the
    // id is contested and counts for NEITHER lead, so this lead
    // alerts instead of borrowing the other referral's summary.
    const raced = uncontested({
      stepClaims: [
        { callControlId: "call-1", runId: RUN_ID },
        { callControlId: "call-1", runId: OTHER_RUN }
      ]
    });
    expect(raced).toEqual([]);
    expect(suppressedSmsVoiceSummaryTeamEvidence(referral(), raced, [summaryRow()])).toBe(
      false
    );
    // A session flow_run-linked outside the owning set is another
    // referral's call however the id got recorded here; linked to
    // an owning run is fine.
    expect(
      uncontested({ sessionOwners: [{ callControlId: "call-1", ownerRunId: OTHER_RUN }] })
    ).toEqual([]);
    expect(
      uncontested({ sessionOwners: [{ callControlId: "call-1", ownerRunId: RUN_ID }] })
    ).toEqual(["call-1"]);
    // An unattributable claim row contests; claims and owners for
    // other calls do not. Blanks and duplicates fold.
    expect(uncontested({ stepClaims: [{ callControlId: "call-1", runId: null }] })).toEqual(
      []
    );
    expect(
      uncontested({
        stepCallControlIds: [" call-1 ", "call-1", ""],
        stepClaims: [{ callControlId: "call-2", runId: OTHER_RUN }],
        sessionOwners: [{ callControlId: "call-2", ownerRunId: OTHER_RUN }]
      })
    ).toEqual(["call-1"]);
  });

  it("worker queries email_log on both residency arms and ties summaries by call", () => {
    const worker = readFileSync(
      new URL("../supabase/functions/sms-inbound-worker/index.ts", import.meta.url),
      "utf8"
    );
    // Email evidence: box read for vps tenants, central otherwise, both
    // scoped to the owning runs at or after the inbound text.
    expect(worker).toContain('table: "email_log"');
    expect(worker).toContain('.from("email_log")');
    expect(worker).toContain('.from("business_members")');
    // Voice summaries tie through the session flow_run link and the
    // bridge's durable summary log, never a bare run stamp.
    expect(worker).toContain('.from("voice_handoff_sessions")');
    expect(worker).toContain('"context->flow_run->>run_id"');
    expect(worker).toContain('"payload->>call_control_id"');
    expect(worker).toContain("suppressedSmsEmailTeamEvidence(");
    expect(worker).toContain("suppressedSmsVoiceSummaryTeamEvidence(");
    // Step-result call ids pass the contested-claim filter, with
    // claim and session-owner lookups scoped to this business and
    // errors thrown so genuine unhandled leads still alert.
    expect(worker).toContain("suppressedSmsUncontestedStepCallControlIds({");
    expect(worker).toContain('.eq("result->>call_control_id", callControlId)');
    expect(worker).toContain("backstop call claim lookup");
    expect(worker).toContain("backstop call session owner lookup");
  });
});

describe("park_resume_at migration contract", () => {
  const sql = readFileSync(
    new URL(
      "../supabase/migrations/20261222200011_ai_flow_runs_park_resume_at.sql",
      import.meta.url
    ),
    "utf8"
  );

  it("clamps a future boundary to the wake time on early wake", () => {
    // Goal jump / teammate reopen clears earliest_claim_at while the
    // scheduled resume is still future; the trigger must move the
    // boundary to now on that one park-to-clear transition.
    expect(sql).toContain("old.earliest_claim_at is not null");
    expect(sql).toContain("new.earliest_claim_at is null");
    expect(sql).toContain("old.park_resume_at > now()");
    expect(sql).toContain("new.park_resume_at := now()");
  });

  it("backfills parked runs and stamps active runs once", () => {
    expect(sql).toContain("set park_resume_at = earliest_claim_at");
    expect(sql).toContain("set park_resume_at = now()");
    expect(sql).toContain("'awaiting_call'");
  });

  it("an early-woken run times out from the clamped wake boundary", () => {
    // Decision 3 hours ago; scheduled resume was 2 hours in the
    // future, but the run woke early 61 minutes ago and the trigger
    // clamped park_resume_at to the wake. The timeout must fire now,
    // not wait for the skipped future resume plus the max wait.
    const old = candidate({
      replyDecisionFinalAt: new Date(NOW - 3 * 60 * 60_000).toISOString()
    });
    const earlyWoken = evidence({
      runs: [
        {
          status: "running",
          earliestClaimAt: null,
          parkResumeAt: new Date(
            NOW - SMS_SUPPRESSED_BACKSTOP_MAX_WAIT_MS - 60_000
          ).toISOString()
        }
      ]
    });
    expect(decideSuppressedSmsBackstop(old, earlyWoken, NOW)).toEqual({
      action: "alert",
      reason: "run_active_timeout"
    });
  });
});
