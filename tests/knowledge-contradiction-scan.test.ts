import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import {
  alertConflict,
  collectFlowStepTexts,
  CONFLICT_ALERT_RETRY_WINDOW_DAYS,
  listRecentOutboundMessages,
  scanAllBusinesses,
  scanBusiness,
  shouldRetryAlert,
  type RecentOutbound
} from "@/lib/knowledge-contradictions/scan";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import type { AiFlowRow } from "@/lib/ai-flows/db";

const BIZ = "biz-1";
const FLOW_ID = "b8cf86d6-0000-4000-8000-000000000000";

function kypDeps(overrides: Record<string, unknown> = {}) {
  const dispatch = vi.fn().mockResolvedValue({ ok: true });
  const insert = vi.fn().mockImplementation(async (_biz: string, detected: unknown) => ({
    id: "conflict-1",
    business_id: BIZ,
    fact_key: "price",
    status: "open",
    values: (detected as { values: unknown }).values
  }));
  const updateValues = vi.fn().mockResolvedValue(undefined);
  const markDispatched = vi.fn().mockResolvedValue(undefined);
  const deps = {
    fetchConfig: vi.fn().mockResolvedValue({
      identity_md: "## Pricing\nOur weekly rate is $100/week.",
      soul_md: "",
      memory_md: "The owner confirmed the price is $100/week.",
      website_md: "",
      profile_md: ""
    }),
    fetchFacts: vi.fn().mockResolvedValue([]),
    fetchFlows: vi.fn().mockResolvedValue([
      {
        id: FLOW_ID,
        business_id: BIZ,
        name: "KYP Leads",
        enabled: true,
        definition: {
          version: 1,
          trigger: { type: "manual" },
          steps: [
            { id: "send_sms", type: "send_sms", body: "Your first week is just $200/week." },
            { id: "send_email", type: "send_email", subject: "Welcome", body: "Membership is $800/month." }
          ]
        },
        created_by: null,
        created_at: "2026-11-01T00:00:00Z",
        updated_at: "2026-11-01T00:00:00Z"
      } as unknown as AiFlowRow
    ]),
    fetchOutbound: vi.fn().mockResolvedValue({ sms: [], email: [] } as RecentOutbound),
    findMatching: vi.fn().mockResolvedValue(null),
    listResolved: vi.fn().mockResolvedValue([]),
    insert,
    updateValues,
    markAlerted: vi.fn().mockResolvedValue(undefined),
    markDispatched,
    dispatch,
    scheduleVault: vi.fn(),
    extractPolicies: vi.fn().mockResolvedValue({ ok: true, facts: [] }),
    now: () => new Date("2026-11-20T15:00:00Z"),
    ...overrides
  };
  return { deps, dispatch, insert, updateValues, markDispatched };
}

/** The KYP open row as the store holds it: the $200 cluster is anchored on $800/month. */
function kypOpenRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "conflict-1",
    business_id: BIZ,
    fact_key: "price",
    status: "open",
    values: [
      {
        displayValue: "$100/week",
        displayValues: ["$100/week"],
        normalized: (100 * 52) / 12,
        unit: "week",
        locations: []
      },
      {
        displayValue: "$200/week",
        displayValues: ["$200/week", "$800/month"],
        normalized: 800,
        unit: "month",
        locations: []
      }
    ],
    alerted_at: "2026-11-20T15:05:00Z",
    dispatched_at: null,
    ...overrides
  };
}

describe("knowledge-contradiction scan", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("collects only the customer-visible text of flow steps", () => {
    const texts = collectFlowStepTexts({
      version: 1,
      trigger: { type: "manual" },
      steps: [
        { id: "s1", type: "send_sms", body: "Hi, $100/week." },
        { id: "s2", type: "send_email", subject: "Welcome", body: "Billed $800/month." },
        { id: "s3", type: "wait", seconds: 60 },
        { type: "send_sms", body: "No id, skipped." },
        { id: "s4", type: "send_sms", body: "   " },
        "not-an-object",
        null
      ]
    });
    expect(texts).toEqual([
      { stepId: "s1", stepType: "send_sms", field: "body", text: "Hi, $100/week." },
      { stepId: "s2", stepType: "send_email", field: "subject", text: "Welcome" },
      { stepId: "s2", stepType: "send_email", field: "body", text: "Billed $800/month." }
    ]);
    expect(collectFlowStepTexts(null)).toEqual([]);
    expect(collectFlowStepTexts({})).toEqual([]);
    expect(collectFlowStepTexts({ steps: "nope" })).toEqual([]);
  });

  it("skips a step with an id but no type", () => {
    const texts = collectFlowStepTexts({
      version: 1,
      trigger: { type: "manual" },
      steps: [
        { id: "s1", body: "Rate $100/week." },
        { id: "s2", type: "send_sms", body: "Rate $200/week." }
      ]
    });
    expect(texts).toEqual([{ stepId: "s2", stepType: "send_sms", field: "body", text: "Rate $200/week." }]);
  });

  it("scans soul, memory facts, and outbound messages as sources", async () => {
    const { deps, insert } = kypDeps({
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "Our weekly rate is $100/week.",
        soul_md: "Be kind. Our weekly rate is $300/week.",
        memory_md: "",
        website_md: "",
        profile_md: ""
      }),
      fetchFacts: vi.fn().mockResolvedValue([
        {
          id: "fact-1",
          subject_entity_id: "entity-1",
          predicate: "weekly_price",
          object_value: "$200/week",
          source_text: ""
        },
        {
          id: "fact-2",
          subject_entity_id: "entity-1",
          predicate: "empty_fact",
          object_value: "",
          source_text: ""
        },
        {
          id: "fact-3",
          subject_entity_id: "entity-1",
          predicate: "value_only_fact",
          object_value: null,
          source_text: "$200/week"
        },
        {
          id: "fact-4",
          subject_entity_id: "entity-1",
          predicate: "text_only_fact",
          object_value: "$200/week",
          source_text: null
        }
      ]),
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchOutbound: vi.fn().mockResolvedValue({
        sms: [{ id: "sms-1", body: "Rate $800/month.", created_at: "not-a-date" }],
        email: [
          { id: "em-1", subject: "Hi", body_preview: "Rate $800/month.", created_at: "2026-11-19T00:00:00Z" },
          { id: "em-2", subject: null, body_preview: null, created_at: "2026-11-19T00:00:00Z" }
        ]
      } as RecentOutbound)
    });
    const result = await scanBusiness(BIZ, deps);
    expect(result.sourcesScanned).toBe(7);
    expect(result.conflictsFound).toBe(1);
    expect(result.newConflicts).toBe(1);
    expect(insert).toHaveBeenCalledTimes(1);
    const detected = insert.mock.calls[0]?.[1] as { values: Array<{ locations: Array<Record<string, unknown>> }> };
    const sources = detected.values.flatMap((v) => v.locations.map((l) => l.source));
    expect(sources).toContain("soul");
    expect(sources).toContain("memory_fact");
    expect(sources).toContain("sms_outbound");
    expect(sources).toContain("email_outbound");
    const locations = detected.values.flatMap((v) => v.locations.map((l) => l.location));
    expect(locations).toContain("sent SMS not-a-date");
    expect(locations).toContain("memory fact weekly_price");
  });

  it("detects the KYP conflict, stores it, alerts once, and re-syncs the vault", async () => {
    const { deps, dispatch, insert } = kypDeps();
    const result = await scanBusiness(BIZ, deps);
    expect(result).toEqual({
      businessId: BIZ,
      sourcesScanned: 5,
      conflictsFound: 1,
      newConflicts: 1,
      deduped: 0,
      alertsSent: 1
    });
    expect(insert).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    const call = dispatch.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(call.businessId).toBe(BIZ);
    expect(call.kind).toBe("knowledge_conflict");
    expect(call.ctaPath).toBe("/dashboard");
    expect(call.summary).toBe(
      "Your AI says $100/week and $200/week in different places. Which is current?"
    );
    expect(deps.markAlerted).toHaveBeenCalledWith("conflict-1");
    expect(deps.scheduleVault).toHaveBeenCalledWith(BIZ);
  });

  it("does not re-open a confirmed value just because a sent email still says the old figure", async () => {
    const resolvedRow = {
      id: "conflict-0",
      business_id: BIZ,
      fact_key: "price",
      status: "resolved",
      values: [],
      resolution: {
        confirmedValue: "$150/week",
        confirmedBy: "owner-1",
        edits: [],
        resolvedAt: "2026-11-20T16:00:00Z"
      }
    };
    const { deps, dispatch, insert } = kypDeps({
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "## Pricing\nOur weekly rate is $150/week.",
        soul_md: "",
        memory_md: "The owner confirmed the price is $150/week.",
        website_md: "",
        profile_md: ""
      }),
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchOutbound: vi.fn().mockResolvedValue({
        sms: [],
        email: [
          {
            id: "em-1",
            subject: "Welcome",
            body_preview: "Welcome! Your membership is $800/month.",
            created_at: "2026-11-19T00:00:00Z"
          }
        ]
      } as RecentOutbound),
      listResolved: vi.fn().mockResolvedValue([resolvedRow])
    });
    const result = await scanBusiness(BIZ, deps);
    expect(result.conflictsFound).toBe(1);
    expect(result.newConflicts).toBe(0);
    expect(result.deduped).toBe(1);
    expect(result.alertsSent).toBe(0);
    expect(insert).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(deps.scheduleVault).not.toHaveBeenCalled();
  });

  it("still alerts when a live value moved on after the confirmation", async () => {
    const resolvedRow = {
      id: "conflict-0",
      business_id: BIZ,
      fact_key: "price",
      status: "resolved",
      values: [],
      resolution: {
        confirmedValue: "$150/week",
        confirmedBy: "owner-1",
        edits: [],
        resolvedAt: "2026-11-20T16:00:00Z"
      }
    };
    const { deps, dispatch, insert } = kypDeps({
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "## Pricing\nOur weekly rate is $180/week.",
        soul_md: "",
        memory_md: "The owner confirmed the price is $150/week.",
        website_md: "",
        profile_md: ""
      }),
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchOutbound: vi.fn().mockResolvedValue({
        sms: [],
        email: [
          {
            id: "em-1",
            subject: "Welcome",
            body_preview: "Welcome! Your membership is $800/month.",
            created_at: "2026-11-19T00:00:00Z"
          }
        ]
      } as RecentOutbound),
      listResolved: vi.fn().mockResolvedValue([resolvedRow])
    });
    const result = await scanBusiness(BIZ, deps);
    expect(result.newConflicts).toBe(1);
    expect(result.alertsSent).toBe(1);
    expect(insert).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("still detects a first conflict with outbound help when nothing was confirmed", async () => {
    const { deps, dispatch, insert } = kypDeps({
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "## Pricing\nOur weekly rate is $100/week.",
        soul_md: "",
        memory_md: "",
        website_md: "",
        profile_md: ""
      }),
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchOutbound: vi.fn().mockResolvedValue({
        sms: [],
        email: [
          {
            id: "em-1",
            subject: "Welcome",
            body_preview: "Welcome! Your membership is $800/month.",
            created_at: "2026-11-19T00:00:00Z"
          }
        ]
      } as RecentOutbound)
    });
    const result = await scanBusiness(BIZ, deps);
    expect(result.conflictsFound).toBe(1);
    expect(result.newConflicts).toBe(1);
    expect(result.alertsSent).toBe(1);
    expect(insert).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("ignores resolved rows that do not match the detected conflict", async () => {
    const { deps, dispatch, insert } = kypDeps({
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "## Pricing\nOur weekly rate is $100/week.",
        soul_md: "",
        memory_md: "",
        website_md: "",
        profile_md: ""
      }),
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchOutbound: vi.fn().mockResolvedValue({
        sms: [],
        email: [
          {
            id: "em-1",
            subject: "Welcome",
            body_preview: "Welcome! Your membership is $800/month.",
            created_at: "2026-11-19T00:00:00Z"
          }
        ]
      } as RecentOutbound),
      listResolved: vi.fn().mockResolvedValue([
        { id: "c-hours", fact_key: "hours", status: "resolved", resolution: null },
        {
          id: "c-price-nores",
          fact_key: "price",
          status: "resolved",
          resolution: null
        },
        {
          id: "c-price-free",
          fact_key: "price",
          status: "resolved",
          resolution: { confirmedValue: "free", confirmedBy: "owner-1", edits: [], resolvedAt: "2026-11-20T16:00:00Z" }
        }
      ])
    });
    const result = await scanBusiness(BIZ, deps);
    expect(result.conflictsFound).toBe(1);
    expect(result.newConflicts).toBe(1);
    expect(result.alertsSent).toBe(1);
    expect(insert).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("does not re-ask an open conflict and does not re-sync the vault", async () => {
    const existing = kypOpenRow();
    const { deps, dispatch, insert, updateValues } = kypDeps({
      findMatching: vi.fn().mockResolvedValue(existing)
    });
    const result = await scanBusiness(BIZ, deps);
    expect(result.newConflicts).toBe(0);
    expect(result.deduped).toBe(1);
    expect(result.alertsSent).toBe(0);
    expect(insert).not.toHaveBeenCalled();
    expect(updateValues).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(deps.scheduleVault).not.toHaveBeenCalled();
  });

  it("still schedules the vault when the owner alert dispatch throws", async () => {
    const { deps, insert } = kypDeps({
      dispatch: vi.fn().mockRejectedValue(new Error("dispatch down"))
    });
    const result = await scanBusiness(BIZ, deps);
    expect(result.newConflicts).toBe(1);
    expect(result.alertsSent).toBe(0);
    expect(insert).toHaveBeenCalledTimes(1);
    expect(deps.scheduleVault).toHaveBeenCalledWith(BIZ);
  });

  it("still schedules the vault when marking the alert throws, and still counts the landed dispatch", async () => {
    // Round 5: dispatch and stamp are separate steps. The dispatch
    // landed, so the notification is not dropped (alertsSent counts
    // it) even though the stamp threw and alerted_at stays null, so
    // the next scan retries it.
    const { deps, dispatch } = kypDeps({
      markAlerted: vi.fn().mockRejectedValue(new Error("mark down"))
    });
    const result = await scanBusiness(BIZ, deps);
    expect(result.newConflicts).toBe(1);
    expect(result.alertsSent).toBe(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(deps.markAlerted).toHaveBeenCalledWith("conflict-1");
    expect(deps.scheduleVault).toHaveBeenCalledWith(BIZ);
  });

  it("still schedules the vault for earlier conflicts when a later insert throws", async () => {
    const { deps } = kypDeps({
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "Our weekly rate is $100/week. Open 9am-5pm.",
        soul_md: "Open 8am-6pm.",
        memory_md: "",
        website_md: "",
        profile_md: ""
      }),
      insert: vi
        .fn()
        .mockImplementationOnce(async (_biz: string, detected: unknown) => ({
          id: "conflict-1",
          business_id: BIZ,
          fact_key: "hours",
          status: "open",
          values: (detected as { values: unknown }).values
        }))
        .mockRejectedValueOnce(new Error("second insert down"))
    });
    await expect(scanBusiness(BIZ, deps)).rejects.toThrow("second insert down");
    // The hours conflict was stored and its vault sync ran before the
    // price insert threw, so the hold-off reaches the vault anyway.
    expect(deps.scheduleVault).toHaveBeenCalledTimes(1);
    expect(deps.scheduleVault).toHaveBeenCalledWith(BIZ);
  });

  it("retries the alert and re-syncs the vault for an open row whose alert never landed", async () => {
    const existing = kypOpenRow({ alerted_at: null });
    const { deps, dispatch, insert, updateValues, markDispatched } = kypDeps({
      findMatching: vi.fn().mockResolvedValue(existing)
    });
    const result = await scanBusiness(BIZ, deps);
    expect(result.newConflicts).toBe(0);
    expect(result.deduped).toBe(1);
    expect(result.alertsSent).toBe(1);
    expect(insert).not.toHaveBeenCalled();
    expect(updateValues).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(markDispatched).toHaveBeenCalledWith("conflict-1");
    expect(deps.markAlerted).toHaveBeenCalledWith("conflict-1");
    expect(deps.scheduleVault).toHaveBeenCalledWith(BIZ);
  });

  it("does not retry the alert for an open row that was already alerted", async () => {
    const existing = kypOpenRow({ alerted_at: "2026-11-20T15:05:00Z" });
    const { deps, dispatch } = kypDeps({
      findMatching: vi.fn().mockResolvedValue(existing)
    });
    const result = await scanBusiness(BIZ, deps);
    expect(result.deduped).toBe(1);
    expect(result.alertsSent).toBe(0);
    expect(dispatch).not.toHaveBeenCalled();
    expect(deps.scheduleVault).not.toHaveBeenCalled();
  });

  it("updates the open row and re-alerts when a genuinely new value appears", async () => {
    const existing = kypOpenRow();
    const { deps, dispatch, insert, updateValues } = kypDeps({
      findMatching: vi.fn().mockResolvedValue(existing),
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "## Pricing\nOur weekly rate is $100/week.",
        soul_md: "Our weekly rate is $300/week.",
        memory_md: "The owner confirmed the price is $100/week.",
        website_md: "",
        profile_md: ""
      })
    });
    const result = await scanBusiness(BIZ, deps);
    expect(result.conflictsFound).toBe(1);
    expect(result.newConflicts).toBe(0);
    expect(result.deduped).toBe(1);
    expect(result.alertsSent).toBe(1);
    expect(insert).not.toHaveBeenCalled();
    expect(updateValues).toHaveBeenCalledTimes(1);
    const updated = updateValues.mock.calls[0]?.[1] as Array<{ displayValue: string }>;
    expect(updated).toHaveLength(3);
    expect(updated.map((v) => v.displayValue)).toContain("$300/week");
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(deps.markAlerted).toHaveBeenCalledWith("conflict-1");
    expect(deps.scheduleVault).toHaveBeenCalledWith(BIZ);
  });

  it("still schedules the vault when the owner alert throws a non-Error", async () => {
    // A string rejection still lands in the alert catch: the error is
    // logged by its string form and the scan finishes with no alert.
    const { deps, insert } = kypDeps({
      dispatch: vi.fn().mockRejectedValue("dispatch blew up")
    });
    const result = await scanBusiness(BIZ, deps);
    expect(result.newConflicts).toBe(1);
    expect(result.alertsSent).toBe(0);
    expect(insert).toHaveBeenCalledTimes(1);
    expect(deps.scheduleVault).toHaveBeenCalledWith(BIZ);
  });

  it("still schedules the vault when the re-alert throws on a value update", async () => {
    const existing = kypOpenRow();
    const { deps, insert, updateValues } = kypDeps({
      findMatching: vi.fn().mockResolvedValue(existing),
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "## Pricing\nOur weekly rate is $100/week.",
        soul_md: "Our weekly rate is $300/week.",
        memory_md: "The owner confirmed the price is $100/week.",
        website_md: "",
        profile_md: ""
      }),
      dispatch: vi.fn().mockRejectedValue(new Error("dispatch down"))
    });
    const result = await scanBusiness(BIZ, deps);
    expect(result.newConflicts).toBe(0);
    expect(result.deduped).toBe(1);
    expect(result.alertsSent).toBe(0);
    expect(insert).not.toHaveBeenCalled();
    expect(updateValues).toHaveBeenCalledTimes(1);
    // kypDeps returns its own default dispatch, so assert on the
    // override the scan actually called.
    expect(deps.dispatch).toHaveBeenCalledTimes(1);
    expect(deps.scheduleVault).toHaveBeenCalledWith(BIZ);
  });

  it("still schedules the vault when the retried alert throws", async () => {
    const existing = kypOpenRow({ alerted_at: null });
    const { deps, insert, updateValues } = kypDeps({
      findMatching: vi.fn().mockResolvedValue(existing),
      dispatch: vi.fn().mockRejectedValue(new Error("dispatch down"))
    });
    const result = await scanBusiness(BIZ, deps);
    expect(result.newConflicts).toBe(0);
    expect(result.deduped).toBe(1);
    expect(result.alertsSent).toBe(0);
    expect(insert).not.toHaveBeenCalled();
    expect(updateValues).not.toHaveBeenCalled();
    expect(deps.dispatch).toHaveBeenCalledTimes(1);
    expect(deps.scheduleVault).toHaveBeenCalledWith(BIZ);
  });

  it("round 5: a failed dispatch never marks alerted, so the next scan retries", async () => {
    const { deps } = kypDeps({
      dispatch: vi.fn().mockRejectedValue(new Error("dispatch down"))
    });
    const result = await scanBusiness(BIZ, deps);
    expect(result.newConflicts).toBe(1);
    expect(result.alertsSent).toBe(0);
    // kypDeps returns its own default dispatch, so assert on the
    // override the scan actually called.
    expect(deps.dispatch).toHaveBeenCalledTimes(1);
    expect(deps.markAlerted).not.toHaveBeenCalled();
    expect(deps.markDispatched).not.toHaveBeenCalled();
    expect(deps.scheduleVault).toHaveBeenCalledWith(BIZ);
  });

  it("round 5 fix: a failed stamp never re-dispatches, the retry only re-stamps", async () => {
    // Scan 1: the dispatch lands and dispatched_at is recorded, but
    // the alert stamp throws, so alerted_at stays null.
    const dispatch = vi.fn().mockResolvedValue({ ok: true });
    const markDispatched = vi.fn().mockResolvedValue(undefined);
    const failingStamp = vi.fn().mockRejectedValue(new Error("mark down"));
    const { deps } = kypDeps({
      dispatch,
      markDispatched,
      markAlerted: failingStamp
    });
    const first = await scanBusiness(BIZ, deps);
    expect(first.alertsSent).toBe(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(markDispatched).toHaveBeenCalledWith("conflict-1");
    expect(failingStamp).toHaveBeenCalledWith("conflict-1");

    // Scan 2: the row still shows alerted_at null, but dispatched_at
    // proves the owner was already told. The retry only re-stamps:
    // dispatch is never called again, across both scans it ran once.
    const landedStamp = vi.fn().mockResolvedValue(undefined);
    const existing = kypOpenRow({
      alerted_at: null,
      dispatched_at: "2026-11-20T15:05:00Z",
      detected_at: "2026-11-20T15:00:00Z"
    });
    const secondDeps = kypDeps({
      dispatch,
      markDispatched,
      markAlerted: landedStamp,
      findMatching: vi.fn().mockResolvedValue(existing)
    });
    const second = await scanBusiness(BIZ, secondDeps.deps);
    expect(second.deduped).toBe(1);
    expect(second.alertsSent).toBe(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(markDispatched).toHaveBeenCalledTimes(1);
    expect(landedStamp).toHaveBeenCalledWith("conflict-1");
  });

  it("round 5: dispatch and stamp are separate steps with their own outcomes", async () => {
    const dispatch = vi.fn().mockResolvedValue({ ok: true });
    const markAlerted = vi.fn().mockRejectedValue(new Error("mark down"));
    const markDispatched = vi.fn().mockResolvedValue(undefined);
    const outcome = await alertConflict(
      BIZ,
      { factKey: "price", factLabel: "price", kind: "price", values: [] },
      "conflict-1",
      { dispatch, markAlerted, markDispatched } as never
    );
    expect(outcome).toEqual({ dispatched: true, stamped: false });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(markDispatched).toHaveBeenCalledWith("conflict-1");
    expect(markAlerted).toHaveBeenCalledTimes(1);

    const failingDispatch = vi.fn().mockRejectedValue(new Error("dispatch down"));
    const neverStamped = vi.fn();
    const neverDispatched = vi.fn();
    const failed = await alertConflict(
      BIZ,
      { factKey: "price", factLabel: "price", kind: "price", values: [] },
      "conflict-1",
      { dispatch: failingDispatch, markAlerted: neverStamped, markDispatched: neverDispatched } as never
    );
    expect(failed).toEqual({ dispatched: false, stamped: false });
    expect(neverStamped).not.toHaveBeenCalled();
    expect(neverDispatched).not.toHaveBeenCalled();

    // A dispatch that already landed is never sent again: the retry
    // only re-stamps, even with a working dispatch function.
    const landedStamp = vi.fn().mockResolvedValue(undefined);
    const retry = await alertConflict(
      BIZ,
      { factKey: "price", factLabel: "price", kind: "price", values: [] },
      "conflict-1",
      { dispatch, markAlerted: landedStamp, markDispatched } as never,
      { alreadyDispatched: true }
    );
    expect(retry).toEqual({ dispatched: true, stamped: true });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(landedStamp).toHaveBeenCalledWith("conflict-1");
  });

  it("round 5: a non-Error stamp failure still reports stamped false", async () => {
    const dispatch = vi.fn().mockResolvedValue({ ok: true });
    const markAlerted = vi.fn().mockRejectedValue("mark down");
    const markDispatched = vi.fn().mockResolvedValue(undefined);
    const outcome = await alertConflict(
      BIZ,
      { factKey: "price", factLabel: "price", kind: "price", values: [] },
      "conflict-1",
      { dispatch, markAlerted, markDispatched } as never
    );
    expect(outcome).toEqual({ dispatched: true, stamped: false });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(markDispatched).toHaveBeenCalledWith("conflict-1");
    expect(markAlerted).toHaveBeenCalledTimes(1);
  });

  it("round 5 BLOCK: a failed dispatched stamp still stamps alerted, never re-dispatches", async () => {
    // The dispatch lands and the dispatched stamp throws, but the
    // alert stamp still runs: either stamp landing stops a re-dispatch.
    const dispatch = vi.fn().mockResolvedValue({ ok: true });
    const markAlerted = vi.fn().mockResolvedValue(undefined);
    const markDispatched = vi.fn().mockRejectedValue(new Error("dispatched stamp down"));
    const outcome = await alertConflict(
      BIZ,
      { factKey: "price", factLabel: "price", kind: "price", values: [] },
      "conflict-1",
      { dispatch, markAlerted, markDispatched } as never
    );
    expect(outcome).toEqual({ dispatched: true, stamped: true });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(markDispatched).toHaveBeenCalledWith("conflict-1");
    expect(markAlerted).toHaveBeenCalledWith("conflict-1");
  });

  it("round 5 BLOCK: a non-Error dispatched stamp failure still stamps alerted", async () => {
    // Same as above, but the dispatched stamp rejects with a plain
    // string: the error is reported via String(err) and the alert
    // stamp still runs.
    const dispatch = vi.fn().mockResolvedValue({ ok: true });
    const markAlerted = vi.fn().mockResolvedValue(undefined);
    const markDispatched = vi.fn().mockRejectedValue("dispatched stamp down");
    const outcome = await alertConflict(
      BIZ,
      { factKey: "price", factLabel: "price", kind: "price", values: [] },
      "conflict-1",
      { dispatch, markAlerted, markDispatched } as never
    );
    expect(outcome).toEqual({ dispatched: true, stamped: true });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(markDispatched).toHaveBeenCalledWith("conflict-1");
    expect(markAlerted).toHaveBeenCalledWith("conflict-1");
  });

  it("round 5 BLOCK: a missing dispatched recorder counts as not landed, never a crash", async () => {
    // A caller that hands alertConflict a partial deps object with no
    // dispatched recorder must not crash: the alert stamp still runs.
    const dispatch = vi.fn().mockResolvedValue({ ok: true });
    const markAlerted = vi.fn().mockResolvedValue(undefined);
    const outcome = await alertConflict(
      BIZ,
      { factKey: "price", factLabel: "price", kind: "price", values: [] },
      "conflict-1",
      { dispatch, markAlerted, markDispatched: undefined } as never
    );
    expect(outcome).toEqual({ dispatched: true, stamped: true });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(markAlerted).toHaveBeenCalledWith("conflict-1");
  });

  it("round 5: re-dispatch stops after the cap window", async () => {
    // An open row detected 8 days ago whose alert never landed is
    // past the 7-day window: no re-dispatch, no vault sync.
    const stale = kypOpenRow({
      alerted_at: null,
      detected_at: "2026-11-12T15:00:00Z"
    });
    const { deps, dispatch } = kypDeps({
      findMatching: vi.fn().mockResolvedValue(stale),
      now: () => new Date("2026-11-20T15:00:00Z")
    });
    const result = await scanBusiness(BIZ, deps);
    expect(result.deduped).toBe(1);
    expect(result.alertsSent).toBe(0);
    expect(dispatch).not.toHaveBeenCalled();
    expect(deps.scheduleVault).not.toHaveBeenCalled();
  });

  it("round 5: re-dispatch still runs inside the cap window", async () => {
    const recent = kypOpenRow({
      alerted_at: null,
      detected_at: "2026-11-14T15:00:00Z"
    });
    const { deps, dispatch } = kypDeps({
      findMatching: vi.fn().mockResolvedValue(recent),
      now: () => new Date("2026-11-20T15:00:00Z")
    });
    const result = await scanBusiness(BIZ, deps);
    expect(result.deduped).toBe(1);
    expect(result.alertsSent).toBe(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(deps.scheduleVault).toHaveBeenCalledWith(BIZ);
  });

  it("round 5: shouldRetryAlert pins the cap boundary", () => {
    const window = CONFLICT_ALERT_RETRY_WINDOW_DAYS * 24 * 60 * 60 * 1000;
    const now = new Date("2026-11-20T15:00:00Z");
    expect(
      shouldRetryAlert(
        { alerted_at: null, dispatched_at: null, detected_at: "2026-11-20T15:00:00Z" },
        now
      )
    ).toBe(true);
    expect(
      shouldRetryAlert(
        {
          alerted_at: null,
          dispatched_at: null,
          detected_at: new Date(now.getTime() - window).toISOString()
        },
        now
      )
    ).toBe(true);
    expect(
      shouldRetryAlert(
        {
          alerted_at: null,
          dispatched_at: null,
          detected_at: new Date(now.getTime() - window - 1000).toISOString()
        },
        now
      )
    ).toBe(false);
    expect(
      shouldRetryAlert(
        {
          alerted_at: "2026-11-20T15:05:00Z",
          dispatched_at: "2026-11-20T15:05:00Z",
          detected_at: "2026-11-20T15:00:00Z"
        },
        now
      )
    ).toBe(false);
    // A dispatch that landed retries only the stamp, so the cap does
    // not apply even past the window: no message is sent on that path.
    expect(
      shouldRetryAlert(
        {
          alerted_at: null,
          dispatched_at: "2026-11-12T15:05:00Z",
          detected_at: "2026-11-12T15:00:00Z"
        },
        now
      )
    ).toBe(true);
  });

  it("finds nothing when every source agrees", async () => {
    const { deps, dispatch } = kypDeps({
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "Our rate is $100/week.",
        soul_md: "",
        memory_md: "",
        website_md: "",
        profile_md: ""
      })
    });
    const result = await scanBusiness(BIZ, deps);
    expect(result.conflictsFound).toBe(0);
    expect(result.newConflicts).toBe(0);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("still scans flow sources when no config row exists", async () => {
    const { deps, dispatch } = kypDeps({
      fetchConfig: vi.fn().mockResolvedValue(null)
    });
    const result = await scanBusiness(BIZ, deps);
    expect(result.sourcesScanned).toBe(3);
    expect(result.conflictsFound).toBe(0);
    expect(result.newConflicts).toBe(0);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("scans every live tenant and records a failed tenant without stopping", async () => {
    const { deps } = kypDeps();
    const listBusinesses = vi
      .fn()
      .mockResolvedValue([
        { id: BIZ, status: "online" },
        { id: "biz-2", status: "online" }
      ]);
    const failingFetchConfig = vi
      .fn()
      .mockResolvedValueOnce(deps.fetchConfig())
      .mockRejectedValueOnce(new Error("config read failed"));
    const result = await scanAllBusinesses({
      ...deps,
      listBusinesses,
      fetchConfig: failingFetchConfig
    });
    expect(result.scanned).toBe(1);
    expect(result.newConflicts).toBe(1);
    expect(result.errors).toEqual([{ businessId: "biz-2", message: "config read failed" }]);
  });

  it("skips offline, high-load, and wiped tenants: no scan, no alert, no vault sync", async () => {
    const { deps, dispatch } = kypDeps();
    const listBusinesses = vi.fn().mockResolvedValue([
      { id: BIZ, status: "online" },
      { id: "biz-offline", status: "offline" },
      { id: "biz-high-load", status: "high_load" },
      { id: "biz-wiped", status: "wiped" }
    ]);
    const result = await scanAllBusinesses({ ...deps, listBusinesses });
    expect(result.scanned).toBe(1);
    expect(result.newConflicts).toBe(1);
    expect(result.alertsSent).toBe(1);
    expect(result.errors).toEqual([]);
    expect(deps.fetchConfig).toHaveBeenCalledTimes(1);
    expect(deps.fetchConfig).toHaveBeenCalledWith(BIZ);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(deps.scheduleVault).toHaveBeenCalledTimes(1);
    expect(deps.scheduleVault).toHaveBeenCalledWith(BIZ);
  });

  it("round 5 fix: the sweep stops at the time budget and the next run resumes", async () => {
    const order: string[] = [];
    let clock = 0;
    const scanOne = vi.fn(async (businessId: string) => {
      order.push(businessId);
      clock += 60;
      return {
        businessId,
        sourcesScanned: 0,
        conflictsFound: 0,
        newConflicts: 0,
        deduped: 0,
        alertsSent: 0
      };
    });
    const listBusinesses = vi.fn().mockResolvedValue([
      { id: "biz-a", status: "online" },
      { id: "biz-b", status: "online" },
      { id: "biz-c", status: "online" },
      { id: "biz-d", status: "online" },
      { id: "biz-e", status: "online" }
    ]);
    const first = await scanAllBusinesses({
      listBusinesses,
      scanOne: scanOne as never,
      timeBudgetMs: 100,
      nowMs: () => clock
    });
    // One batch of three runs before the clock passes the budget; the
    // remaining two are left for the next run, not dropped.
    expect(order).toEqual(["biz-a", "biz-b", "biz-c"]);
    expect(first.scanned).toBe(3);
    expect(first.partial).toBe(true);
    expect(first.unscanned).toEqual(["biz-d", "biz-e"]);
    expect(first.resumeFrom).toBe("biz-d");
    expect(first.errors).toEqual([
      {
        businessId: "sweep",
        message:
          "partial sweep: time budget exhausted with 2 of 5 tenants unscanned, resumes next run from biz-d"
      }
    ]);

    // The next run resumes from the stored position and covers the rest.
    const second = await scanAllBusinesses({
      listBusinesses,
      scanOne: scanOne as never,
      resumeFrom: first.resumeFrom,
      timeBudgetMs: 100,
      nowMs: () => clock
    });
    expect(order).toEqual(["biz-a", "biz-b", "biz-c", "biz-d", "biz-e"]);
    expect(second.scanned).toBe(2);
    expect(second.partial).toBe(false);
    expect(second.unscanned).toEqual([]);
    expect(second.resumeFrom).toBeNull();
    expect(second.errors).toEqual([]);
  });

  it("round 5 fix: one tenant failing inside a batch does not stop the rest", async () => {
    const scanned: string[] = [];
    const scanOne = vi.fn(async (businessId: string) => {
      scanned.push(businessId);
      if (businessId === "biz-b") throw new Error("config read failed");
      return {
        businessId,
        sourcesScanned: 0,
        conflictsFound: 0,
        newConflicts: 0,
        deduped: 0,
        alertsSent: 0
      };
    });
    const listBusinesses = vi.fn().mockResolvedValue([
      { id: "biz-a", status: "online" },
      { id: "biz-b", status: "online" },
      { id: "biz-c", status: "online" }
    ]);
    const result = await scanAllBusinesses({ listBusinesses, scanOne: scanOne as never });
    expect(scanned).toEqual(["biz-a", "biz-b", "biz-c"]);
    expect(result.scanned).toBe(2);
    expect(result.partial).toBe(false);
    expect(result.errors).toEqual([{ businessId: "biz-b", message: "config read failed" }]);
  });

  it("round 5 fix: a resume id that is gone starts at the next tenant, past the end wraps to the top", async () => {
    const scanned: string[] = [];
    const scanOne = vi.fn(async (businessId: string) => {
      scanned.push(businessId);
      return {
        businessId,
        sourcesScanned: 0,
        conflictsFound: 0,
        newConflicts: 0,
        deduped: 0,
        alertsSent: 0
      };
    });
    const listBusinesses = vi.fn().mockResolvedValue([
      { id: "biz-a", status: "online" },
      { id: "biz-c", status: "online" },
      { id: "biz-e", status: "online" }
    ]);
    // biz-b was deleted between runs: the resume lands on biz-c.
    const resumed = await scanAllBusinesses({
      listBusinesses,
      scanOne: scanOne as never,
      resumeFrom: "biz-b"
    });
    expect(scanned).toEqual(["biz-c", "biz-e"]);
    expect(resumed.partial).toBe(false);
    // A resume id past the end of the fleet wraps to the top.
    scanned.length = 0;
    const wrapped = await scanAllBusinesses({
      listBusinesses,
      scanOne: scanOne as never,
      resumeFrom: "biz-z"
    });
    expect(scanned).toEqual(["biz-a", "biz-c", "biz-e"]);
    expect(wrapped.partial).toBe(false);
  });

  it("records a non-Error tenant failure by its string form", async () => {
    const { deps } = kypDeps();
    const listBusinesses = vi.fn().mockResolvedValue([
      { id: BIZ, status: "online" },
      { id: "biz-2", status: "online" }
    ]);
    const failingFetchConfig = vi
      .fn()
      .mockResolvedValueOnce(deps.fetchConfig())
      .mockRejectedValueOnce("config read blew up");
    const result = await scanAllBusinesses({
      ...deps,
      listBusinesses,
      fetchConfig: failingFetchConfig
    });
    expect(result.errors).toEqual([{ businessId: "biz-2", message: "config read blew up" }]);
  });

  it("reads recent outbound messages from central for a central tenant", async () => {
    const smsRows = [{ id: "sms-1", body: "Rate $100/week.", created_at: "2026-11-19T00:00:00Z" }];
    const emailRows = [
      { id: "em-1", subject: "Hi", body_preview: "Rate $200/week.", created_at: "2026-11-19T00:00:00Z" }
    ];
    const db = {
      from: vi.fn((table: string) => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        gte: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue({
          data: table === "sms_outbound_log" ? smsRows : emailRows,
          error: null
        })
      }))
    };
    const out = await listRecentOutboundMessages(BIZ, "2026-11-06T00:00:00Z", {
      client: db as never,
      isVpsMode: async () => false
    });
    expect(out.sms).toEqual(smsRows);
    expect(out.email).toEqual(emailRows);
  });

  it("reads recent outbound messages from the box for a vps tenant", async () => {
    const readMoved = vi.fn(async (_biz: string, req: { table: string }) =>
      req.table === "sms_outbound_log"
        ? [{ id: "sms-1", body: "Rate $100/week.", created_at: "2026-11-19T00:00:00Z" }]
        : [{ id: "em-1", subject: "Hi", body_preview: "Rate $200/week.", created_at: "2026-11-19T00:00:00Z" }]
    );
    const out = await listRecentOutboundMessages(BIZ, "2026-11-06T00:00:00Z", {
      isVpsMode: async () => true,
      readMoved: readMoved as never
    });
    expect(out.sms).toHaveLength(1);
    expect(out.email).toHaveLength(1);
    expect(readMoved).toHaveBeenCalledTimes(2);
  });

  it("throws a readable error when the central outbound read fails", async () => {
    const db = {
      from: vi.fn(() => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        gte: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue({ data: null, error: new Error("db down") })
      }))
    };
    await expect(
      listRecentOutboundMessages(BIZ, "2026-11-06T00:00:00Z", {
        client: db as never,
        isVpsMode: async () => false
      })
    ).rejects.toThrow("listRecentOutboundMessages(sms): db down");
  });

  it("reads the service client when no client is injected", async () => {
    const smsRows = [{ id: "sms-1", body: "Rate $100/week.", created_at: "2026-11-19T00:00:00Z" }];
    const emailRows = [
      { id: "em-1", subject: "Hi", body_preview: "Rate $200/week.", created_at: "2026-11-19T00:00:00Z" }
    ];
    const db = {
      from: vi.fn((table: string) => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        gte: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue({
          data: table === "sms_outbound_log" ? smsRows : emailRows,
          error: null
        })
      }))
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    const out = await listRecentOutboundMessages(BIZ, "2026-11-06T00:00:00Z", {
      isVpsMode: async () => false
    });
    expect(out.sms).toEqual(smsRows);
    expect(out.email).toEqual(emailRows);
    expect(createSupabaseServiceClient).toHaveBeenCalled();
  });

  it("throws a readable error when the central email read fails", async () => {
    const db = {
      from: vi.fn((table: string) => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        gte: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue(
          table === "email_log"
            ? { data: null, error: new Error("email db down") }
            : { data: [], error: null }
        )
      }))
    };
    await expect(
      listRecentOutboundMessages(BIZ, "2026-11-06T00:00:00Z", {
        client: db as never,
        isVpsMode: async () => false
      })
    ).rejects.toThrow("listRecentOutboundMessages(email): email db down");
  });

  it("treats null data pages as empty lists", async () => {
    const db = {
      from: vi.fn(() => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        gte: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue({ data: null, error: null })
      }))
    };
    const out = await listRecentOutboundMessages(BIZ, "2026-11-06T00:00:00Z", {
      client: db as never,
      isVpsMode: async () => false
    });
    expect(out).toEqual({ sms: [], email: [] });
  });
});
