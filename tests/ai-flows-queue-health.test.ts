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
const CALENDAR_BURST_EVENT = "aiflow_calendar_precheck_burst";
const CALENDAR_CLEAR_EVENT = "aiflow_calendar_precheck_burst_clear";
/** KYP Ads: email and the dashboard only. */
const KYP_ADS_BUSINESS_ID = "056034a7-e84c-444d-8d15-747eeb1fa899";

const NOW = new Date("2026-10-31T16:00:00.000Z");
const BIZ = "11111111-1111-4111-8111-111111111111";
const CLAIM = "2026-10-31T15:00:00.000Z";

type RpcResult = { data?: unknown; error?: { message?: string } | null };

function db(handlers: Record<string, () => RpcResult | Promise<RpcResult>>) {
  return {
    rpc: async (fn: string) => {
      const handler = handlers[fn];
      if (!handler) return { data: [], error: null };
      return handler();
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
          { business_id: "other", kind: "calendar", event: 4 }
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
          { business_id: "22222222-2222-4222-8222-222222222222", run_id: "run-2", claim_at: CLAIM }
        ],
        error: null
      }),
      ai_flow_calendar_precheck_bursts: () => ({
        data: [
          { business_id: BIZ, failure_count: 11 },
          { business_id: "22222222-2222-4222-8222-222222222222", failure_count: 11 }
        ],
        error: null
      }),
      ai_flow_health_incident_state: () => ({ data: [], error: null })
    });
    const summary = await sweepQueueHealth({ now: NOW, client });
    expect(summary.queueAlerted).toBe(0);
    expect(summary.calendarAlerted).toBe(0);
    expect(summary.errors).toEqual([
      `queue alert ${BIZ}: notify down`,
      "queue alert 22222222-2222-4222-8222-222222222222: notify string",
      `calendar alert ${BIZ}: calendar down`,
      "calendar alert 22222222-2222-4222-8222-222222222222: calendar string"
    ]);
    expect(recordSystemLog).not.toHaveBeenCalled();
  });

  it("uses the default clock and client when the caller passes neither", async () => {
    const summary = await sweepQueueHealth();
    expect(createSupabaseServiceClient).toHaveBeenCalled();
    expect(summary.stuck).toBe(0);
    expect(summary.errors).toEqual([]);
  });
});
