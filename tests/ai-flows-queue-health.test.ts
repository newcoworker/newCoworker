import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));
vi.mock("@/lib/db/system-logs", () => ({
  recordSystemLog: vi.fn(async () => undefined)
}));
vi.mock("@/lib/notifications/dispatch", () => ({
  dispatchUrgentNotification: vi.fn(async () => ({ results: [] }))
}));

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { recordSystemLog } from "@/lib/db/system-logs";
import { dispatchUrgentNotification } from "@/lib/notifications/dispatch";
import {
  INCIDENT_ERROR_STREAK,
  INCIDENT_STREAK_WINDOW_MS,
  INCIDENT_UNCLEARED_ESCALATION_MS,
  sweepQueueHealth
} from "@/lib/ai-flows/queue-health";

const QUEUE_STUCK_EVENT = "aiflow_queue_stuck";
const QUEUE_CLEAR_EVENT = "aiflow_queue_stuck_clear";
const QUEUE_PENDING_EVENT = "aiflow_queue_stuck_pending";
const QUEUE_PENDING_CLEAR_EVENT = "aiflow_queue_stuck_pending_clear";
const CALENDAR_BURST_EVENT = "aiflow_calendar_precheck_burst";
const CALENDAR_CLEAR_EVENT = "aiflow_calendar_precheck_burst_clear";
/** KYP Ads: email and the dashboard only. */
const KYP_ADS_BUSINESS_ID = "056034a7-e84c-444d-8d15-747eeb1fa899";

const NOW = new Date("2026-10-31T16:00:00.000Z");
const BIZ = "11111111-1111-4111-8111-111111111111";
const BIZ_2 = "22222222-2222-4222-8222-222222222222";
const CLAIM = "2026-10-31T15:00:00.000Z";
/** 60 minutes before NOW. Matches QUEUE_STUCK_REALERT_COOLDOWN_MS. */
const COOLDOWN_AGO = "2026-10-31T15:00:00.000Z";
/** Inside the 60 minute cooldown. */
const CLEARED_RECENTLY = "2026-10-31T15:10:00.000Z";
/** Outside the 60 minute cooldown. */
const CLEARED_LONG_AGO = "2026-10-31T14:00:00.000Z";
/** Inside two 5 minute sweeps of NOW, so a pending log still counts as confirmation 1. */
const RECENT = "2026-10-31T15:56:00.000Z";

type RpcResult = { data?: unknown; error?: { message?: string } | null };

function db(handlers: Record<string, (args: Record<string, unknown>) => RpcResult | Promise<RpcResult>>) {
  return {
    rpc: async (fn: string, args: Record<string, unknown> = {}) => {
      const handler = handlers[fn];
      if (handler) return handler(args);
      if (fn === "ai_flow_queue_health_try_lock" || fn === "ai_flow_queue_health_unlock") {
        return { data: true, error: null };
      }
      if (fn === "ai_flow_runs_still_stuck") {
        const ids = Array.isArray(args.p_run_ids) ? args.p_run_ids : [];
        return {
          data: ids
            .filter((id): id is string => typeof id === "string")
            .map((id) => ({ run_id: id, claim_at: CLAIM })),
          error: null
        };
      }
      return { data: [], error: null };
    }
  };
}

const quiet = db({
  ai_flow_stuck_queues: () => ({ data: 7, error: null }),
  ai_flow_calendar_precheck_bursts: () => ({ data: null, error: null }),
  ai_flow_health_incident_state: () => ({ data: { kind: "queue" }, error: null })
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(createSupabaseServiceClient).mockResolvedValue(quiet as never);
});

describe("sweepQueueHealth", () => {
  it("alerts a newly stuck queue and a calendar burst, and stays quiet when already open", async () => {
    const client = db({
      ai_flow_stuck_queues: () => ({
        data: [
          { business_id: BIZ, run_id: "run-1", claim_at: CLAIM },
          { business_id: KYP_ADS_BUSINESS_ID, run_id: "run-k", claim_at: CLAIM },
          { business_id: "skip-me" },
          { run_id: "no-biz", claim_at: CLAIM },
          { business_id: BIZ, run_id: "no-claim" },
          { business_id: BIZ, run_id: "bad-time", claim_at: "nope" }
        ],
        error: null
      }),
      ai_flow_calendar_precheck_bursts: () => ({
        data: [
          { business_id: BIZ, failure_count: "12" },
          { failure_count: 4 }
        ],
        error: null
      }),
      ai_flow_health_incident_state: () => ({
        data: [
          { kind: "queue", event: QUEUE_STUCK_EVENT },
          { business_id: "other", kind: "nope", event: "nope" },
          { business_id: "other", kind: "calendar", event: 4 },
          { business_id: "ignored", kind: "queue", event: 4 },
          { business_id: BIZ, kind: "queue", event: QUEUE_PENDING_EVENT, event_at: RECENT, run_id: "run-1" },
          {
            business_id: KYP_ADS_BUSINESS_ID,
            kind: "queue",
            event: QUEUE_PENDING_EVENT,
            event_at: RECENT,
            run_id: "run-k",
            clear_at: ""
          }
        ],
        error: null
      })
    });
    const summary = await sweepQueueHealth({ now: NOW, client });
    expect(summary.stuck).toBe(2);
    expect(summary.queueAlerted).toBe(2);
    expect(summary.calendarAlerted).toBe(1);
    expect(summary.errors).toEqual([`stuck queue ${BIZ}: claim time is not a timestamp`]);
    const queueCall = vi.mocked(dispatchUrgentNotification).mock.calls.find(
      (call) => call[0].kind === "aiflow_queue_stuck"
    );
    expect(queueCall?.[0].emailAndDashboardOnly).toBe(false);
    expect(queueCall?.[0].summary.startsWith("Warning:")).toBe(true);
    expect(queueCall?.[0].payload).toEqual(expect.objectContaining({ severity: "warn", streak: 1, escalated: false }));
    expect(queueCall?.[0].emailTemplate?.("en").subject.startsWith("Warning:")).toBe(true);
    expect(queueCall?.[0].emailTemplate?.("en").body).toContain("60 minutes");
    expect(queueCall?.[0].emailTemplate?.("en").body).not.toContain("still failing");
    expect(queueCall?.[0].emailTemplate?.("es").subject).toContain("Advertencia:");
    expect(queueCall?.[0].emailTemplate?.("es").subject).toContain("atascada");
    const kyp = vi.mocked(dispatchUrgentNotification).mock.calls.find(
      (call) => call[0].businessId === KYP_ADS_BUSINESS_ID
    );
    expect(kyp?.[0].emailAndDashboardOnly).toBe(true);
    expect(kyp?.[0].summary.startsWith("Warning:")).toBe(true);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        event: QUEUE_STUCK_EVENT,
        level: "warn",
        payload: expect.objectContaining({ streak: 1, severity: "warn", escalated: false })
      })
    );
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: KYP_ADS_BUSINESS_ID,
        event: QUEUE_STUCK_EVENT,
        level: "warn"
      })
    );
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        event: CALENDAR_BURST_EVENT,
        level: "warn",
        payload: expect.objectContaining({ streak: 1, severity: "warn", escalated: false })
      })
    );
    const calendarCall = vi.mocked(dispatchUrgentNotification).mock.calls.find(
      (call) => call[0].kind === "aiflow_calendar_precheck_burst"
    );
    expect(calendarCall?.[0].emailTemplate?.("en").body).toContain("12 times");
    expect(calendarCall?.[0].emailTemplate?.("es").ctaPath).toBe("/dashboard/integrations");
  });

  it("does not page again while the incident is open, and clears it once the condition ends", async () => {
    const open = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }],
        error: null
      }),
      ai_flow_calendar_precheck_bursts: () => ({
        data: [{ business_id: BIZ, failure_count: 10 }],
        error: null
      }),
      ai_flow_health_incident_state: () => ({
        data: [
          { business_id: BIZ, kind: "queue", event: QUEUE_STUCK_EVENT },
          { business_id: BIZ, kind: "calendar", event: CALENDAR_BURST_EVENT },
          { business_id: "healed-q", kind: "queue", event: QUEUE_STUCK_EVENT },
          { business_id: "healed-c", kind: "calendar", event: CALENDAR_BURST_EVENT },
          { business_id: "already", kind: "queue", event: QUEUE_CLEAR_EVENT }
        ],
        error: null
      })
    });
    const summary = await sweepQueueHealth({ now: NOW, client: open });
    expect(summary.queueAlerted).toBe(0);
    expect(summary.calendarAlerted).toBe(0);
    expect(summary.queueCleared).toBe(1);
    expect(summary.calendarCleared).toBe(1);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: "healed-q", event: QUEUE_CLEAR_EVENT, level: "info" })
    );
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: "healed-c",
        event: CALENDAR_CLEAR_EVENT,
        level: "info"
      })
    );
  });

  it("does not clear an open incident when the read that would prove it failed", async () => {
    const client = db({
      ai_flow_stuck_queues: () => ({ data: null, error: { message: "stuck down" } }),
      ai_flow_calendar_precheck_bursts: () => ({ data: null, error: {} }),
      ai_flow_health_incident_state: () => ({
        data: [{ business_id: BIZ, kind: "queue", event: QUEUE_STUCK_EVENT }],
        error: null
      })
    });
    const summary = await sweepQueueHealth({ now: NOW, client });
    expect(summary.queueCleared).toBe(0);
    expect(summary.errors).toEqual([
      "stuck queues: stuck down",
      "calendar bursts: ai_flow_calendar_precheck_bursts"
    ]);
    expect(recordSystemLog).not.toHaveBeenCalled();
  });

  it("stops before alerting when the incident read fails, and reports a thrown read", async () => {
    const failed = db({
      ai_flow_stuck_queues: () => ({ data: [], error: null }),
      ai_flow_calendar_precheck_bursts: () => ({ data: [], error: null }),
      ai_flow_health_incident_state: () => {
        throw "state down";
      }
    });
    const summary = await sweepQueueHealth({ now: NOW, client: failed });
    expect(summary.errors).toEqual(["incident state: state down"]);
    expect(summary.queueAlerted).toBe(0);
    const thrown = db({
      ai_flow_stuck_queues: () => {
        throw new Error("rpc blew up");
      },
      ai_flow_calendar_precheck_bursts: () => ({
        data: [{ business_id: BIZ, failure_count: "nope" }],
        error: null
      }),
      ai_flow_health_incident_state: () => ({ data: [], error: null })
    });
    const again = await sweepQueueHealth({ now: NOW, client: thrown });
    expect(again.errors).toContain("stuck queues: rpc blew up");
    expect(again.calendarBursts).toBe(0);
  });

  it("records an alert failure and still clears nothing for that business", async () => {
    vi.mocked(dispatchUrgentNotification)
      .mockRejectedValueOnce(new Error("notify down"))
      .mockRejectedValueOnce("notify string")
      .mockRejectedValueOnce(new Error("calendar down"))
      .mockRejectedValueOnce("calendar string");
    const client = db({
      ai_flow_stuck_queues: () => ({
        data: [
          { business_id: BIZ, run_id: "run-1", claim_at: CLAIM },
          { business_id: BIZ_2, run_id: "run-2", claim_at: CLAIM }
        ],
        error: null
      }),
      ai_flow_calendar_precheck_bursts: () => ({
        data: [
          { business_id: BIZ, failure_count: 11 },
          { business_id: BIZ_2, failure_count: 11 }
        ],
        error: null
      }),
      ai_flow_health_incident_state: () => ({
        data: [
          { business_id: BIZ, kind: "queue", event: QUEUE_PENDING_EVENT, event_at: RECENT, run_id: "run-1" },
          { business_id: BIZ_2, kind: "queue", event: QUEUE_PENDING_EVENT, event_at: RECENT, run_id: "run-2" }
        ],
        error: null
      })
    });
    const summary = await sweepQueueHealth({ now: NOW, client });
    expect(summary.queueAlerted).toBe(0);
    expect(summary.calendarAlerted).toBe(0);
    expect(summary.errors).toEqual([
      `queue alert ${BIZ}: notify down`,
      `queue alert ${BIZ_2}: notify string`,
      `calendar alert ${BIZ}: calendar down`,
      `calendar alert ${BIZ_2}: calendar string`
    ]);
    expect(recordSystemLog).not.toHaveBeenCalled();
  });

  it("records a first observation and does not alert until the next sweep", async () => {
    const client = db({
      ai_flow_stuck_queues: () => ({
        data: [
          { business_id: BIZ, run_id: "run-1", claim_at: CLAIM },
          { business_id: BIZ_2, run_id: "run-2", claim_at: CLAIM }
        ],
        error: null
      }),
      ai_flow_health_incident_state: () => ({
        data: [
          { business_id: BIZ_2, kind: "queue", event: QUEUE_CLEAR_EVENT },
          { business_id: "quiet", kind: "calendar", event: CALENDAR_CLEAR_EVENT }
        ],
        error: null
      })
    });
    const summary = await sweepQueueHealth({ now: NOW, client });
    expect(summary.stuck).toBe(2);
    expect(summary.queuePending).toBe(2);
    expect(summary.queueAlerted).toBe(0);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        event: QUEUE_PENDING_EVENT,
        level: "info",
        payload: expect.objectContaining({ confirmations_required: 2, minutes: 60 })
      })
    );
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: BIZ_2, event: QUEUE_PENDING_EVENT, level: "info" })
    );
  });

  it("uses the rechecked claim time and skips a run that is no longer stuck", async () => {
    const client = db({
      ai_flow_stuck_queues: () => ({
        data: [
          { business_id: BIZ, run_id: "run-1", claim_at: CLAIM },
          { business_id: BIZ_2, run_id: "run-2", claim_at: CLAIM }
        ],
        error: null
      }),
      ai_flow_runs_still_stuck: () => ({
        data: {
          run_id: "run-1",
          claim_at: "2026-10-31T15:30:00.000Z"
        },
        error: null
      }),
      ai_flow_health_incident_state: () => ({
        data: [
          {
            business_id: BIZ,
            kind: "queue",
            event: QUEUE_PENDING_EVENT,
            event_at: RECENT,
            run_id: "run-1",
            alert_minutes: "20"
          },
          { business_id: BIZ_2, kind: "queue", event: QUEUE_STUCK_EVENT },
          { business_id: "waiting", kind: "queue", event: QUEUE_PENDING_EVENT }
        ],
        error: null
      })
    });
    const summary = await sweepQueueHealth({ now: NOW, client });
    expect(summary.stuck).toBe(1);
    expect(summary.queueRecheckSkipped).toBe(1);
    expect(summary.queueAlerted).toBe(1);
    expect(summary.queueCleared).toBe(1);
    const queueCall = vi.mocked(dispatchUrgentNotification).mock.calls.find(
      (call) => call[0].kind === "aiflow_queue_stuck"
    );
    expect(queueCall?.[0].businessId).toBe(BIZ);
    expect(queueCall?.[0].emailTemplate?.("en").body).toContain("30 minutes");
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: BIZ_2, event: QUEUE_CLEAR_EVENT, level: "info" })
    );
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: "waiting",
        event: QUEUE_PENDING_CLEAR_EVENT,
        level: "info"
      })
    );
  });

  it("does not alert or clear when the recheck fails", async () => {
    const broken = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }],
        error: null
      }),
      ai_flow_runs_still_stuck: () => ({ data: null, error: {} }),
      ai_flow_health_incident_state: () => ({
        data: [{ business_id: BIZ, kind: "queue", event: QUEUE_STUCK_EVENT }],
        error: null
      })
    });
    const summary = await sweepQueueHealth({ now: NOW, client: broken });
    expect(summary.queueAlerted).toBe(0);
    expect(summary.queueCleared).toBe(0);
    expect(summary.errors).toEqual(["stuck recheck: ai_flow_runs_still_stuck"]);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();

    const thrown = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }],
        error: null
      }),
      ai_flow_runs_still_stuck: () => {
        throw "recheck string";
      },
      ai_flow_health_incident_state: () => ({
        data: [{ business_id: BIZ, kind: "queue", event: QUEUE_PENDING_EVENT }],
        error: null
      })
    });
    const again = await sweepQueueHealth({ now: NOW, client: thrown });
    expect(again.errors).toEqual(["stuck recheck: recheck string"]);
    expect(again.queueCleared).toBe(0);
    expect(recordSystemLog).not.toHaveBeenCalled();
  });

  it("ignores a recheck row that is not a run and a claim time that is not a timestamp", async () => {
    const client = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }],
        error: null
      }),
      ai_flow_runs_still_stuck: () => ({
        data: [
          { claim_at: CLAIM },
          { run_id: 4, claim_at: CLAIM },
          { run_id: "run-1", claim_at: "nope" }
        ],
        error: null
      }),
      ai_flow_health_incident_state: () => ({
        data: [{ business_id: BIZ, kind: "queue", event: QUEUE_STUCK_EVENT }],
        error: null
      })
    });
    const summary = await sweepQueueHealth({ now: NOW, client });
    expect(summary.stuck).toBe(0);
    expect(summary.queueCleared).toBe(0);
    expect(summary.queueAlerted).toBe(0);
    expect(summary.errors).toEqual([`stuck queue ${BIZ}: claim time is not a timestamp`]);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  function sameRunPending(businessId: string, runId: string, extra: Record<string, unknown>) {
    return {
      business_id: businessId,
      kind: "queue",
      event: QUEUE_PENDING_EVENT,
      event_at: RECENT,
      run_id: runId,
      alert_run_id: runId,
      ...extra
    };
  }

  it("suppresses a new alert inside the cooldown unless the age grew by 30 minutes", async () => {
    const suppressed = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }],
        error: null
      }),
      ai_flow_health_incident_state: () => ({
        data: [sameRunPending(BIZ, "run-1", { clear_at: CLEARED_RECENTLY, alert_minutes: 40 })]
      })
    });
    const quiet = await sweepQueueHealth({ now: NOW, client: suppressed });
    expect(quiet.queueSuppressed).toBe(1);
    expect(quiet.queueAlerted).toBe(0);
    expect(quiet.stuck).toBe(1);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
    expect(recordSystemLog).not.toHaveBeenCalled();

    const noBaseline = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }],
        error: null
      }),
      ai_flow_health_incident_state: () => ({
        data: [sameRunPending(BIZ, "run-1", { clear_at: CLEARED_RECENTLY, alert_minutes: "nope" })]
      })
    });
    const held = await sweepQueueHealth({ now: NOW, client: noBaseline });
    expect(held.queueSuppressed).toBe(1);
    expect(held.queueAlerted).toBe(0);

    const grown = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }],
        error: null
      }),
      ai_flow_health_incident_state: () => ({
        data: [sameRunPending(BIZ, "run-1", { clear_at: CLEARED_RECENTLY, alert_minutes: 20 })]
      })
    });
    const paged = await sweepQueueHealth({ now: NOW, client: grown });
    expect(paged.queueAlerted).toBe(1);
    expect(paged.queueSuppressed).toBe(0);

    const expired = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ_2, run_id: "run-2", claim_at: CLAIM }],
        error: null
      }),
      ai_flow_health_incident_state: () => ({
        data: [sameRunPending(BIZ_2, "run-2", { clear_at: CLEARED_LONG_AGO, alert_minutes: 40 })]
      })
    });
    const afterCooldown = await sweepQueueHealth({ now: NOW, client: expired });
    expect(afterCooldown.queueAlerted).toBe(1);

    const boundary = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }],
        error: null
      }),
      ai_flow_health_incident_state: () => ({
        data: [sameRunPending(BIZ, "run-1", { clear_at: COOLDOWN_AGO, alert_minutes: 90 })]
      })
    });
    const atBoundary = await sweepQueueHealth({ now: NOW, client: boundary });
    expect(atBoundary.queueAlerted).toBe(1);

    const badClear = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }],
        error: null
      }),
      ai_flow_health_incident_state: () => ({
        data: [sameRunPending(BIZ, "run-1", { clear_at: "nope", alert_minutes: 90 })]
      })
    });
    const ignoredClear = await sweepQueueHealth({ now: NOW, client: badClear });
    expect(ignoredClear.queueAlerted).toBe(1);

    const otherRun = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }],
        error: null
      }),
      ai_flow_health_incident_state: () => ({
        data: [
          sameRunPending(BIZ, "run-1", {
            clear_at: CLEARED_RECENTLY,
            alert_minutes: 90,
            alert_run_id: "some-other-run"
          })
        ]
      })
    });
    const notMuted = await sweepQueueHealth({ now: NOW, client: otherRun });
    expect(notMuted.queueAlerted).toBe(1);
    expect(notMuted.queueSuppressed).toBe(0);
  });

  it("pages a reclaim crash loop inside the cooldown, because last_reclaim_at does not grow", async () => {
    // last_reclaim_at is a few minutes old. The previous alert recorded a
    // similar age. 3 is not 30 past 4, so the age escape stays closed, and
    // the 60 minute cooldown would mute the crash loop reclaim paging exists
    // to catch. An age row with the same clock stays quiet.
    const recentReclaim = "2026-10-31T15:57:00.000Z";
    const crashLoop = db({
      ai_flow_stuck_queues: () => ({
        data: [
          {
            business_id: BIZ,
            run_id: "run-1",
            claim_at: recentReclaim,
            reason: "reclaims",
            reclaims: 5
          }
        ]
      }),
      ai_flow_runs_still_stuck: () => ({
        data: [
          {
            run_id: "run-1",
            claim_at: recentReclaim,
            reason: "reclaims",
            reclaims: 5
          }
        ]
      }),
      ai_flow_health_incident_state: () => ({
        data: [sameRunPending(BIZ, "run-1", { clear_at: CLEARED_RECENTLY, alert_minutes: 4 })]
      })
    });
    const resumed = await sweepQueueHealth({ now: NOW, client: crashLoop });
    expect(resumed.queueSuppressed).toBe(0);
    expect(resumed.queueAlerted).toBe(1);
    expect(resumed.stuck).toBe(1);
    const call = vi.mocked(dispatchUrgentNotification).mock.calls.find(
      (entry) => entry[0].kind === "aiflow_queue_stuck"
    );
    expect(call?.[0].summary).toContain("restarted 5 times");

    vi.mocked(dispatchUrgentNotification).mockClear();
    const stillAging = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: recentReclaim }]
      }),
      ai_flow_runs_still_stuck: () => ({
        data: [{ run_id: "run-1", claim_at: recentReclaim }]
      }),
      ai_flow_health_incident_state: () => ({
        data: [sameRunPending(BIZ, "run-1", { clear_at: CLEARED_RECENTLY, alert_minutes: 4 })]
      })
    });
    const muted = await sweepQueueHealth({ now: NOW, client: stillAging });
    expect(muted.queueSuppressed).toBe(1);
    expect(muted.queueAlerted).toBe(0);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  it("treats an old pending log as confirmation only when it names the same run", async () => {
    const noStamp = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }],
        error: null
      }),
      ai_flow_health_incident_state: () => ({
        data: [
          {
            business_id: BIZ,
            kind: "queue",
            event: QUEUE_PENDING_EVENT,
            event_at: "",
            run_id: "old-run"
          }
        ]
      })
    });
    const missingTime = await sweepQueueHealth({ now: NOW, client: noStamp });
    expect(missingTime.queuePending).toBe(1);
    expect(missingTime.queueAlerted).toBe(0);

    const staleOther = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }],
        error: null
      }),
      ai_flow_health_incident_state: () => ({
        data: [
          {
            business_id: BIZ,
            kind: "queue",
            event: QUEUE_PENDING_EVENT,
            event_at: "2026-10-31T12:00:00.000Z",
            run_id: "old-run"
          }
        ]
      })
    });
    const again = await sweepQueueHealth({ now: NOW, client: staleOther });
    expect(again.queuePending).toBe(1);
    expect(again.queueAlerted).toBe(0);

    const badTime = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }],
        error: null
      }),
      ai_flow_health_incident_state: () => ({
        data: [
          {
            business_id: BIZ,
            kind: "queue",
            event: QUEUE_PENDING_EVENT,
            event_at: "nope",
            run_id: "old-run"
          }
        ]
      })
    });
    const skipped = await sweepQueueHealth({ now: NOW, client: badTime });
    expect(skipped.queuePending).toBe(1);
    expect(skipped.queueAlerted).toBe(0);

    const sameRun = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }],
        error: null
      }),
      ai_flow_health_incident_state: () => ({
        data: [
          {
            business_id: BIZ,
            kind: "queue",
            event: QUEUE_PENDING_EVENT,
            event_at: "2026-10-31T12:00:00.000Z",
            run_id: "run-1"
          }
        ]
      })
    });
    const tooOld = await sweepQueueHealth({ now: NOW, client: sameRun });
    expect(tooOld.queuePending).toBe(1);
    expect(tooOld.queueAlerted).toBe(0);

    const sameRunRecent = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }],
        error: null
      }),
      ai_flow_health_incident_state: () => ({
        data: [
          {
            business_id: BIZ,
            kind: "queue",
            event: QUEUE_PENDING_EVENT,
            event_at: "2026-10-31T15:30:00.000Z",
            run_id: "run-1"
          }
        ]
      })
    });
    const confirmed = await sweepQueueHealth({ now: NOW, client: sameRunRecent });
    expect(confirmed.queueAlerted).toBe(1);

    const sameRunNoTime = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }],
        error: null
      }),
      ai_flow_health_incident_state: () => ({
        data: [
          {
            business_id: BIZ,
            kind: "queue",
            event: QUEUE_PENDING_EVENT,
            event_at: "",
            run_id: "run-1"
          }
        ]
      })
    });
    const unnamed = await sweepQueueHealth({ now: NOW, client: sameRunNoTime });
    expect(unnamed.queuePending).toBe(1);
    expect(unnamed.queueAlerted).toBe(0);

    const recentOther = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ_2, run_id: "run-2", claim_at: CLAIM }],
        error: null
      }),
      ai_flow_health_incident_state: () => ({
        data: [
          {
            business_id: BIZ_2,
            kind: "queue",
            event: QUEUE_PENDING_EVENT,
            event_at: RECENT,
            run_id: "not-this-run"
          }
        ]
      })
    });
    const fresh = await sweepQueueHealth({ now: NOW, client: recentOther });
    expect(fresh.queueAlerted).toBe(1);
  });

  it("pages a run that keeps restarting, and skips when the sweep lease is held", async () => {
    const firstRestart = db({
      ai_flow_stuck_queues: () => ({
        data: [
          {
            business_id: BIZ,
            run_id: "run-1",
            claim_at: CLAIM,
            reason: "reclaims",
            reclaims: 4
          }
        ]
      }),
      ai_flow_runs_still_stuck: () => ({
        data: [{ run_id: "run-1", claim_at: CLAIM, reason: "reclaims" }]
      }),
      ai_flow_health_incident_state: () => ({ data: [], error: null })
    });
    const held = await sweepQueueHealth({ now: NOW, client: firstRestart });
    expect(held.queuePending).toBe(1);
    expect(held.queueAlerted).toBe(0);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: QUEUE_PENDING_EVENT,
        message: expect.stringContaining("restarted 3 times")
      })
    );

    const restarting = db({
      ai_flow_stuck_queues: () => ({
        data: [
          {
            business_id: BIZ,
            run_id: "run-1",
            claim_at: CLAIM,
            reason: "reclaims",
            reclaims: 4
          }
        ]
      }),
      ai_flow_runs_still_stuck: () => ({
        data: [
          {
            run_id: "run-1",
            claim_at: CLAIM,
            reason: "reclaims",
            reclaims: "4"
          }
        ]
      }),
      ai_flow_health_incident_state: () => ({
        data: [sameRunPending(BIZ, "run-1", {})]
      })
    });
    const summary = await sweepQueueHealth({ now: NOW, client: restarting });
    expect(summary.queueAlerted).toBe(1);
    const call = vi.mocked(dispatchUrgentNotification).mock.calls.find(
      (entry) => entry[0].kind === "aiflow_queue_stuck"
    );
    expect(call?.[0].summary).toContain("restarted 4 times");
    expect(call?.[0].emailTemplate?.("en").body).toContain("4 times");
    expect(call?.[0].emailTemplate?.("es").subject).toContain("reinicia");

    const busy = db({
      ai_flow_queue_health_try_lock: () => ({ data: false, error: null }),
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }]
      })
    });
    const skipped = await sweepQueueHealth({ now: NOW, client: busy });
    expect(skipped.queueLeaseSkipped).toBe(1);
    expect(skipped.errors).toEqual([]);
    expect(skipped.queueAlerted).toBe(0);

    let lockCalls = 0;
    const expiredDuring = db({
      ai_flow_queue_health_try_lock: () => {
        lockCalls += 1;
        return { data: lockCalls === 1, error: null };
      },
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }]
      }),
      ai_flow_health_incident_state: () => ({
        data: [sameRunPending(BIZ, "run-1", {})]
      })
    });
    const dropped = await sweepQueueHealth({ now: NOW, client: expiredDuring });
    expect(dropped.queueLeaseSkipped).toBe(1);
    expect(dropped.queueAlerted).toBe(0);
    expect(dropped.errors).toEqual([]);

    let renewCalls = 0;
    const renewDown = db({
      ai_flow_queue_health_try_lock: () => {
        renewCalls += 1;
        if (renewCalls === 1) return { data: true, error: null };
        return { data: null, error: {} };
      },
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }]
      })
    });
    const renewFailed = await sweepQueueHealth({ now: NOW, client: renewDown });
    expect(renewFailed.errors).toEqual(["sweep lock: ai_flow_queue_health_try_lock"]);
    expect(renewFailed.queueAlerted).toBe(0);

    const afterExpiry = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }]
      }),
      ai_flow_health_incident_state: () => ({
        data: [sameRunPending(BIZ, "run-1", {})]
      })
    });
    const resumed = await sweepQueueHealth({ now: NOW, client: afterExpiry });
    expect(resumed.queueLeaseSkipped).toBe(0);
    expect(resumed.queueAlerted).toBe(1);

    const lockDown = db({
      ai_flow_queue_health_try_lock: () => ({ data: null, error: { message: "lock down" } })
    });
    const locked = await sweepQueueHealth({ now: NOW, client: lockDown });
    expect(locked.errors).toEqual(["sweep lock: lock down"]);

    const lockThrew = db({
      ai_flow_queue_health_try_lock: () => {
        throw "lock string";
      }
    });
    const thrown = await sweepQueueHealth({ now: NOW, client: lockThrew });
    expect(thrown.errors).toEqual(["sweep lock: lock string"]);

    const lockError = db({
      ai_flow_queue_health_try_lock: () => {
        throw new Error("lock blew");
      }
    });
    const blew = await sweepQueueHealth({ now: NOW, client: lockError });
    expect(blew.errors).toEqual(["sweep lock: lock blew"]);

    const unlockDown = db({
      ai_flow_queue_health_unlock: () => ({ data: null, error: {} }),
      ai_flow_stuck_queues: () => ({ data: [], error: null }),
      ai_flow_calendar_precheck_bursts: () => ({ data: [], error: null }),
      ai_flow_health_incident_state: () => ({ data: [], error: null })
    });
    const released = await sweepQueueHealth({ now: NOW, client: unlockDown });
    expect(released.errors).toEqual(["sweep unlock: ai_flow_queue_health_unlock"]);
  });

  it("splits the lock, the backfill, the validation, and the index across migrations", () => {
    const dir = join(__dirname, "../supabase/migrations");
    const files = readdirSync(dir)
      .filter((name) => name.endsWith(".sql"))
      .sort();
    const read = (marker: string) => {
      const name = files.find((file) => readFileSync(join(dir, file), "utf8").includes(marker));
      if (!name) throw new Error(`missing migration marker ${marker}`);
      return { name, sql: readFileSync(join(dir, name), "utf8") };
    };
    const ddl = read("set local lock_timeout = '5s';");
    expect(ddl.sql).toContain("not valid");
    expect(ddl.sql).not.toMatch(/update\s+public\.ai_flow_runs/i);
    expect(ddl.sql).not.toMatch(/create\s+index/i);
    expect(ddl.sql).toContain("revoke execute on function public.ai_flow_runs_still_stuck");
    expect(ddl.sql).toContain("revoke execute on function public.ai_flow_run_claimable_at");
    expect(ddl.sql).toContain("revoke execute on function public.ai_flow_stuck_queues");
    expect(ddl.sql).toContain("revoke execute on function public.ai_flow_health_incident_state");
    expect(ddl.sql).toContain("revoke execute on function public.stamp_ai_flow_run_queued_since()");
    expect(ddl.sql).toContain("revoke execute on function public.ai_flow_calendar_precheck_bursts");
    expect(ddl.sql).toContain(
      "before insert or update of status, earliest_claim_at, queued_since, current_step"
    );
    expect(ddl.sql).toContain("if new.queued_since is null then");
    expect(ddl.sql).toContain("v_old > pg_catalog.now() and v_new < v_old");

    const backfill = read("queue-health-backfill");
    expect(backfill.name > ddl.name).toBe(true);
    expect(backfill.sql).toContain("set local lock_timeout = '5s'");
    expect(backfill.sql).toContain("set local statement_timeout");
    expect(backfill.sql).toContain("set local app.skip_row_triggers = 'on'");
    expect(backfill.sql).toContain("bump_ai_flow_runs_revision");
    expect(backfill.sql).toContain("tg_ai_flows_touch_updated_at");
    const skips =
      backfill.sql.split("current_setting('app.skip_row_triggers', true) = 'on'").length - 1;
    expect(skips).toBe(2);
    const backfillSql = backfill.sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(backfillSql).not.toMatch(/disable trigger/i);
    expect(backfill.sql).toContain("updated_at");
    expect(backfill.sql).toMatch(/update\s+public\.ai_flow_runs/i);

    const validate = read("queue-health-validate");
    expect(validate.name > backfill.name).toBe(true);
    expect(validate.sql).toContain("validate constraint ai_flow_runs_queued_since_when_queued");
    expect(validate.sql).toContain("set local lock_timeout = '5s'");

    const index = read("queue-health-index");
    expect(index.name > validate.name).toBe(true);
    const indexSql = index.sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(indexSql).not.toMatch(/concurrently/i);
    expect(indexSql).toContain("greatest(coalesce(earliest_claim_at, queued_since), queued_since)");
    expect(indexSql).not.toContain("ai_flow_run_claimable_at");
    expect(index.sql).toContain("201 queued");
    expect(index.sql).toContain("2.78.1");
    expect(index.sql).toContain("idx_system_logs_created");
    expect(index.sql).toContain("ai_flow_runs_queued_claimable_idx");
    expect(index.sql).toContain("system_logs_queue_health_event_idx");
  });

  it("never sets session_replication_role in a migration", () => {
    const dir = join(__dirname, "../supabase/migrations");
    const hits = readdirSync(dir)
      .filter((name) => name.endsWith(".sql"))
      .filter((name) => readFileSync(join(dir, name), "utf8").includes("session_replication_role"));
    expect(hits).toEqual([]);
  });

  it("uses the default clock and client when the caller passes neither", async () => {
    const summary = await sweepQueueHealth();
    expect(createSupabaseServiceClient).toHaveBeenCalled();
    expect(summary.stuck).toBe(0);
    expect(summary.errors).toEqual([]);
  });

  it("keeps the documented streak window, escalation timeout, and error threshold", () => {
    expect(INCIDENT_STREAK_WINDOW_MS).toBe(24 * 60 * 60 * 1000);
    expect(INCIDENT_UNCLEARED_ESCALATION_MS).toBe(2 * 60 * 60 * 1000);
    expect(INCIDENT_ERROR_STREAK).toBe(3);
  });

  function burstClient(
    incidents: Array<Record<string, unknown>>,
    bursts: Array<{ business_id: string; failure_count: number }> = [
      { business_id: BIZ, failure_count: 13 }
    ]
  ) {
    return db({
      ai_flow_calendar_precheck_bursts: () => ({ data: bursts, error: null }),
      ai_flow_health_incident_state: () => ({ data: incidents, error: null })
    });
  }

  function queueClient(incidents: Array<Record<string, unknown>>, businessId = BIZ, runId = "run-1") {
    return db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: businessId, run_id: runId, claim_at: CLAIM }],
        error: null
      }),
      ai_flow_health_incident_state: () => ({ data: incidents, error: null })
    });
  }

  function clearedCalendar(extra: Record<string, unknown>) {
    return {
      business_id: BIZ,
      kind: "calendar",
      event: CALENDAR_CLEAR_EVENT,
      ...extra
    };
  }

  it("warns on the first two incidents in a streak and errors on the third", async () => {
    const recentClear = new Date(NOW.getTime() - 60 * 60 * 1000).toISOString();
    const second = await sweepQueueHealth({
      now: NOW,
      client: burstClient([clearedCalendar({ clear_at: recentClear, alert_streak: 1, alert_level: "warn" })])
    });
    expect(second.calendarAlerted).toBe(1);
    expect(second.calendarEscalated).toBe(0);
    const secondCall = vi.mocked(dispatchUrgentNotification).mock.calls[0][0];
    expect(secondCall.summary.startsWith("Warning:")).toBe(true);
    expect(secondCall.payload).toEqual(expect.objectContaining({ severity: "warn", streak: 2, escalated: false }));
    expect(secondCall.emailTemplate?.("es").subject.startsWith("Advertencia:")).toBe(true);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: CALENDAR_BURST_EVENT, level: "warn" })
    );

    vi.mocked(dispatchUrgentNotification).mockClear();
    vi.mocked(recordSystemLog).mockClear();
    const third = await sweepQueueHealth({
      now: NOW,
      client: burstClient([
        clearedCalendar({ clear_at: recentClear, alert_streak: "2", alert_level: "warn" })
      ])
    });
    expect(third.calendarAlerted).toBe(1);
    const thirdCall = vi.mocked(dispatchUrgentNotification).mock.calls[0][0];
    expect(thirdCall.summary.startsWith("System error:")).toBe(true);
    expect(thirdCall.summary).not.toContain("has not cleared");
    expect(thirdCall.payload).toEqual(expect.objectContaining({ severity: "error", streak: 3, escalated: false }));
    expect(thirdCall.emailTemplate?.("en").subject.startsWith("System error:")).toBe(true);
    expect(thirdCall.emailTemplate?.("es").subject.startsWith("Error del sistema:")).toBe(true);
    expect(thirdCall.emailTemplate?.("en").body).not.toContain("still failing");
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: CALENDAR_BURST_EVENT,
        level: "error",
        payload: expect.objectContaining({ streak: 3, severity: "error", escalated: false })
      })
    );

    vi.mocked(dispatchUrgentNotification).mockClear();
    vi.mocked(recordSystemLog).mockClear();
    const fourth = await sweepQueueHealth({
      now: NOW,
      client: queueClient([
        {
          business_id: BIZ,
          kind: "queue",
          event: QUEUE_PENDING_EVENT,
          event_at: RECENT,
          run_id: "run-1",
          clear_at: recentClear,
          alert_streak: 3,
          alert_level: "error"
        }
      ])
    });
    expect(fourth.queueAlerted).toBe(1);
    expect(fourth.queuePending).toBe(0);
    const fourthCall = vi.mocked(dispatchUrgentNotification).mock.calls[0][0];
    expect(fourthCall.payload).toEqual(expect.objectContaining({ severity: "error", streak: 4 }));
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: QUEUE_STUCK_EVENT, level: "error" })
    );
  });

  it("resets the streak after 24 hours clear, and keeps it one millisecond inside", async () => {
    const resetAt = new Date(NOW.getTime() - INCIDENT_STREAK_WINDOW_MS).toISOString();
    const reset = await sweepQueueHealth({
      now: NOW,
      client: burstClient([
        clearedCalendar({ clear_at: resetAt, alert_streak: 5, alert_level: "error" })
      ])
    });
    expect(reset.calendarAlerted).toBe(1);
    expect(vi.mocked(dispatchUrgentNotification).mock.calls[0][0].payload).toEqual(
      expect.objectContaining({ severity: "warn", streak: 1 })
    );

    vi.mocked(dispatchUrgentNotification).mockClear();
    const insideAt = new Date(NOW.getTime() - INCIDENT_STREAK_WINDOW_MS + 1).toISOString();
    const inside = await sweepQueueHealth({
      now: NOW,
      client: burstClient([
        clearedCalendar({ clear_at: insideAt, alert_streak: 2, alert_level: "warn" })
      ])
    });
    expect(inside.calendarAlerted).toBe(1);
    expect(vi.mocked(dispatchUrgentNotification).mock.calls[0][0].payload).toEqual(
      expect.objectContaining({ severity: "error", streak: 3 })
    );
  });

  it("counts a legacy alert with no streak as one, and ignores a clear time it cannot read", async () => {
    const recentClear = new Date(NOW.getTime() - 60 * 60 * 1000).toISOString();
    const legacy = await sweepQueueHealth({
      now: NOW,
      client: burstClient([
        clearedCalendar({ clear_at: recentClear, alert_level: "error", alert_streak: null })
      ])
    });
    expect(vi.mocked(dispatchUrgentNotification).mock.calls[0][0].payload).toEqual(
      expect.objectContaining({ severity: "warn", streak: 2 })
    );

    vi.mocked(dispatchUrgentNotification).mockClear();
    const unreadable = await sweepQueueHealth({
      now: NOW,
      client: burstClient([
        clearedCalendar({ clear_at: "nope", alert_streak: 5, alert_level: "error" })
      ])
    });
    expect(unreadable.calendarAlerted).toBe(1);
    expect(vi.mocked(dispatchUrgentNotification).mock.calls[0][0].payload).toEqual(
      expect.objectContaining({ severity: "warn", streak: 1 })
    );

    vi.mocked(dispatchUrgentNotification).mockClear();
    const fractional = await sweepQueueHealth({
      now: NOW,
      client: burstClient([
        clearedCalendar({ clear_at: recentClear, alert_streak: 2.5, alert_level: "warn" })
      ])
    });
    expect(vi.mocked(dispatchUrgentNotification).mock.calls[0][0].payload).toEqual(
      expect.objectContaining({ streak: 2, severity: "warn" })
    );

    vi.mocked(dispatchUrgentNotification).mockClear();
    const zero = await sweepQueueHealth({
      now: NOW,
      client: burstClient([
        clearedCalendar({ clear_at: recentClear, alert_streak: 0, alert_level: "info" })
      ])
    });
    expect(vi.mocked(dispatchUrgentNotification).mock.calls[0][0].payload).toEqual(
      expect.objectContaining({ streak: 2, severity: "warn" })
    );

    vi.mocked(dispatchUrgentNotification).mockClear();
    const fromEvent = await sweepQueueHealth({
      now: NOW,
      client: burstClient([
        clearedCalendar({ event_at: recentClear, alert_streak: 1, alert_level: "warn" })
      ])
    });
    expect(vi.mocked(dispatchUrgentNotification).mock.calls[0][0].payload).toEqual(
      expect.objectContaining({ streak: 2, severity: "warn" })
    );

    vi.mocked(dispatchUrgentNotification).mockClear();
    const noTime = await sweepQueueHealth({
      now: NOW,
      client: burstClient([clearedCalendar({ alert_streak: 4, alert_level: "error" })])
    });
    expect(vi.mocked(dispatchUrgentNotification).mock.calls[0][0].payload).toEqual(
      expect.objectContaining({ streak: 1, severity: "warn" })
    );
    expect(legacy.calendarAlerted).toBe(1);
    expect(fractional.calendarAlerted).toBe(1);
    expect(zero.calendarAlerted).toBe(1);
    expect(fromEvent.calendarAlerted).toBe(1);
    expect(noTime.calendarAlerted).toBe(1);
  });

  it("still waits for the second queue check before a streak alert", async () => {
    const recentClear = new Date(NOW.getTime() - 60 * 60 * 1000).toISOString();
    const firstLook = await sweepQueueHealth({
      now: NOW,
      client: queueClient([
        {
          business_id: BIZ,
          kind: "queue",
          event: QUEUE_CLEAR_EVENT,
          event_at: recentClear,
          clear_at: recentClear,
          alert_streak: 2,
          alert_level: "warn"
        }
      ])
    });
    expect(firstLook.queuePending).toBe(1);
    expect(firstLook.queueAlerted).toBe(0);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: QUEUE_PENDING_EVENT, level: "info" })
    );

    vi.mocked(recordSystemLog).mockClear();
    const confirmed = await sweepQueueHealth({
      now: NOW,
      client: queueClient([
        {
          business_id: BIZ,
          kind: "queue",
          event: QUEUE_PENDING_EVENT,
          event_at: RECENT,
          run_id: "run-1",
          clear_at: recentClear,
          alert_streak: 2,
          alert_level: "warn"
        }
      ])
    });
    expect(confirmed.queueAlerted).toBe(1);
    expect(confirmed.queuePending).toBe(0);
    expect(vi.mocked(dispatchUrgentNotification).mock.calls[0][0].payload).toEqual(
      expect.objectContaining({ severity: "error", streak: 3 })
    );
    expect(vi.mocked(dispatchUrgentNotification).mock.calls[0][0].emailAndDashboardOnly).toBe(false);
  });

  it("escalates one uncleared warning to a system error, and only once", async () => {
    const due = new Date(NOW.getTime() - INCIDENT_UNCLEARED_ESCALATION_MS).toISOString();
    const young = new Date(NOW.getTime() - INCIDENT_UNCLEARED_ESCALATION_MS + 1).toISOString();
    const quiet = await sweepQueueHealth({
      now: NOW,
      client: burstClient(
        [
          {
            business_id: BIZ,
            kind: "calendar",
            event: CALENDAR_BURST_EVENT,
            alert_level: "warn",
            alert_streak: 1,
            alert_opened_at: young,
            event_at: due
          }
        ],
        [{ business_id: BIZ, failure_count: 11 }]
      )
    });
    expect(quiet.calendarAlerted).toBe(0);
    expect(quiet.calendarEscalated).toBe(0);
    expect(quiet.calendarCleared).toBe(0);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
    expect(recordSystemLog).not.toHaveBeenCalled();

    const escalated = await sweepQueueHealth({
      now: NOW,
      client: burstClient(
        [
          {
            business_id: BIZ,
            kind: "calendar",
            event: CALENDAR_BURST_EVENT,
            alert_level: "warn",
            alert_streak: 2,
            alert_opened_at: due,
            event_at: young
          },
          {
            business_id: BIZ_2,
            kind: "calendar",
            event: CALENDAR_BURST_EVENT,
            alert_level: "warn",
            alert_streak: null,
            event_at: due
          },
          {
            business_id: KYP_ADS_BUSINESS_ID,
            kind: "calendar",
            event: CALENDAR_BURST_EVENT,
            alert_level: "warn",
            alert_streak: 1,
            alert_opened_at: due
          }
        ],
        [
          { business_id: BIZ, failure_count: 14 },
          { business_id: BIZ_2, failure_count: 12 },
          { business_id: KYP_ADS_BUSINESS_ID, failure_count: 10 }
        ]
      )
    });
    expect(escalated.calendarEscalated).toBe(3);
    expect(escalated.calendarAlerted).toBe(0);
    const calls = vi.mocked(dispatchUrgentNotification).mock.calls.map((call) => call[0]);
    const bizCall = calls.find((call) => call.businessId === BIZ);
    const fallbackCall = calls.find((call) => call.businessId === BIZ_2);
    const kypCall = calls.find((call) => call.businessId === KYP_ADS_BUSINESS_ID);
    expect(bizCall?.summary.startsWith("System error: this has not cleared.")).toBe(true);
    expect(bizCall?.payload).toEqual(
      expect.objectContaining({ severity: "error", streak: 2, escalated: true, failure_count: 14 })
    );
    expect(bizCall?.emailTemplate?.("en").body).toContain("This is still failing and has not cleared.");
    expect(bizCall?.emailTemplate?.("es").body).toContain("Esto sigue fallando y no se ha resuelto.");
    expect(bizCall?.emailTemplate?.("en").subject.startsWith("System error:")).toBe(true);
    expect(fallbackCall?.payload).toEqual(
      expect.objectContaining({ severity: "error", streak: 1, escalated: true, opened_at: due })
    );
    expect(kypCall?.emailAndDashboardOnly).toBe(true);
    expect(kypCall?.payload).toEqual(expect.objectContaining({ severity: "error", escalated: true }));
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        event: CALENDAR_BURST_EVENT,
        level: "error",
        payload: expect.objectContaining({ escalated: true, streak: 2, opened_at: due })
      })
    );

    vi.mocked(dispatchUrgentNotification).mockClear();
    vi.mocked(recordSystemLog).mockClear();
    const again = await sweepQueueHealth({
      now: NOW,
      client: burstClient([
        {
          business_id: BIZ,
          kind: "calendar",
          event: CALENDAR_BURST_EVENT,
          alert_level: "error",
          alert_streak: 2,
          alert_opened_at: due,
          alert_escalated: true
        },
        {
          business_id: BIZ_2,
          kind: "calendar",
          event: CALENDAR_BURST_EVENT,
          alert_level: "error",
          alert_streak: 3,
          alert_opened_at: due,
          alert_escalated: false
        },
        {
          business_id: "legacy",
          kind: "calendar",
          event: CALENDAR_BURST_EVENT,
          alert_opened_at: due
        },
        {
          business_id: "flagged",
          kind: "calendar",
          event: CALENDAR_BURST_EVENT,
          alert_level: "warn",
          alert_streak: 1,
          alert_opened_at: due,
          alert_escalated: true
        },
        {
          business_id: "bad-time",
          kind: "calendar",
          event: CALENDAR_BURST_EVENT,
          alert_level: "warn",
          alert_streak: 1,
          alert_opened_at: "nope"
        },
        {
          business_id: "no-time",
          kind: "calendar",
          event: CALENDAR_BURST_EVENT,
          alert_level: "warn",
          alert_streak: 1,
          alert_opened_at: ""
        }
      ], [
        { business_id: BIZ, failure_count: 14 },
        { business_id: BIZ_2, failure_count: 14 },
        { business_id: "legacy", failure_count: 14 },
        { business_id: "flagged", failure_count: 14 },
        { business_id: "bad-time", failure_count: 14 },
        { business_id: "no-time", failure_count: 14 }
      ])
    });
    expect(again.calendarEscalated).toBe(0);
    expect(again.calendarAlerted).toBe(0);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
    expect(recordSystemLog).not.toHaveBeenCalled();

    vi.mocked(dispatchUrgentNotification).mockRejectedValueOnce("calendar escalate down");
    const calendarFailed = await sweepQueueHealth({
      now: NOW,
      client: burstClient([
        {
          business_id: BIZ,
          kind: "calendar",
          event: CALENDAR_BURST_EVENT,
          alert_level: "warn",
          alert_streak: 1,
          alert_opened_at: due
        }
      ])
    });
    expect(calendarFailed.calendarEscalated).toBe(0);
    expect(calendarFailed.calendarAlerted).toBe(0);
    expect(calendarFailed.errors).toEqual([`calendar escalate ${BIZ}: calendar escalate down`]);
    expect(recordSystemLog).not.toHaveBeenCalled();
  });

  it("escalates a stuck queue the same way, including a restart loop, and does not log when the page fails", async () => {
    const due = new Date(NOW.getTime() - INCIDENT_UNCLEARED_ESCALATION_MS).toISOString();
    const recentReclaim = "2026-10-31T15:57:00.000Z";
    vi.mocked(dispatchUrgentNotification).mockRejectedValueOnce(new Error("escalate down"));
    const failed = await sweepQueueHealth({
      now: NOW,
      client: db({
        ai_flow_stuck_queues: () => ({
          data: [
            { business_id: BIZ, run_id: "run-1", claim_at: CLAIM },
            {
              business_id: BIZ_2,
              run_id: "run-2",
              claim_at: recentReclaim,
              reason: "reclaims",
              reclaims: 4
            }
          ]
        }),
        ai_flow_runs_still_stuck: () => ({
          data: [
            { run_id: "run-1", claim_at: CLAIM },
            { run_id: "run-2", claim_at: recentReclaim, reason: "reclaims", reclaims: 4 }
          ]
        }),
        ai_flow_health_incident_state: () => ({
          data: [
            {
              business_id: BIZ,
              kind: "queue",
              event: QUEUE_STUCK_EVENT,
              alert_level: "warn",
              alert_streak: null,
              alert_opened_at: due,
              run_id: "run-1"
            },
            {
              business_id: BIZ_2,
              kind: "queue",
              event: QUEUE_STUCK_EVENT,
              alert_level: "warn",
              alert_streak: 1,
              alert_opened_at: due,
              run_id: "run-2"
            }
          ]
        })
      })
    });
    expect(failed.queueEscalated).toBe(1);
    expect(failed.errors).toEqual([`queue escalate ${BIZ}: escalate down`]);
    expect(recordSystemLog).toHaveBeenCalledTimes(1);
    const attempted = vi.mocked(dispatchUrgentNotification).mock.calls[0][0];
    expect(attempted.businessId).toBe(BIZ);
    expect(attempted.summary.startsWith("System error: this has not cleared.")).toBe(true);
    expect(attempted.summary).toContain("60 minutes");
    expect(attempted.payload).toEqual(expect.objectContaining({ streak: 1, severity: "error", escalated: true }));
    expect(attempted.emailTemplate?.("en").body).toContain("60 minutes");
    expect(attempted.emailTemplate?.("en").body).toContain("This is still failing and has not cleared.");
    const sent = vi.mocked(dispatchUrgentNotification).mock.calls[1][0];
    expect(sent.businessId).toBe(BIZ_2);
    expect(sent.emailAndDashboardOnly).toBe(false);
    expect(sent.summary).toContain("restarted 4 times");
    expect(sent.emailTemplate?.("en").body).toContain("This is still failing and has not cleared.");
    expect(sent.emailTemplate?.("es").subject).toContain("reinicia");
    expect(sent.emailTemplate?.("es").subject.startsWith("Error del sistema:")).toBe(true);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ_2,
        event: QUEUE_STUCK_EVENT,
        level: "error",
        payload: expect.objectContaining({ escalated: true, streak: 1, severity: "error" })
      })
    );
    expect(recordSystemLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ businessId: BIZ, event: QUEUE_STUCK_EVENT })
    );
  });

  it("still writes a clear after a warning and after an escalated error", async () => {
    const due = new Date(NOW.getTime() - INCIDENT_UNCLEARED_ESCALATION_MS).toISOString();
    const healed = await sweepQueueHealth({
      now: NOW,
      client: db({
        ai_flow_stuck_queues: () => ({ data: [], error: null }),
        ai_flow_calendar_precheck_bursts: () => ({ data: [], error: null }),
        ai_flow_health_incident_state: () => ({
          data: [
            {
              business_id: BIZ,
              kind: "queue",
              event: QUEUE_STUCK_EVENT,
              alert_level: "warn",
              alert_streak: 1,
              alert_opened_at: due
            },
            {
              business_id: BIZ_2,
              kind: "calendar",
              event: CALENDAR_BURST_EVENT,
              alert_level: "error",
              alert_streak: 1,
              alert_opened_at: due,
              alert_escalated: true
            }
          ]
        })
      })
    });
    expect(healed.queueCleared).toBe(1);
    expect(healed.calendarCleared).toBe(1);
    expect(healed.queueEscalated).toBe(0);
    expect(healed.calendarEscalated).toBe(0);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: BIZ, event: QUEUE_CLEAR_EVENT, level: "info" })
    );
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: BIZ_2, event: CALENDAR_CLEAR_EVENT, level: "info" })
    );
  });
});
