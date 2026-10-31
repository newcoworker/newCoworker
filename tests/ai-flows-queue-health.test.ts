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

type RpcResult = { data?: unknown; error?: { message?: string } | null };

function db(handlers: Record<string, (args: Record<string, unknown>) => RpcResult | Promise<RpcResult>>) {
  return {
    rpc: async (fn: string, args: Record<string, unknown> = {}) => {
      const handler = handlers[fn];
      if (handler) return handler(args);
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
          { business_id: BIZ, kind: "queue", event: QUEUE_PENDING_EVENT },
          { business_id: KYP_ADS_BUSINESS_ID, kind: "queue", event: QUEUE_PENDING_EVENT, clear_at: "" }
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
      expect.objectContaining({ businessId: BIZ, event: QUEUE_STUCK_EVENT, level: "error" })
    );
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: BIZ, event: CALENDAR_BURST_EVENT, level: "error" })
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
          { business_id: BIZ, kind: "queue", event: QUEUE_PENDING_EVENT },
          { business_id: BIZ_2, kind: "queue", event: QUEUE_PENDING_EVENT }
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
          { business_id: BIZ, kind: "queue", event: QUEUE_PENDING_EVENT, alert_minutes: "20" },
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

  it("suppresses a new alert inside the cooldown unless the age grew by 30 minutes", async () => {
    const suppressed = db({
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
            clear_at: CLEARED_RECENTLY,
            alert_minutes: 40
          }
        ],
        error: null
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
        data: [
          {
            business_id: BIZ,
            kind: "queue",
            event: QUEUE_PENDING_EVENT,
            clear_at: CLEARED_RECENTLY,
            alert_minutes: "nope"
          }
        ],
        error: null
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
        data: [
          {
            business_id: BIZ,
            kind: "queue",
            event: QUEUE_PENDING_EVENT,
            clear_at: CLEARED_RECENTLY,
            alert_minutes: 20
          }
        ],
        error: null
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
        data: [
          {
            business_id: BIZ_2,
            kind: "queue",
            event: QUEUE_PENDING_EVENT,
            clear_at: CLEARED_LONG_AGO,
            alert_minutes: 40
          }
        ],
        error: null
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
        data: [
          {
            business_id: BIZ,
            kind: "queue",
            event: QUEUE_PENDING_EVENT,
            clear_at: COOLDOWN_AGO,
            alert_minutes: 90
          }
        ],
        error: null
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
        data: [
          {
            business_id: BIZ,
            kind: "queue",
            event: QUEUE_PENDING_EVENT,
            clear_at: "nope",
            alert_minutes: 90
          }
        ],
        error: null
      })
    });
    const ignoredClear = await sweepQueueHealth({ now: NOW, client: badClear });
    expect(ignoredClear.queueAlerted).toBe(1);
  });

  it("uses the default clock and client when the caller passes neither", async () => {
    const summary = await sweepQueueHealth();
    expect(createSupabaseServiceClient).toHaveBeenCalled();
    expect(summary.stuck).toBe(0);
    expect(summary.errors).toEqual([]);
  });
});
