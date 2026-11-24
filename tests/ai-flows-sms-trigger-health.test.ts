import { beforeEach, describe, expect, it, vi } from "vitest";

const defaultClientSpy = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: (...a: unknown[]) => defaultClientSpy(...a)
}));

const recordSystemLog = vi.fn();
vi.mock("@/lib/db/system-logs", () => ({
  recordSystemLog: (...a: unknown[]) => recordSystemLog(...a)
}));

const dispatchUrgentNotification = vi.fn();
vi.mock("@/lib/notifications/dispatch", () => ({
  dispatchUrgentNotification: (...a: unknown[]) => dispatchUrgentNotification(...a)
}));

import { queueHealthEmail } from "@/lib/ai-flows/queue-health-copy";
import {
  SMS_TRIGGER_LOOKBACK_MS,
  detectMissedSmsTriggers,
  sweepSmsTriggerHealth,
  type SmsJobInput
} from "@/lib/ai-flows/sms-trigger-health";

const NOW = new Date("2026-11-20T15:00:00.000Z");
const NOW_MS = NOW.getTime();
const BIZ = "11111111-1111-4111-8111-111111111111";
const BIZ_2 = "22222222-2222-4222-8222-222222222222";
const SENDER = "+14165550001";

type Result = { data: unknown; error: { message: string } | null };

/** Table-aware db stub for the sweep's query shapes (plus the lock RPC). */
function healthDb(opts: {
  flows: Result;
  jobsByBusiness?: Record<string, Result>;
  runsByBusiness?: Record<string, Result>;
  stateByBusiness?: Record<string, Result>;
  watermarksByBusiness?: Record<string, Result>;
  lock?: boolean;
  /** Fail only the incident state read, while the watermark read succeeds. */
  failIncidentState?: boolean;
  /** Fail the watermark upsert (the stamp path) with this error. */
  upsertError?: { message: string };
}) {
  /** Every upsert into aiflow_sms_trigger_watermarks, in call order. */
  const upsertCalls: Array<{ table: string; values: unknown; options: unknown }> = [];
  const from = vi.fn((table: string) => {
    const eqs: [string, unknown][] = [];
    const ins: [string, unknown][] = [];
    const builder: Record<string, unknown> = {};
    builder.select = vi.fn(() => builder);
    builder.eq = vi.fn((col: string, v: unknown) => {
      eqs.push([col, v]);
      return builder;
    });
    builder.is = vi.fn(() => builder);
    builder.in = vi.fn((col: string, v: unknown) => {
      ins.push([col, v]);
      return builder;
    });
    builder.gte = vi.fn(() => builder);
    builder.order = vi.fn(() => builder);
    builder.limit = vi.fn(() => builder);
    builder.upsert = vi.fn((values: unknown, options: unknown) => {
      upsertCalls.push({ table, values, options });
      if (opts.upsertError) return Promise.resolve({ data: null, error: opts.upsertError });
      return Promise.resolve({ data: [values], error: null });
    });
    builder.then = (onF: (v: Result) => unknown, onR?: (e: unknown) => unknown) => {
      const biz = eqs.find(([c]) => c === "business_id")?.[1];
      const byBiz = (m?: Record<string, Result>): Result =>
        (typeof biz === "string" ? m?.[biz] : undefined) ?? { data: [], error: null };
      let result: Result = { data: [], error: null };
      if (table === "ai_flows") result = opts.flows;
      else if (table === "sms_inbound_jobs") result = byBiz(opts.jobsByBusiness);
      else if (table === "ai_flow_runs") {
        // The runs query filters by flow_id, not business_id. Resolve the
        // business through the flows rows so a per-business stub still
        // answers for the right tenant.
        const flowIds = ins.find(([c]) => c === "flow_id")?.[1];
        const ids = Array.isArray(flowIds) ? flowIds : [];
        const flowRows = (
          Array.isArray(opts.flows.data) ? opts.flows.data : []
        ) as Array<{ id?: unknown; business_id?: unknown }>;
        const runBiz = ids
          .map((id) => flowRows.find((f) => f.id === id)?.business_id)
          .find((b): b is string => typeof b === "string");
        result = (runBiz ? opts.runsByBusiness?.[runBiz] : undefined) ?? {
          data: [],
          error: null
        };
      } else if (table === "aiflow_sms_trigger_watermarks") {
        result = byBiz(opts.watermarksByBusiness);
      } else if (table === "system_logs") {
        // The incident state read is the only system_logs query left; the
        // watermark load reads aiflow_sms_trigger_watermarks instead.
        result = byBiz(opts.stateByBusiness);
        if (opts.failIncidentState) {
          result = { data: null, error: { message: "logs down" } };
        }
      }
      return Promise.resolve(result).then(onF, onR);
    };
    return builder;
  });
  const rpc = vi.fn(async (fn: string) => {
    if (fn === "ai_flow_queue_health_try_lock") {
      return { data: opts.lock ?? true, error: null };
    }
    if (fn === "ai_flow_queue_health_unlock") return { data: true, error: null };
    return { data: null, error: null };
  });
  return { db: { from, rpc } as never, upsertCalls };
}

/** One persisted Telnyx inbound envelope, as sms_inbound_jobs stores it. */
function job(
  id: string,
  opts: { from?: string; text?: string; atMs?: number; createdAt?: string } = {}
) {
  const atMs = opts.atMs ?? NOW_MS - 60_000;
  return {
    id,
    payload: {
      data: {
        id: `evt-${id}`,
        payload: {
          from: { phone_number: opts.from ?? SENDER },
          to: [{ phone_number: "+18885550100" }],
          text: opts.text ?? "hi there"
        }
      }
    },
    created_at: opts.createdAt ?? new Date(atMs).toISOString()
  };
}

function cueFlow(id = "flow-1") {
  return {
    id,
    business_id: BIZ,
    definition: {
      trigger: {
        channel: "sms",
        correlationWindowMinutes: 0,
        conditions: [{ type: "contains", value: "LIVE TRANSFER" }]
      }
    }
  };
}

function cueJob(id = "job-1", atMs = NOW_MS - 250) {
  return job(id, { text: "LIVE TRANSFER: Jane Seller, 602-555-0100", atMs });
}

function stateRow(
  event: string,
  flowId: string,
  createdAt: string,
  extraPayload: Record<string, unknown> = {},
  level?: string
) {
  return {
    event,
    level: level ?? null,
    created_at: createdAt,
    payload: { flow_id: flowId, ...extraPayload }
  };
}

function smsJob(text: string, atMs: number, businessId = BIZ): SmsJobInput {
  return { jobId: `job-${atMs}`, businessId, from: SENDER, text, atMs };
}

/** A watermark table row stamped at notBeforeMs, as the sweep persists it. */
function watermarkRow(flowId: string, notBeforeMs: number) {
  return {
    business_id: BIZ,
    flow_id: flowId,
    not_before_ms: notBeforeMs,
    not_before_at: new Date(notBeforeMs).toISOString(),
    created_at: new Date(notBeforeMs).toISOString(),
    updated_at: new Date(notBeforeMs).toISOString()
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  defaultClientSpy.mockReset();
  recordSystemLog.mockResolvedValue(undefined);
  dispatchUrgentNotification.mockResolvedValue({ results: [] });
});

describe("detectMissedSmsTriggers", () => {
  const flow = {
    id: "flow-1",
    businessId: BIZ,
    definition: cueFlow().definition
  };

  it("flags a Cue-style 0-minute match with no run", () => {
    const missed = detectMissedSmsTriggers({
      flows: [flow],
      jobs: [smsJob("LIVE TRANSFER: Jane Seller, 602-555-0100", NOW_MS - 250)],
      runs: [],
      nowMs: NOW_MS
    });
    expect(missed).toHaveLength(1);
    expect(missed[0].flowId).toBe("flow-1");
    expect(missed[0].matchCount).toBe(1);
    expect(missed[0].firstMatchAtMs).toBe(NOW_MS - 250);
    expect(missed[0].lastMatchAtMs).toBe(NOW_MS - 250);
  });

  it("does not flag when a run started in the lookback", () => {
    const missed = detectMissedSmsTriggers({
      flows: [flow],
      jobs: [smsJob("LIVE TRANSFER: Jane Seller, 602-555-0100", NOW_MS - 250)],
      runs: [{ flowId: "flow-1", createdAt: new Date(NOW_MS - 200).toISOString() }],
      nowMs: NOW_MS
    });
    expect(missed).toEqual([]);
  });

  it("flags when the only run is older than the 24 hour lookback", () => {
    const missed = detectMissedSmsTriggers({
      flows: [flow],
      jobs: [smsJob("LIVE TRANSFER: Jane Seller, 602-555-0100", NOW_MS - 250)],
      runs: [
        {
          flowId: "flow-1",
          createdAt: new Date(NOW_MS - SMS_TRIGGER_LOOKBACK_MS - 1000).toISOString()
        }
      ],
      nowMs: NOW_MS
    });
    expect(missed).toHaveLength(1);
  });

  it("treats a run with an unparsable timestamp as a run (fail open)", () => {
    const missed = detectMissedSmsTriggers({
      flows: [flow],
      jobs: [smsJob("LIVE TRANSFER: Jane Seller, 602-555-0100", NOW_MS - 250)],
      runs: [{ flowId: "flow-1", createdAt: "not-a-time" }],
      nowMs: NOW_MS
    });
    expect(missed).toEqual([]);
  });

  it("flags the earlier LIVE TRANSFER, not the keyword-less follow-up", () => {
    const missed = detectMissedSmsTriggers({
      flows: [flow],
      jobs: [
        smsJob("LIVE TRANSFER: Jane Seller, 602-555-0100", NOW_MS - 30_000),
        smsJob("ok thanks", NOW_MS - 250)
      ],
      runs: [],
      nowMs: NOW_MS
    });
    expect(missed).toHaveLength(1);
    expect(missed[0].matchCount).toBe(1);
    expect(missed[0].firstMatchAtMs).toBe(NOW_MS - 30_000);
  });

  it("still correlates a 15-minute HomeLight text-then-link pair", () => {
    const homeLight = {
      id: "flow-hl",
      businessId: BIZ,
      definition: {
        trigger: {
          channel: "sms",
          correlationWindowMinutes: 15,
          conditions: [
            { type: "contains", value: "New HomeLight" },
            { type: "has_url" }
          ]
        }
      }
    };
    const missed = detectMissedSmsTriggers({
      flows: [homeLight],
      jobs: [
        smsJob("New HomeLight Warm Transfer: John Buyer", NOW_MS - 14 * 60_000),
        smsJob("View details https://hmlt.co/abc123", NOW_MS - 250)
      ],
      runs: [],
      nowMs: NOW_MS
    });
    expect(missed).toHaveLength(1);
    expect(missed[0].matchCount).toBe(1);
    expect(missed[0].firstMatchAtMs).toBe(NOW_MS - 250);
  });

  it("ignores flows with no SMS trigger and jobs from other businesses", () => {
    const missed = detectMissedSmsTriggers({
      flows: [
        { id: "flow-web", businessId: BIZ, definition: { trigger: { channel: "webhook", conditions: [] } } },
        flow
      ],
      jobs: [smsJob("LIVE TRANSFER: Jane Seller", NOW_MS - 250, BIZ_2)],
      runs: [],
      nowMs: NOW_MS
    });
    expect(missed).toEqual([]);
  });

  it("ignores matches before the watermark and flags matches after it", () => {
    const missed = detectMissedSmsTriggers({
      flows: [flow],
      jobs: [smsJob("LIVE TRANSFER: Jane Seller, 602-555-0100", NOW_MS - 2 * 60_000)],
      runs: [],
      nowMs: NOW_MS,
      notBeforeMs: NOW_MS - 60_000
    });
    expect(missed).toEqual([]);
    const after = detectMissedSmsTriggers({
      flows: [flow],
      jobs: [smsJob("LIVE TRANSFER: Jane Seller, 602-555-0100", NOW_MS - 250)],
      runs: [],
      nowMs: NOW_MS,
      notBeforeMs: NOW_MS - 60_000
    });
    expect(after).toHaveLength(1);
    expect(after[0].firstMatchAtMs).toBe(NOW_MS - 250);
  });

  it("applies a per-flow watermark and leaves other flows unwatermarked", () => {
    const acceptFlow = {
      id: "flow-accept",
      businessId: BIZ,
      definition: {
        trigger: {
          channel: "sms",
          correlationWindowMinutes: 0,
          conditions: [{ type: "contains", value: "ACCEPT" }]
        }
      }
    };
    const missed = detectMissedSmsTriggers({
      flows: [flow, acceptFlow],
      jobs: [
        smsJob("LIVE TRANSFER: Jane Seller, 602-555-0100", NOW_MS - 30_000),
        smsJob("ACCEPT: John Buyer", NOW_MS - 30_000)
      ],
      runs: [],
      nowMs: NOW_MS,
      notBeforeMsByFlow: new Map([["flow-1", NOW_MS - 20_000]])
    });
    expect(missed).toHaveLength(1);
    expect(missed[0].flowId).toBe("flow-accept");
  });

  it("still correlates a post-watermark candidate with pre-watermark context", () => {
    const homeLight = {
      id: "flow-hl",
      businessId: BIZ,
      definition: {
        trigger: {
          channel: "sms",
          correlationWindowMinutes: 15,
          conditions: [
            { type: "contains", value: "New HomeLight" },
            { type: "has_url" }
          ]
        }
      }
    };
    const missed = detectMissedSmsTriggers({
      flows: [homeLight],
      jobs: [
        smsJob("New HomeLight Warm Transfer: John Buyer", NOW_MS - 14 * 60_000),
        smsJob("View details https://hmlt.co/abc123", NOW_MS - 250)
      ],
      runs: [],
      nowMs: NOW_MS,
      notBeforeMs: NOW_MS - 60_000
    });
    expect(missed).toHaveLength(1);
    expect(missed[0].firstMatchAtMs).toBe(NOW_MS - 250);
  });

  it("skips a trigger whose from_matches refs failed to resolve", () => {
    const refFlow = {
      id: "flow-ref",
      businessId: BIZ,
      definition: {
        trigger: {
          channel: "sms",
          correlationWindowMinutes: 0,
          conditions: [
            {
              type: "from_matches",
              ref: { source: "contact", id: "c-1" }
            }
          ]
        }
      }
    };
    const jobs = [smsJob("hello", NOW_MS - 250)];
    expect(
      detectMissedSmsTriggers({
        flows: [refFlow],
        jobs,
        runs: [],
        nowMs: NOW_MS,
        refValuesByFlow: new Map([["flow-ref", [null]]])
      })
    ).toEqual([]);
    expect(
      detectMissedSmsTriggers({
        flows: [refFlow],
        jobs,
        runs: [],
        nowMs: NOW_MS,
        refValuesByFlow: new Map([["flow-ref", [new Map([["contact:c-1", [SENDER]]])]]])
      })
    ).toHaveLength(1);
  });
});

describe("sweepSmsTriggerHealth", () => {
  it("records pending on first observation and does not notify", async () => {
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: {
        [BIZ]: { data: [watermarkRow("flow-1", NOW_MS - 10 * 60_000)], error: null }
      }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary.flowsChecked).toBe(1);
    expect(summary.missed).toBe(1);
    expect(summary.pending).toBe(1);
    expect(summary.alerted).toBe(0);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "aiflow_sms_trigger_missed_pending" }),
      db
    );
  });

  it("stamps a watermark on the first sweep and stays quiet about historical misses", async () => {
    const { db, upsertCalls } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: {
        [BIZ]: { data: [cueJob("job-old", NOW_MS - 60 * 60_000)], error: null }
      },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      stateByBusiness: { [BIZ]: { data: [], error: null } }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary).toMatchObject({ flowsChecked: 1, missed: 0, pending: 0, alerted: 0 });
    expect(summary.errors).toEqual([]);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
    expect(recordSystemLog).not.toHaveBeenCalled();
    expect(upsertCalls).toHaveLength(1);
    expect(upsertCalls[0]).toEqual({
      table: "aiflow_sms_trigger_watermarks",
      values: {
        business_id: BIZ,
        flow_id: "flow-1",
        not_before_ms: NOW_MS,
        not_before_at: NOW.toISOString()
      },
      options: { onConflict: "business_id,flow_id", ignoreDuplicates: true }
    });
  });

  it("stays quiet about a miss from before the watermark on a later sweep", async () => {
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: {
        [BIZ]: { data: [cueJob("job-old", NOW_MS - 60 * 60_000)], error: null }
      },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: {
        [BIZ]: { data: [watermarkRow("flow-1", NOW_MS - 10 * 60_000)], error: null }
      }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary).toMatchObject({ flowsChecked: 1, missed: 0, pending: 0, alerted: 0 });
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
    expect(recordSystemLog).not.toHaveBeenCalled();
  });

  it("stays quiet when a flow is re-enabled after matching texts arrived while it was off", async () => {
    // Bugbot (Nov 23 2026): the watermark keeps the first-sweep
    // not_before_ms forever, so a flow disabled while matching texts
    // arrive and re-enabled within 24 hours pages for misses from while
    // it was off. The re-enable floor is ai_flows.enabled_changed_at,
    // stamped by the trg_ai_flows_enabled_changed trigger on every
    // enabled flip, so matches from before the re-enable never count.
    // Watermark T0 is 2 hours ago, the matching text arrived 1 hour ago
    // (while disabled), the flow was re-enabled 30 minutes ago.
    const { db } = healthDb({
      flows: {
        data: [
          {
            ...cueFlow(),
            enabled_changed_at: new Date(NOW_MS - 30 * 60_000).toISOString()
          }
        ],
        error: null
      },
      jobsByBusiness: {
        [BIZ]: { data: [cueJob("job-disabled", NOW_MS - 60 * 60_000)], error: null }
      },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: {
        [BIZ]: { data: [watermarkRow("flow-1", NOW_MS - 2 * 60 * 60_000)], error: null }
      }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary).toMatchObject({ flowsChecked: 1, missed: 0, pending: 0, alerted: 0 });
    expect(summary.errors).toEqual([]);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
    expect(recordSystemLog).not.toHaveBeenCalled();
  });

  it("still alerts for a real miss after re-enable", async () => {
    // Pin: the re-enable floor must not swallow a genuine miss. The flow
    // was re-enabled 1 hour ago, the matching text arrived after that,
    // and a recent pending log already confirms it, so the sweep pages.
    const { db } = healthDb({
      flows: {
        data: [
          {
            ...cueFlow(),
            enabled_changed_at: new Date(NOW_MS - 60 * 60_000).toISOString()
          }
        ],
        error: null
      },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: {
        [BIZ]: { data: [watermarkRow("flow-1", NOW_MS - 2 * 60 * 60_000)], error: null }
      },
      stateByBusiness: {
        [BIZ]: {
          data: [
            stateRow(
              "aiflow_sms_trigger_missed_pending",
              "flow-1",
              new Date(NOW_MS - 4 * 60_000).toISOString()
            )
          ],
          error: null
        }
      }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary.missed).toBe(1);
    expect(summary.alerted).toBe(1);
    expect(dispatchUrgentNotification).toHaveBeenCalledTimes(1);
    const call = vi.mocked(dispatchUrgentNotification).mock.calls[0][0];
    expect(call.payload).toMatchObject({ flow_id: "flow-1", match_count: 1 });
  });

  it("alerts for a miss that arrived after the watermark", async () => {
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: { [BIZ]: { data: [watermarkRow("flow-1", NOW_MS - 10 * 60_000)], error: null } },
      stateByBusiness: {
        [BIZ]: {
          data: [
            stateRow(
              "aiflow_sms_trigger_missed_pending",
              "flow-1",
              new Date(NOW_MS - 4 * 60_000).toISOString()
            ),
          ],
          error: null
        }
      }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary.missed).toBe(1);
    expect(summary.alerted).toBe(1);
    expect(summary.pending).toBe(0);
    expect(dispatchUrgentNotification).toHaveBeenCalledTimes(1);
    const call = vi.mocked(dispatchUrgentNotification).mock.calls[0][0];
    expect(call.payload).toMatchObject({ flow_id: "flow-1", match_count: 1 });
  });

  it("pages on the second consecutive sweep (recent pending log)", async () => {
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: { [BIZ]: { data: [watermarkRow("flow-1", NOW_MS - 10 * 60_000)], error: null } },
      stateByBusiness: {
        [BIZ]: {
          data: [
            stateRow(
              "aiflow_sms_trigger_missed_pending",
              "flow-1",
              new Date(NOW_MS - 4 * 60_000).toISOString()
            ),
          ],
          error: null
        }
      }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary.missed).toBe(1);
    expect(summary.alerted).toBe(1);
    expect(summary.pending).toBe(0);
    expect(dispatchUrgentNotification).toHaveBeenCalledTimes(1);
    const call = vi.mocked(dispatchUrgentNotification).mock.calls[0][0];
    expect(call.kind).toBe("aiflow_sms_trigger_missed");
    expect(call.businessId).toBe(BIZ);
    expect(call.summary).toContain("1 incoming text matched an automation");
    expect(call.payload).toMatchObject({ flow_id: "flow-1", match_count: 1, streak: 1 });
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "aiflow_sms_trigger_missed" }),
      db
    );
  });

  it("stays quiet when a matching run started", async () => {
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: {
        [BIZ]: {
          data: [{ flow_id: "flow-1", created_at: new Date(NOW_MS - 200).toISOString() }],
          error: null
        }
      },
      watermarksByBusiness: { [BIZ]: { data: [watermarkRow("flow-1", NOW_MS - 10 * 60_000)], error: null } }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary).toMatchObject({ flowsChecked: 1, missed: 0, pending: 0, alerted: 0 });
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
    expect(recordSystemLog).not.toHaveBeenCalled();
  });

  it("clears a previously pending flow once its run appears", async () => {
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: {
        [BIZ]: {
          data: [{ flow_id: "flow-1", created_at: new Date(NOW_MS - 200).toISOString() }],
          error: null
        }
      },
      watermarksByBusiness: { [BIZ]: { data: [watermarkRow("flow-1", NOW_MS - 10 * 60_000)], error: null } },
      stateByBusiness: {
        [BIZ]: {
          data: [
            stateRow(
              "aiflow_sms_trigger_missed_pending",
              "flow-1",
              new Date(NOW_MS - 4 * 60_000).toISOString()
            ),
          ],
          error: null
        }
      }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary.cleared).toBe(1);
    expect(summary.missed).toBe(0);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "aiflow_sms_trigger_missed_clear" }),
      db
    );
  });

  it("escalates an open warning still missing after 2 hours", async () => {
    const openedAt = new Date(NOW_MS - 3 * 60 * 60_000).toISOString();
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: { [BIZ]: { data: [watermarkRow("flow-1", NOW_MS - 10 * 60_000)], error: null } },
      stateByBusiness: {
        [BIZ]: {
          data: [
            stateRow("aiflow_sms_trigger_missed", "flow-1", openedAt, {
              streak: 3,
              opened_at: openedAt
            }, "warn"),
          ],
          error: null
        }
      }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary.escalated).toBe(1);
    expect(summary.alerted).toBe(0);
    const call = vi.mocked(dispatchUrgentNotification).mock.calls[0][0];
    expect(call.summary).toContain("still has not started");
    expect(call.payload).toMatchObject({ escalated: true, severity: "error", streak: 3 });
  });

  it("escalates with streak 1 when the open log stored no streak", async () => {
    const openedAt = new Date(NOW_MS - 3 * 60 * 60_000).toISOString();
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: { [BIZ]: { data: [watermarkRow("flow-1", NOW_MS - 10 * 60_000)], error: null } },
      stateByBusiness: {
        [BIZ]: {
          data: [
            stateRow("aiflow_sms_trigger_missed", "flow-1", openedAt, {
              opened_at: openedAt
            }, "warn"),
          ],
          error: null
        }
      }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary.escalated).toBe(1);
    const call = vi.mocked(dispatchUrgentNotification).mock.calls[0][0];
    expect(call.payload).toMatchObject({ streak: 1 });
  });

  it("stays quiet while an open warning is under 2 hours old", async () => {
    const openedAt = new Date(NOW_MS - 30 * 60_000).toISOString();
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: { [BIZ]: { data: [watermarkRow("flow-1", NOW_MS - 10 * 60_000)], error: null } },
      stateByBusiness: {
        [BIZ]: {
          data: [
            stateRow("aiflow_sms_trigger_missed", "flow-1", openedAt, {
              streak: 1,
              opened_at: openedAt
            }, "warn"),
          ],
          error: null
        }
      }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary).toMatchObject({ missed: 1, escalated: 0, alerted: 0, pending: 0 });
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
    expect(recordSystemLog).not.toHaveBeenCalled();
  });

  it("re-records pending when the pending log is stale", async () => {
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: { [BIZ]: { data: [watermarkRow("flow-1", NOW_MS - 10 * 60_000)], error: null } },
      stateByBusiness: {
        [BIZ]: {
          data: [
            stateRow(
              "aiflow_sms_trigger_missed_pending",
              "flow-1",
              new Date(NOW_MS - 2 * 60 * 60_000).toISOString()
            ),
          ],
          error: null
        }
      }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary).toMatchObject({ missed: 1, pending: 1, alerted: 0 });
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  it("re-records pending when the pending log has no usable timestamp", async () => {
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: { [BIZ]: { data: [watermarkRow("flow-1", NOW_MS - 10 * 60_000)], error: null } },
      stateByBusiness: {
        [BIZ]: {
          data: [stateRow("aiflow_sms_trigger_missed_pending", "flow-1", "not-a-time")],
          error: null
        }
      }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary).toMatchObject({ missed: 1, pending: 1, alerted: 0 });
  });

  it("pages with the streak continued from an older open log", async () => {
    const openedAt = new Date(NOW_MS - 3 * 60 * 60_000).toISOString();
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: { [BIZ]: { data: [watermarkRow("flow-1", NOW_MS - 10 * 60_000)], error: null } },
      stateByBusiness: {
        [BIZ]: {
          data: [
            stateRow(
              "aiflow_sms_trigger_missed_pending",
              "flow-1",
              new Date(NOW_MS - 4 * 60_000).toISOString()
            ),
            stateRow("aiflow_sms_trigger_missed", "flow-1", openedAt, {
              streak: "2",
              opened_at: openedAt
            }, "warn"),
            // Malformed rows never become flow state.
            { event: "aiflow_sms_trigger_missed_pending", created_at: openedAt },
            { event: 4, created_at: openedAt, payload: { flow_id: "flow-1" } },
          ],
          error: null
        }
      }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary.alerted).toBe(1);
    const call = vi.mocked(dispatchUrgentNotification).mock.calls[0][0];
    expect(call.payload).toMatchObject({ streak: 3 });
  });

  it("does not clear twice when the latest state is already a clear", async () => {
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: {
        [BIZ]: {
          data: [{ flow_id: "flow-1", created_at: new Date(NOW_MS - 200).toISOString() }],
          error: null
        }
      },
      watermarksByBusiness: { [BIZ]: { data: [watermarkRow("flow-1", NOW_MS - 10 * 60_000)], error: null } },
      stateByBusiness: {
        [BIZ]: {
          data: [
            stateRow(
              "aiflow_sms_trigger_missed_clear",
              "flow-1",
              new Date(NOW_MS - 60_000).toISOString()
            ),
          ],
          error: null
        }
      }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary).toMatchObject({ missed: 0, cleared: 0 });
    expect(recordSystemLog).not.toHaveBeenCalled();
  });

  it("skips a business whose run load fails, and one whose state read fails", async () => {
    const badFlow = { ...cueFlow("flow-bad"), business_id: BIZ_2 };
    const { db } = healthDb({
      flows: { data: [cueFlow(), badFlow], error: null },
      jobsByBusiness: {
        [BIZ]: { data: [cueJob()], error: null },
        [BIZ_2]: { data: [cueJob("job-2")], error: null }
      },
      runsByBusiness: {
        [BIZ]: { data: [], error: null },
        [BIZ_2]: { data: null, error: { message: "runs down" } }
      },
      watermarksByBusiness: {
        [BIZ]: { data: [watermarkRow("flow-1", NOW_MS - 10 * 60_000)], error: null },
        [BIZ_2]: { data: [], error: null }
      }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary.flowsChecked).toBe(1);
    expect(summary.pending).toBe(1);
    expect(summary.errors).toHaveLength(1);
    expect(summary.errors[0]).toContain(BIZ_2);
  });

  it("skips a business whose run load hits the cap rather than paging on partial data", async () => {
    const runs = Array.from({ length: 1000 }, (_, i) => ({
      flow_id: "flow-1",
      created_at: new Date(NOW_MS - i * 1000).toISOString()
    }));
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: { [BIZ]: { data: runs, error: null } },
      stateByBusiness: { [BIZ]: { data: [], error: null } }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary).toMatchObject({ flowsChecked: 0, missed: 0 });
    expect(summary.errors).toHaveLength(1);
       expect(summary.errors[0]).toContain("truncated");
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  it("flags truncation when the job load hits the cap but still evaluates", async () => {
    const jobs = Array.from({ length: 1000 }, (_, i) => cueJob(`job-${i}`, NOW_MS - i * 1000));
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: jobs, error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: { [BIZ]: { data: [watermarkRow("flow-1", NOW_MS - 10 * 60_000)], error: null } }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary.truncated).toBe(true);
    expect(summary.missed).toBe(1);
  });

  it("skips a business whose watermark read fails", async () => {
    // The watermark read fails first: the business is skipped before any
    // match is evaluated or paged on.
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: { [BIZ]: { data: null, error: { message: "watermarks down" } } }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary).toMatchObject({ flowsChecked: 0, missed: 0, pending: 0, alerted: 0 });
    expect(summary.errors).toHaveLength(1);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  it("keeps the first watermark when the load returns duplicates and malformed rows", async () => {
    const { db, upsertCalls } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: {
        [BIZ]: { data: [cueJob("job-mid", NOW_MS - 7 * 60_000)], error: null }
      },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: {
        [BIZ]: {
          data: [
            watermarkRow("flow-1", NOW_MS - 10 * 60_000),
            // Duplicate of the first row: skipped, so the later stamp never wins.
            watermarkRow("flow-1", NOW_MS - 5 * 60_000),
            // Malformed rows: no usable flow id, skipped.
            { ...watermarkRow("flow-1", NOW_MS - 5 * 60_000), flow_id: "" },
            { ...watermarkRow("flow-1", NOW_MS - 5 * 60_000), flow_id: 42 }
          ],
          error: null
        }
      },
      stateByBusiness: { [BIZ]: { data: [], error: null } }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    // The job is after the first watermark (10 minutes ago) but before the
    // duplicate stamp (5 minutes ago): only the first watermark counts.
    expect(summary).toMatchObject({ flowsChecked: 1, missed: 1, pending: 1, alerted: 0 });
    expect(summary.errors).toEqual([]);
    expect(upsertCalls).toHaveLength(0);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  it("skips a business whose watermark stamp fails", async () => {
    // No watermark rows, so the first sweep stamps one. The upsert fails,
    // so the business is skipped rather than evaluated on partial state.
    const { db, upsertCalls } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: {
        [BIZ]: { data: [cueJob("job-old", NOW_MS - 60 * 60_000)], error: null }
      },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      stateByBusiness: { [BIZ]: { data: [], error: null } },
      upsertError: { message: "stamp down" }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary).toMatchObject({ flowsChecked: 0, missed: 0, pending: 0, alerted: 0 });
    expect(summary.errors).toHaveLength(1);
    expect(summary.errors[0]).toContain(`sms trigger health ${BIZ}`);
    expect(summary.errors[0]).toContain("sms incident watermark stamp: stamp down");
    expect(upsertCalls).toHaveLength(1);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
    expect(recordSystemLog).not.toHaveBeenCalled();
  });

  it("stamps a watermark when the watermark load returns a null page", async () => {
    // A null watermark page loads as no rows, so the first sweep stamps.
    const { db, upsertCalls } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: {
        [BIZ]: { data: [cueJob("job-old", NOW_MS - 60 * 60_000)], error: null }
      },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: { [BIZ]: { data: null, error: null } },
      stateByBusiness: { [BIZ]: { data: [], error: null } }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary).toMatchObject({ flowsChecked: 1, missed: 0, pending: 0, alerted: 0 });
    expect(summary.errors).toEqual([]);
    expect(upsertCalls).toHaveLength(1);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
    expect(recordSystemLog).not.toHaveBeenCalled();
  });

  it("skips a business whose incident state read fails after the watermark loads", async () => {
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: {
        [BIZ]: { data: [watermarkRow("flow-1", NOW_MS - 10 * 60_000)], error: null }
      },
      failIncidentState: true
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary).toMatchObject({ flowsChecked: 1, missed: 1, pending: 0, alerted: 0 });
    expect(summary.errors).toHaveLength(1);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  it("honors a watermark stored as an ISO timestamp", async () => {
    const stampedAt = new Date(NOW_MS - 10 * 60_000).toISOString();
    const { db, upsertCalls } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: {
        [BIZ]: {
          data: [{ ...watermarkRow("flow-1", NOW_MS - 10 * 60_000), not_before_ms: null }],
          error: null
        }
      }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary).toMatchObject({ flowsChecked: 1, missed: 1, pending: 1, alerted: 0 });
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
    expect(upsertCalls).toHaveLength(0);
    expect(recordSystemLog).toHaveBeenCalledTimes(1);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "aiflow_sms_trigger_missed_pending" }),
      db
    );
  });

  it("re-stamps when the watermark holds an unparsable timestamp", async () => {
    const { db, upsertCalls } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: {
        [BIZ]: { data: [cueJob("job-old", NOW_MS - 60 * 60_000)], error: null }
      },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: {
        [BIZ]: {
          data: [
            {
              ...watermarkRow("flow-1", NOW_MS - 10 * 60_000),
              not_before_ms: null,
              not_before_at: "not-a-time"
            }
          ],
          error: null
        }
      }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary).toMatchObject({ flowsChecked: 1, missed: 0, pending: 0, alerted: 0 });
    expect(summary.errors).toEqual([]);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
    expect(recordSystemLog).not.toHaveBeenCalled();
    expect(upsertCalls).toHaveLength(1);
    expect(upsertCalls[0].values).toMatchObject({
      business_id: BIZ,
      flow_id: "flow-1",
      not_before_ms: NOW_MS
    });
  });

  it("re-stamps when the watermark row holds no timestamp", async () => {
    const { db, upsertCalls } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: {
        [BIZ]: { data: [cueJob("job-old", NOW_MS - 60 * 60_000)], error: null }
      },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: {
        [BIZ]: {
          data: [
            {
              ...watermarkRow("flow-1", NOW_MS - 10 * 60_000),
              not_before_ms: null,
              not_before_at: null
            }
          ],
          error: null
        }
      }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary).toMatchObject({ flowsChecked: 1, missed: 0, pending: 0, alerted: 0 });
    expect(summary.errors).toEqual([]);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
    expect(recordSystemLog).not.toHaveBeenCalled();
    expect(upsertCalls).toHaveLength(1);
    expect(upsertCalls[0].values).toMatchObject({
      business_id: BIZ,
      flow_id: "flow-1",
      not_before_ms: NOW_MS
    });
  });

  it.each([14, 30])(
    "honors a watermark stamped %i days ago instead of re-stamping at now",
    async (days) => {
      // Regression: the old system_logs watermark was pruned after 30 days,
      // so a sweep past that age re-stamped at now and silently hid a real
      // miss. The dedicated table is never pruned, so the old stamp holds.
      const stampedMs = NOW_MS - days * 24 * 60 * 60_000;
      const { db, upsertCalls } = healthDb({
        flows: { data: [cueFlow()], error: null },
        jobsByBusiness: {
          [BIZ]: {
            data: [
              // Before the watermark: never alerts, even though the sweep
              // sees it.
              cueJob("job-before", stampedMs - 60_000),
              // After the watermark: the real miss, still inside the 24h
              // lookback.
              cueJob("job-after", NOW_MS - 250)
            ],
            error: null
          }
        },
        runsByBusiness: { [BIZ]: { data: [], error: null } },
        watermarksByBusiness: {
          [BIZ]: { data: [watermarkRow("flow-1", stampedMs)], error: null }
        },
        stateByBusiness: { [BIZ]: { data: [], error: null } }
      });
      const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
      expect(summary).toMatchObject({ flowsChecked: 1, missed: 1, pending: 1, alerted: 0 });
      expect(summary.errors).toEqual([]);
      expect(dispatchUrgentNotification).not.toHaveBeenCalled();
      // No re-stamp: the old watermark row still stands.
      expect(upsertCalls).toHaveLength(0);
      // Only the pending log is written, with just the post-watermark match.
      expect(recordSystemLog).toHaveBeenCalledTimes(1);
      expect(recordSystemLog).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "aiflow_sms_trigger_missed_pending",
          payload: expect.objectContaining({ flow_id: "flow-1", match_count: 1 })
        }),
        db
      );
    }
  );

  it("records an escalation notify failure without paging twice", async () => {
    dispatchUrgentNotification.mockRejectedValueOnce(new Error("dispatch down"));
    const openedAt = new Date(NOW_MS - 3 * 60 * 60_000).toISOString();
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: { [BIZ]: { data: [watermarkRow("flow-1", NOW_MS - 10 * 60_000)], error: null } },
      stateByBusiness: {
        [BIZ]: {
          data: [
            stateRow("aiflow_sms_trigger_missed", "flow-1", openedAt, {
              streak: 1,
              opened_at: openedAt
            }, "warn"),
          ],
          error: null
        }
      }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary).toMatchObject({ escalated: 0 });
    expect(summary.errors).toHaveLength(1);
  });

  it("records a lock failure and a failed unlock", async () => {
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: { [BIZ]: { data: [watermarkRow("flow-1", NOW_MS - 10 * 60_000)], error: null } }
    });
    const rpc = (db as unknown as { rpc: ReturnType<typeof vi.fn> }).rpc;
    vi.mocked(rpc).mockImplementationOnce(async () => ({
      data: null,
      error: { message: "lock down" }
    }));
    const locked = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(locked.errors).toHaveLength(1);
    expect(locked.errors[0]).toContain("sweep lock");

    vi.mocked(rpc).mockImplementation(async (fn: string) => {
      if (fn === "ai_flow_queue_health_try_lock") return { data: true, error: null };
      if (fn === "ai_flow_queue_health_unlock") {
        return { data: null, error: { message: "unlock down" } };
      }
      return { data: null, error: null };
    });
    const unlocked = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(unlocked.pending).toBe(1);
    expect(unlocked.errors).toHaveLength(1);
    expect(unlocked.errors[0]).toContain("sweep unlock");
  });

  it("records a client creation failure when no client is injected", async () => {
    vi.mocked(defaultClientSpy).mockRejectedValueOnce(new Error("no service client"));
    const summary = await sweepSmsTriggerHealth({ now: NOW });
    expect(summary.errors).toHaveLength(1);
    expect(summary.errors[0]).toContain("sms trigger health client");
  });

  it("records a sweep failure when the flows query throws", async () => {
    const throwing = {
      from: vi.fn(() => {
        throw new Error("from exploded");
      }),
      rpc: vi.fn(async (fn: string) => {
        if (fn === "ai_flow_queue_health_try_lock") return { data: true, error: null };
        if (fn === "ai_flow_queue_health_unlock") return { data: true, error: null };
        return { data: null, error: null };
      })
    };
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: throwing as never });
    expect(summary.errors).toHaveLength(1);
    expect(summary.errors[0]).toContain("sms trigger health sweep");
  });

  it("skips job rows with no usable sender, payload, or timestamp", async () => {
    const noFrom = job("job-nofrom", { text: "LIVE TRANSFER: Jane Seller" });
    delete (noFrom.payload.data.payload as Record<string, unknown>).from;
    const badTime = job("job-badtime", { text: "LIVE TRANSFER: Jane Seller" });
    badTime.created_at = "not-a-time";
    const noData = {
      id: "job-nodata",
      payload: {},
      created_at: new Date(NOW_MS - 60_000).toISOString()
    };
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: [noFrom, badTime, noData], error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      stateByBusiness: { [BIZ]: { data: [], error: null } }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary).toMatchObject({ flowsChecked: 1, missed: 0, pending: 0 });
  });

  it("skips the sweep when another sweep holds the lease", async () => {
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      stateByBusiness: { [BIZ]: { data: [], error: null } },
      lock: false
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary).toMatchObject({ leaseSkipped: 1, flowsChecked: 0, missed: 0 });
    expect(summary.errors).toEqual([]);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  it("records a lock RPC throw for Error and non-Error rejections", async () => {
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      stateByBusiness: { [BIZ]: { data: [], error: null } }
    });
    const rpc = (db as unknown as { rpc: ReturnType<typeof vi.fn> }).rpc;
    vi.mocked(rpc).mockRejectedValueOnce(new Error("lock exploded"));
    const first = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(first.errors).toHaveLength(1);
    expect(first.errors[0]).toContain("sweep lock: lock exploded");

    vi.mocked(rpc).mockRejectedValueOnce("lock exploded");
    const second = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(second.errors).toHaveLength(1);
    expect(second.errors[0]).toContain("sweep lock: lock exploded");
  });

  it("records a lock error with no message using the RPC name", async () => {
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      stateByBusiness: { [BIZ]: { data: [], error: null } }
    });
    const rpc = (db as unknown as { rpc: ReturnType<typeof vi.fn> }).rpc;
    vi.mocked(rpc).mockImplementationOnce(async () => ({ data: null, error: {} }));
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary.errors).toEqual(["sweep lock: ai_flow_queue_health_try_lock"]);
  });

  it("records a flows query error instead of sweeping", async () => {
    const { db } = healthDb({
      flows: { data: null, error: { message: "flows down" } },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      stateByBusiness: { [BIZ]: { data: [], error: null } }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary).toMatchObject({ flowsChecked: 0, missed: 0 });
    expect(summary.errors).toEqual(["sms trigger flows: flows down"]);
  });

  it("treats a null flows page as no flows", async () => {
    const { db } = healthDb({
      flows: { data: null, error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      stateByBusiness: { [BIZ]: { data: [], error: null } }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary).toMatchObject({
      flowsChecked: 0,
      missed: 0,
      pending: 0,
      alerted: 0
    });
    expect(summary.errors).toEqual([]);
  });

  it("records a jobs query error for the business", async () => {
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: null, error: { message: "jobs down" } } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      stateByBusiness: { [BIZ]: { data: [], error: null } }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary).toMatchObject({ flowsChecked: 0, missed: 0 });
    expect(summary.errors).toHaveLength(1);
    expect(summary.errors[0]).toContain(`sms trigger health ${BIZ}`);
    expect(summary.errors[0]).toContain("sms jobs: jobs down");
  });

  it("treats null jobs, runs, and state pages as empty", async () => {
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: null, error: null } },
      runsByBusiness: { [BIZ]: { data: null, error: null } },
      stateByBusiness: { [BIZ]: { data: null, error: null } }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary).toMatchObject({ flowsChecked: 1, missed: 0, pending: 0 });
    expect(summary.errors).toEqual([]);
  });

  it("pages with the plural copy when two texts matched", async () => {
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: {
        [BIZ]: { data: [cueJob("job-1", NOW_MS - 30_000), cueJob("job-2", NOW_MS - 250)], error: null }
      },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: { [BIZ]: { data: [watermarkRow("flow-1", NOW_MS - 10 * 60_000)], error: null } },
      stateByBusiness: {
        [BIZ]: {
          data: [
            stateRow(
              "aiflow_sms_trigger_missed_pending",
              "flow-1",
              new Date(NOW_MS - 4 * 60_000).toISOString()
            ),
          ],
          error: null
        }
      }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary.alerted).toBe(1);
    const call = vi.mocked(dispatchUrgentNotification).mock.calls[0][0];
    expect(call.summary).toContain("2 incoming texts matched an automation");
    expect(call.payload).toMatchObject({ match_count: 2 });
  });

  it("renders the missed-texts email through the notify template callback", async () => {
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: { [BIZ]: { data: [watermarkRow("flow-1", NOW_MS - 10 * 60_000)], error: null } },
      stateByBusiness: {
        [BIZ]: {
          data: [
            stateRow(
              "aiflow_sms_trigger_missed_pending",
              "flow-1",
              new Date(NOW_MS - 4 * 60_000).toISOString()
            ),
          ],
          error: null
        }
      }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary.alerted).toBe(1);
    const call = vi.mocked(dispatchUrgentNotification).mock.calls[0][0];
    expect(typeof call.emailTemplate).toBe("function");
    expect(call.emailTemplate?.("en").subject).toBe(
      "Warning: an automation missed incoming texts"
    );
    expect(call.emailTemplate?.("es").subject).toBe(
      "Aviso: una automatización no atendió mensajes entrantes"
    );
  });

  it("records an alert notify failure without paging", async () => {
    dispatchUrgentNotification.mockRejectedValueOnce("dispatch down");
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: { [BIZ]: { data: [watermarkRow("flow-1", NOW_MS - 10 * 60_000)], error: null } },
      stateByBusiness: {
        [BIZ]: {
          data: [
            stateRow(
              "aiflow_sms_trigger_missed_pending",
              "flow-1",
              new Date(NOW_MS - 4 * 60_000).toISOString()
            ),
          ],
          error: null
        }
      }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary).toMatchObject({ alerted: 0, pending: 0 });
    expect(summary.errors).toHaveLength(1);
    expect(summary.errors[0]).toContain("sms trigger alert");
    expect(summary.errors[0]).toContain("dispatch down");
  });

  it("escalates an open warning with no opened_at using its created_at", async () => {
    const openedAt = new Date(NOW_MS - 3 * 60 * 60_000).toISOString();
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: { [BIZ]: { data: [watermarkRow("flow-1", NOW_MS - 10 * 60_000)], error: null } },
      stateByBusiness: {
        [BIZ]: {
          data: [
            stateRow("aiflow_sms_trigger_missed", "flow-1", openedAt, { streak: 2 }, "warn"),
          ],
          error: null
        }
      }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary.escalated).toBe(1);
    const call = vi.mocked(dispatchUrgentNotification).mock.calls[0][0];
    expect(call.payload).toMatchObject({ escalated: true, streak: 2 });
  });

  it("escalates with the plural copy when two texts matched", async () => {
    const openedAt = new Date(NOW_MS - 3 * 60 * 60_000).toISOString();
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: {
        [BIZ]: { data: [cueJob("job-1", NOW_MS - 30_000), cueJob("job-2", NOW_MS - 250)], error: null }
      },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: { [BIZ]: { data: [watermarkRow("flow-1", NOW_MS - 10 * 60_000)], error: null } },
      stateByBusiness: {
        [BIZ]: {
          data: [
            stateRow("aiflow_sms_trigger_missed", "flow-1", openedAt, {
              streak: 1,
              opened_at: openedAt
            }, "warn"),
          ],
          error: null
        }
      }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary.escalated).toBe(1);
    const call = vi.mocked(dispatchUrgentNotification).mock.calls[0][0];
    expect(call.summary).toContain("2 incoming texts matched an automation");
    expect(call.summary).toContain("still has not started");
  });

  it("skips a non-incident state row instead of letting it shadow an open warning", async () => {
    const openedAt = new Date(NOW_MS - 30 * 60_000).toISOString();
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: { [BIZ]: { data: [watermarkRow("flow-1", NOW_MS - 10 * 60_000)], error: null } },
      stateByBusiness: {
        [BIZ]: {
          data: [
            stateRow("sms_sent", "flow-1", new Date(NOW_MS - 60_000).toISOString()),
            stateRow("aiflow_sms_trigger_missed", "flow-1", openedAt, {
              streak: 1,
              opened_at: openedAt
            }, "warn"),
          ],
          error: null
        }
      }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary).toMatchObject({ missed: 1, pending: 0, alerted: 0, escalated: 0 });
    expect(summary.errors).toEqual([]);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  it("skips a trigger whose from_matches refs throw instead of resolving", async () => {
    const refFlow = {
      id: "flow-ref",
      business_id: BIZ,
      definition: {
        trigger: {
          channel: "sms",
          correlationWindowMinutes: 0,
          conditions: [{ type: "from_matches", ref: { source: "employee", id: "e-1" } }]
        }
      }
    };
    const { db } = healthDb({
      flows: { data: [refFlow], error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      stateByBusiness: { [BIZ]: { data: [], error: null } }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary).toMatchObject({ flowsChecked: 1, missed: 0, pending: 0 });
    expect(summary.errors).toEqual([]);
  });

  it("uses the default correlation window when the trigger sets none", async () => {
    const noWindowFlow = {
      id: "flow-1",
      business_id: BIZ,
      definition: {
        trigger: {
          channel: "sms",
          conditions: [{ type: "contains", value: "LIVE TRANSFER" }]
        }
      }
    };
    const { db } = healthDb({
      flows: { data: [noWindowFlow], error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: { [BIZ]: { data: [watermarkRow("flow-1", NOW_MS - 10 * 60_000)], error: null } }
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary).toMatchObject({ flowsChecked: 1, missed: 1, pending: 1 });
  });

  it("sweeps with a fresh clock when no time is passed", async () => {
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: {
        [BIZ]: {
          data: [
            job("job-now", {
              text: "LIVE TRANSFER: Jane Seller, 602-555-0100",
              atMs: Date.now() - 250
            })
          ],
          error: null
        }
      },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      watermarksByBusiness: { [BIZ]: { data: [watermarkRow("flow-1", NOW_MS - 10 * 60_000)], error: null } }
    });
    const summary = await sweepSmsTriggerHealth({ client: db });
    expect(summary).toMatchObject({ flowsChecked: 1, missed: 1, pending: 1 });
    expect(summary.errors).toEqual([]);
  });

  it("records a client creation failure for a non-Error rejection", async () => {
    vi.mocked(defaultClientSpy).mockRejectedValueOnce("no client");
    const summary = await sweepSmsTriggerHealth({ now: NOW });
    expect(summary.errors).toHaveLength(1);
    expect(summary.errors[0]).toContain("sms trigger health client: no client");
  });

  it("records a per-business failure when the jobs load throws a non-Error", async () => {
    const { db } = healthDb({
      flows: { data: [cueFlow()], error: null },
      jobsByBusiness: { [BIZ]: { data: [cueJob()], error: null } },
      runsByBusiness: { [BIZ]: { data: [], error: null } },
      stateByBusiness: { [BIZ]: { data: [], error: null } }
    });
    const innerFrom = (db as unknown as { from: (table: string) => unknown }).from;
    (db as unknown as { from: unknown }).from = vi.fn((table: string) => {
      if (table === "sms_inbound_jobs") throw "jobs exploded";
      return innerFrom(table);
    });
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: db });
    expect(summary).toMatchObject({ flowsChecked: 0, missed: 0 });
    expect(summary.errors).toHaveLength(1);
    expect(summary.errors[0]).toContain(`sms trigger health ${BIZ}: jobs exploded`);
  });

  it("records a sweep failure when the flows load throws a non-Error", async () => {
    const throwing = {
      from: vi.fn(() => {
        throw "from exploded";
      }),
      rpc: vi.fn(async (fn: string) => {
        if (fn === "ai_flow_queue_health_try_lock") return { data: true, error: null };
        if (fn === "ai_flow_queue_health_unlock") return { data: true, error: null };
        return { data: null, error: null };
      })
    };
    const summary = await sweepSmsTriggerHealth({ now: NOW, client: throwing as never });
    expect(summary.errors).toHaveLength(1);
    expect(summary.errors[0]).toContain("sms trigger health sweep: from exploded");
  });
});

describe("queueHealthEmail sms_trigger kind", () => {
  it("renders the missed-texts copy in both locales", () => {
    const en = queueHealthEmail("sms_trigger", "en", 2, "warn", false);
    expect(en.subject).toBe("Warning: an automation missed incoming texts");
    expect(en.body).toContain("2 incoming texts matched an automation");
    expect(en.ctaPath).toBe("/dashboard/aiflows");
    const es = queueHealthEmail("sms_trigger", "es", 1, "error", true);
    expect(es.subject).toBe("Una automatización no atendió mensajes entrantes");
    expect(es.body).toContain("1 mensajes entrantes coincidieron");
    expect(es.body).toContain("ahora es un error del sistema");
  });
});
