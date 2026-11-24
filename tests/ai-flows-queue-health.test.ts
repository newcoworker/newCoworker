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
import { healthAlertSummary, queueHealthEmail } from "@/lib/ai-flows/queue-health-copy";
import { sweepQueueHealth } from "@/lib/ai-flows/queue-health";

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
    expect(queueCall?.[0].emailTemplate?.("en").body).toContain("60 minutes");
    expect(queueCall?.[0].emailTemplate?.("es").subject).toContain("atascada");
    const kyp = vi.mocked(dispatchUrgentNotification).mock.calls.find(
      (call) => call[0].businessId === KYP_ADS_BUSINESS_ID
    );
    expect(kyp?.[0].emailAndDashboardOnly).toBe(true);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        event: QUEUE_STUCK_EVENT,
        level: "warn",
        payload: expect.objectContaining({ streak: 1, severity: "warn" })
      })
    );
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        event: CALENDAR_BURST_EVENT,
        level: "warn",
        payload: expect.objectContaining({ streak: 1, severity: "warn" })
      })
    );
    expect(queueCall?.[0].summary.startsWith("Warning:")).toBe(true);
    expect(queueCall?.[0].payload).toMatchObject({ severity: "warn", streak: 1 });
    expect(queueCall?.[0].emailTemplate?.("en").subject).toContain("Warning:");
    const calendarCall = vi.mocked(dispatchUrgentNotification).mock.calls.find(
      (call) => call[0].kind === "aiflow_calendar_precheck_burst"
    );
    expect(calendarCall?.[0].summary.startsWith("Warning:")).toBe(true);
    expect(calendarCall?.[0].payload).toMatchObject({ severity: "warn", streak: 1 });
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

  const HOUR_AGO = "2026-10-31T15:00:00.000Z";
  const LONG_AGO = "2026-10-30T14:00:00.000Z";
  const THREE_HOURS_AGO = "2026-10-31T13:00:00.000Z";

  function confirmedQueue(businessId: string, extra: Record<string, unknown> = {}) {
    return {
      business_id: businessId,
      kind: "queue",
      event: QUEUE_PENDING_EVENT,
      event_at: RECENT,
      run_id: "run-1",
      ...extra
    };
  }

  it("keeps the second in-streak incident a warning and the third an error", async () => {
    const second = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }]
      }),
      ai_flow_health_incident_state: () => ({
        data: [
          confirmedQueue(BIZ, {
            alert_level: "warn",
            alert_at: HOUR_AGO,
            opened_at: HOUR_AGO,
            streak: 1
          })
        ]
      })
    });
    const warned = await sweepQueueHealth({ now: NOW, client: second });
    expect(warned.queueAlerted).toBe(1);
    expect(warned.queueEscalated).toBe(0);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: QUEUE_STUCK_EVENT,
        level: "warn",
        payload: expect.objectContaining({ streak: 2, severity: "warn" })
      })
    );

    vi.mocked(recordSystemLog).mockClear();
    vi.mocked(dispatchUrgentNotification).mockClear();
    const third = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }]
      }),
      ai_flow_health_incident_state: () => ({
        data: [
          confirmedQueue(BIZ, {
            alert_level: "warn",
            alert_at: HOUR_AGO,
            opened_at: HOUR_AGO,
            streak: "2"
          })
        ]
      })
    });
    const errored = await sweepQueueHealth({ now: NOW, client: third });
    expect(errored.queueAlerted).toBe(1);
    const call = vi.mocked(dispatchUrgentNotification).mock.calls[0]?.[0];
    expect(call?.summary.startsWith("Warning:")).toBe(false);
    expect(call?.payload).toMatchObject({ severity: "error", streak: 3 });
    expect(call?.emailTemplate?.("en").subject).toBe("A queued automation is stuck");
    expect(call?.emailTemplate?.("es").body).toContain("60 minutos");
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: QUEUE_STUCK_EVENT,
        level: "error",
        payload: expect.objectContaining({ streak: 3, severity: "error" })
      })
    );
  });

  it("resets the streak after 24 hours, and does not skip the pending confirmation", async () => {
    const reset = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }]
      }),
      ai_flow_health_incident_state: () => ({
        data: [
          confirmedQueue(BIZ, {
            alert_level: "error",
            alert_at: LONG_AGO,
            opened_at: LONG_AGO,
            streak: 5
          })
        ]
      })
    });
    const again = await sweepQueueHealth({ now: NOW, client: reset });
    expect(again.queueAlerted).toBe(1);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        payload: expect.objectContaining({ streak: 1 })
      })
    );

    vi.mocked(recordSystemLog).mockClear();
    vi.mocked(dispatchUrgentNotification).mockClear();
    const unconfirmed = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }]
      }),
      ai_flow_health_incident_state: () => ({
        data: [
          {
            business_id: BIZ,
            kind: "queue",
            event: QUEUE_CLEAR_EVENT,
            alert_level: "error",
            opened_at: HOUR_AGO,
            streak: 2
          }
        ]
      })
    });
    const pending = await sweepQueueHealth({ now: NOW, client: unconfirmed });
    expect(pending.queuePending).toBe(1);
    expect(pending.queueAlerted).toBe(0);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: QUEUE_PENDING_EVENT, level: "info" })
    );
    expect(recordSystemLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: QUEUE_STUCK_EVENT })
    );
  });

  it("escalates an open warning once when it is still stuck after 2 hours, then clears", async () => {
    const stuck = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }]
      }),
      ai_flow_health_incident_state: () => ({
        data: [
          {
            business_id: BIZ,
            kind: "queue",
            event: QUEUE_STUCK_EVENT,
            alert_level: "warn",
            opened_at: THREE_HOURS_AGO,
            alert_at: THREE_HOURS_AGO,
            streak: 1
          }
        ]
      })
    });
    const escalated = await sweepQueueHealth({ now: NOW, client: stuck });
    expect(escalated.queueAlerted).toBe(0);
    expect(escalated.queueEscalated).toBe(1);
    const call = vi.mocked(dispatchUrgentNotification).mock.calls[0]?.[0];
    expect(call?.payload).toMatchObject({ severity: "error", streak: 1, escalated: true });
    expect(call?.emailTemplate?.("en").body).toContain("system error");
    expect(call?.emailTemplate?.("en").subject).not.toContain("Warning:");
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: QUEUE_STUCK_EVENT,
        level: "error",
        payload: expect.objectContaining({
          escalated: true,
          opened_at: THREE_HOURS_AGO,
          streak: 1
        })
      })
    );

    vi.mocked(recordSystemLog).mockClear();
    vi.mocked(dispatchUrgentNotification).mockClear();
    const stillOpen = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }]
      }),
      ai_flow_health_incident_state: () => ({
        data: [
          {
            business_id: BIZ,
            kind: "queue",
            event: QUEUE_STUCK_EVENT,
            alert_level: "error",
            opened_at: THREE_HOURS_AGO,
            streak: 1
          }
        ]
      })
    });
    const quiet = await sweepQueueHealth({ now: NOW, client: stillOpen });
    expect(quiet.queueEscalated).toBe(0);
    expect(quiet.queueAlerted).toBe(0);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
    expect(recordSystemLog).not.toHaveBeenCalled();

    const healed = db({
      ai_flow_stuck_queues: () => ({ data: [], error: null }),
      ai_flow_health_incident_state: () => ({
        data: [
          {
            business_id: BIZ,
            kind: "queue",
            event: QUEUE_STUCK_EVENT,
            alert_level: "error",
            opened_at: THREE_HOURS_AGO,
            streak: 1
          }
        ]
      })
    });
    const cleared = await sweepQueueHealth({ now: NOW, client: healed });
    expect(cleared.queueCleared).toBe(1);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: QUEUE_CLEAR_EVENT, level: "info" })
    );

    vi.mocked(recordSystemLog).mockClear();
    vi.mocked(dispatchUrgentNotification).mockClear();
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
        data: [{ run_id: "run-1", claim_at: CLAIM, reason: "reclaims", reclaims: 4 }]
      }),
      ai_flow_health_incident_state: () => ({
        data: [
          {
            business_id: BIZ,
            kind: "queue",
            event: QUEUE_STUCK_EVENT,
            alert_level: "warn",
            opened_at: THREE_HOURS_AGO,
            streak: 0
          }
        ]
      })
    });
    const reclaim = await sweepQueueHealth({ now: NOW, client: restarting });
    expect(reclaim.queueEscalated).toBe(1);
    const reclaimCall = vi.mocked(dispatchUrgentNotification).mock.calls[0]?.[0];
    expect(reclaimCall?.summary).toContain("still restarting");
    expect(reclaimCall?.emailTemplate?.("en").subject).toBe("An automation keeps restarting");
    expect(reclaimCall?.payload).toMatchObject({ streak: 1, escalated: true });
  });

  it("does not log a queue escalation when the notify fails", async () => {
    vi.mocked(dispatchUrgentNotification).mockRejectedValueOnce("queue escalate");
    const stuck = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }]
      }),
      ai_flow_health_incident_state: () => ({
        data: [
          {
            business_id: BIZ,
            kind: "queue",
            event: QUEUE_STUCK_EVENT,
            alert_level: "warn",
            opened_at: THREE_HOURS_AGO,
            streak: 1
          }
        ]
      })
    });
    const failed = await sweepQueueHealth({ now: NOW, client: stuck });
    expect(failed.queueEscalated).toBe(0);
    expect(failed.errors).toEqual([`queue alert ${BIZ}: queue escalate`]);
    expect(recordSystemLog).not.toHaveBeenCalled();
  });

  it("does not escalate a warning that is still inside 2 hours, or one with no open time", async () => {
    const young = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }]
      }),
      ai_flow_health_incident_state: () => ({
        data: [
          {
            business_id: BIZ,
            kind: "queue",
            event: QUEUE_STUCK_EVENT,
            alert_level: "warn",
            opened_at: HOUR_AGO,
            streak: 2
          }
        ]
      })
    });
    const held = await sweepQueueHealth({ now: NOW, client: young });
    expect(held.queueEscalated).toBe(0);
    expect(held.queueAlerted).toBe(0);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();

    const undated = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ_2, run_id: "run-2", claim_at: CLAIM }]
      }),
      ai_flow_health_incident_state: () => ({
        data: [
          {
            business_id: BIZ_2,
            kind: "queue",
            event: QUEUE_STUCK_EVENT,
            alert_level: "warn",
            streak: 0
          }
        ]
      })
    });
    const legacy = await sweepQueueHealth({ now: NOW, client: undated });
    expect(legacy.queueEscalated).toBe(0);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  it("uses streak 1 when an old warning has no stored streak, and keeps KYP on email", async () => {
    const kyp = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: KYP_ADS_BUSINESS_ID, run_id: "run-k", claim_at: CLAIM }]
      }),
      ai_flow_health_incident_state: () => ({
        data: [
          {
            business_id: KYP_ADS_BUSINESS_ID,
            kind: "queue",
            event: QUEUE_STUCK_EVENT,
            alert_level: "warn",
            opened_at: THREE_HOURS_AGO,
            alert_at: THREE_HOURS_AGO
          }
        ]
      })
    });
    const escalated = await sweepQueueHealth({ now: NOW, client: kyp });
    expect(escalated.queueEscalated).toBe(1);
    const call = vi.mocked(dispatchUrgentNotification).mock.calls[0]?.[0];
    expect(call?.emailAndDashboardOnly).toBe(true);
    expect(call?.payload).toMatchObject({ severity: "error", streak: 1, escalated: true });
    expect(call?.emailTemplate?.("es").subject).toContain("atascada");
  });

  it("tracks calendar streaks apart from the queue, and escalates a burst that stays open", async () => {
    const mixed = db({
      ai_flow_stuck_queues: () => ({
        data: [{ business_id: BIZ, run_id: "run-1", claim_at: CLAIM }]
      }),
      ai_flow_calendar_precheck_bursts: () => ({
        data: [{ business_id: BIZ, failure_count: 11 }]
      }),
      ai_flow_health_incident_state: () => ({
        data: [
          confirmedQueue(BIZ, {
            alert_level: "warn",
            opened_at: HOUR_AGO,
            streak: 1
          }),
          {
            business_id: BIZ,
            kind: "calendar",
            event: CALENDAR_CLEAR_EVENT,
            alert_level: "warn",
            opened_at: HOUR_AGO,
            alert_at: HOUR_AGO,
            streak: 2
          }
        ]
      })
    });
    const both = await sweepQueueHealth({ now: NOW, client: mixed });
    expect(both.queueAlerted).toBe(1);
    expect(both.calendarAlerted).toBe(1);
    const queueCall = vi.mocked(dispatchUrgentNotification).mock.calls.find(
      (entry) => entry[0].kind === "aiflow_queue_stuck"
    );
    const calendarCall = vi.mocked(dispatchUrgentNotification).mock.calls.find(
      (entry) => entry[0].kind === "aiflow_calendar_precheck_burst"
    );
    expect(queueCall?.[0].payload).toMatchObject({ severity: "warn", streak: 2 });
    expect(calendarCall?.[0].payload).toMatchObject({ severity: "error", streak: 3 });
    expect(calendarCall?.[0].emailTemplate?.("en").subject).toBe("Calendar checks are failing");

    vi.mocked(dispatchUrgentNotification).mockClear();
    vi.mocked(recordSystemLog).mockClear();
    const openBurst = db({
      ai_flow_calendar_precheck_bursts: () => ({
        data: [{ business_id: BIZ, failure_count: 14 }]
      }),
      ai_flow_health_incident_state: () => ({
        data: [
          {
            business_id: BIZ,
            kind: "calendar",
            event: CALENDAR_BURST_EVENT,
            alert_level: "warn",
            opened_at: THREE_HOURS_AGO,
            streak: 2
          },
          {
            business_id: "young",
            kind: "calendar",
            event: CALENDAR_BURST_EVENT,
            alert_level: "warn",
            opened_at: HOUR_AGO,
            streak: 1
          }
        ]
      })
    });
    const promoted = await sweepQueueHealth({ now: NOW, client: openBurst });
    expect(promoted.calendarEscalated).toBe(1);
    expect(promoted.calendarAlerted).toBe(0);
    expect(dispatchUrgentNotification).toHaveBeenCalledTimes(1);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        event: CALENDAR_BURST_EVENT,
        level: "error",
        payload: expect.objectContaining({ escalated: true, streak: 2 })
      })
    );

    vi.mocked(recordSystemLog).mockClear();
    const healed = db({
      ai_flow_calendar_precheck_bursts: () => ({ data: [], error: null }),
      ai_flow_health_incident_state: () => ({
        data: [
          {
            business_id: BIZ,
            kind: "calendar",
            event: CALENDAR_BURST_EVENT,
            alert_level: "error",
            opened_at: THREE_HOURS_AGO
          }
        ]
      })
    });
    const cleared = await sweepQueueHealth({ now: NOW, client: healed });
    expect(cleared.calendarCleared).toBe(1);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: CALENDAR_CLEAR_EVENT, level: "info" })
    );
  });

  it("does not log an escalation when the notify fails, and resets a calendar streak after a day", async () => {
    vi.mocked(dispatchUrgentNotification).mockRejectedValueOnce(new Error("escalate down"));
    const stuck = db({
      ai_flow_calendar_precheck_bursts: () => ({
        data: [{ business_id: BIZ, failure_count: 12 }]
      }),
      ai_flow_health_incident_state: () => ({
        data: [
          {
            business_id: BIZ,
            kind: "calendar",
            event: CALENDAR_BURST_EVENT,
            alert_level: "warn",
            opened_at: THREE_HOURS_AGO,
            streak: 1
          }
        ]
      })
    });
    const failed = await sweepQueueHealth({ now: NOW, client: stuck });
    expect(failed.calendarEscalated).toBe(0);
    expect(failed.errors).toEqual([`calendar alert ${BIZ}: escalate down`]);
    expect(recordSystemLog).not.toHaveBeenCalled();

    const reset = db({
      ai_flow_calendar_precheck_bursts: () => ({
        data: [{ business_id: BIZ_2, failure_count: 10 }]
      }),
      ai_flow_health_incident_state: () => ({
        data: [
          {
            business_id: BIZ_2,
            kind: "calendar",
            event: CALENDAR_CLEAR_EVENT,
            opened_at: LONG_AGO,
            streak: 4
          }
        ]
      })
    });
    const fresh = await sweepQueueHealth({ now: NOW, client: reset });
    expect(fresh.calendarAlerted).toBe(1);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ_2,
        level: "warn",
        payload: expect.objectContaining({ streak: 1 })
      })
    );
  });

  it("words a warning, an error, and an escalation in both languages", () => {
    expect(healthAlertSummary("The queue is late.", "It is still late.", "warn", false)).toBe(
      "Warning: the queue is late."
    );
    expect(healthAlertSummary("The queue is late.", "It is still late.", "error", false)).toBe(
      "The queue is late."
    );
    expect(healthAlertSummary("The queue is late.", "It is still late.", "warn", true)).toBe(
      "It is still late."
    );
    const warning = queueHealthEmail("queue", "en", 12, "warn", false);
    expect(warning.subject).toContain("Warning:");
    expect(warning.body).toContain("12");
    const escalated = queueHealthEmail("queue", "es", 12, "error", true);
    expect(escalated.subject).toContain("atascada");
    expect(escalated.body).toContain("error del sistema");
    expect(escalated.body).toContain("12");
    const reclaim = queueHealthEmail("reclaim", "en", 4, "error", false);
    expect(reclaim.subject).toBe("An automation keeps restarting");
    expect(reclaim.body).toContain("4");
    const reclaimWarn = queueHealthEmail("reclaim", "es", 4, "warn", true);
    expect(reclaimWarn.subject).toContain("Aviso:");
    expect(reclaimWarn.body).toContain("error del sistema");
    const calendar = queueHealthEmail("calendar", "en", 11, "warn", true);
    expect(calendar.subject).toContain("Warning:");
    expect(calendar.body).toContain("system error");
    expect(calendar.ctaPath).toBe("/dashboard/integrations");
    const calendarEs = queueHealthEmail("calendar", "es", 11, "error", false);
    expect(calendarEs.subject).toContain("fallando");
    expect(calendarEs.body).toContain("11");
    const smsTrigger = queueHealthEmail("sms_trigger", "en", 3, "error", false);
    expect(smsTrigger.subject).toBe("An automation missed incoming texts");
    expect(smsTrigger.body).toBe(
      "3 incoming texts matched an automation in the last 24 hours, but it never started. Check the automation. Do not replay old texts unless you know they are still safe to send; some are time-sensitive."
    );
    expect(smsTrigger.body).not.toContain("replay the missed texts");
    const smsTriggerWarn = queueHealthEmail("sms_trigger", "es", 3, "warn", false);
    expect(smsTriggerWarn.subject).toContain("Aviso:");
    expect(smsTriggerWarn.body).toContain("3 mensajes entrantes");
    expect(smsTriggerWarn.body).toContain("No reenvíes los mensajes antiguos");
    expect(smsTriggerWarn.body).not.toContain("repite los mensajes perdidos");
    const smsTriggerEscalated = queueHealthEmail("sms_trigger", "en", 3, "error", true);
    expect(smsTriggerEscalated.body).toContain("still has not started");
    expect(smsTriggerEscalated.body).toContain("Do not replay old texts");
    expect(smsTriggerEscalated.body).toContain("system error");
    const smsTriggerEscalatedEs = queueHealthEmail("sms_trigger", "es", 3, "error", true);
    expect(smsTriggerEscalatedEs.body).toContain("todavía no se ha iniciado");
    expect(smsTriggerEscalatedEs.body).toContain("No reenvíes los mensajes antiguos");
    expect(smsTriggerEscalatedEs.body).toContain("error del sistema");
  });
});
