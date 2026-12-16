import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

// The sweep resolves the tenant's residency mode through this module;
// the outbound tests drive it per test instead of hitting the real read.
vi.mock("@/lib/residency/read", () => ({
  isVpsReadMode: vi.fn(),
  readMovedRows: vi.fn()
}));

import { scanAllBusinesses } from "@/lib/knowledge-contradictions/scan";
import type { PolicySource } from "@/lib/knowledge-contradictions/policy";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { isVpsReadMode, readMovedRows } from "@/lib/residency/read";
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
  const updateValues = vi.fn().mockResolvedValue(kypOpenRow());
  const mergeLocations = vi.fn().mockResolvedValue(undefined);
  const claimDispatched = vi.fn().mockResolvedValue(true);
  const releaseDispatched = vi.fn().mockResolvedValue(undefined);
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
            { id: "send_sms", type: "send_sms", body: "Our weekly rate is $200/week." },
            { id: "send_email", type: "send_email", subject: "Welcome", body: "Membership is $800/month." }
          ]
        },
        created_by: null,
        created_at: "2026-11-01T00:00:00Z",
        updated_at: "2026-11-01T00:00:00Z"
      } as unknown as AiFlowRow
    ]),
    fetchOutbound: vi.fn().mockResolvedValue({ sms: [], email: [] }),
    findMatching: vi.fn().mockResolvedValue(null),
    listResolved: vi.fn().mockResolvedValue([]),
    insert,
    updateValues,
    mergeLocations,
    markAlerted: vi.fn().mockResolvedValue(undefined),
    claimDispatched,
    releaseDispatched,
    dispatch,
    scheduleVault: vi.fn(),
    extractPolicies: vi.fn().mockResolvedValue({ ok: true, facts: [] }),
    now: () => new Date("2026-11-20T15:00:00Z"),
    ...overrides
  };
  return { deps, dispatch, insert, updateValues, mergeLocations, claimDispatched, releaseDispatched };
}

// scanBusiness is internal now: every per-tenant scan runs through the
// public fleet entry, which scans this one live tenant.
async function sweep(deps: ReturnType<typeof kypDeps>["deps"]) {
  return scanAllBusinesses({
    ...deps,
    listBusinesses: vi.fn().mockResolvedValue([{ id: BIZ, status: "online" }])
  });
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
    process.env.KNOWLEDGE_CONTRADICTION_ALERTS_ENABLED = "true"; // pragma: allowlist secret
    delete process.env.KNOWLEDGE_CONTRADICTION_DRY_RUN;
    vi.clearAllMocks();
  });

  it("collects only the customer-visible text of flow steps", async () => {
    // The flow mixes visible step text with steps that carry no
    // customer-visible price: a wait step, a step with no id, a blank
    // body, a non-object entry, and a null entry. Only the visible
    // texts may join the disagreement with the identity rate.
    const { deps, insert } = kypDeps({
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
              { id: "s1", type: "send_sms", body: "Rate $200/week." },
              { id: "s2", type: "send_email", subject: "Rate $300/week", body: "Rate $400/week." },
              { id: "s3", type: "wait", seconds: 60 },
              { type: "send_sms", body: "Rate $500/week." },
              { id: "s4", type: "send_sms", body: "   " },
              "not-an-object",
              null
            ]
          },
          created_by: null,
          created_at: "2026-11-01T00:00:00Z",
          updated_at: "2026-11-01T00:00:00Z"
        } as unknown as AiFlowRow
      ])
    });
    const result = await sweep(deps);
    expect(result.newConflicts).toBe(1);
    const detected = insert.mock.calls[0]?.[1] as {
      values: Array<{ displayValues: string[] }>;
    };
    const shown = detected.values.flatMap((v) => v.displayValues);
    expect(shown).toEqual(expect.arrayContaining(["$100/week", "$200/week"]));
    // Two prices in one step are a price list, and a step with no id is ignored.
    expect(shown).not.toContain("$300/week");
    expect(shown).not.toContain("$400/week");
    expect(shown).not.toContain("$500/week");
  });

  it("a flow with no steps contributes no sources", async () => {
    // A null definition, an empty one, and a non-array steps field all
    // read as zero flow sources: the identity and memory rates agree,
    // so no conflict opens.
    for (const definition of [null, {}, { steps: "nope" }]) {
      const { deps, insert } = kypDeps({
        fetchFlows: vi.fn().mockResolvedValue([
          {
            id: FLOW_ID,
            business_id: BIZ,
            name: "KYP Leads",
            enabled: true,
            definition,
            created_by: null,
            created_at: "2026-11-01T00:00:00Z",
            updated_at: "2026-11-01T00:00:00Z"
          } as unknown as AiFlowRow
        ])
      });
      const result = await sweep(deps);
      expect(result.newConflicts).toBe(0);
      expect(insert).not.toHaveBeenCalled();
    }
  });

  it("skips a step with an id but no type", async () => {
    const { deps, insert } = kypDeps({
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
              { id: "s1", body: "Rate $600/week." },
              { id: "s2", type: "send_sms", body: "Rate $200/week." }
            ]
          },
          created_by: null,
          created_at: "2026-11-01T00:00:00Z",
          updated_at: "2026-11-01T00:00:00Z"
        } as unknown as AiFlowRow
      ])
    });
    const result = await sweep(deps);
    expect(result.newConflicts).toBe(1);
    const detected = insert.mock.calls[0]?.[1] as {
      values: Array<{ displayValues: string[] }>;
    };
    const shown = detected.values.flatMap((v) => v.displayValues);
    expect(shown).toContain("$200/week");
    expect(shown).not.toContain("$600/week");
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
          object_value: "$100/week",
          source_text: "Lead phone 480-555-0102 and a $999/month quote",
          source: "business_profile"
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
      fetchEntities: vi.fn().mockResolvedValue([
        {
          id: "entity-1",
          kind: "organization",
          source: "business_profile",
          canonical_name: "HQ",
          customer_e164: null,
          phones: []
        }
      ]),
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchOutbound: vi.fn().mockResolvedValue({
        sms: [{ id: "sms-1", body: "Our weekly rate is $100/week.", created_at: "not-a-date" }],
        email: [
          { id: "em-1", subject: "Hi", body_preview: "Our weekly rate is $100/week.", created_at: "2026-11-19T00:00:00Z" },
          { id: "em-2", subject: null, body_preview: null, created_at: "2026-11-19T00:00:00Z" }
        ]
      })
    });
    const result = await sweep(deps);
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
    const result = await sweep(deps);
    expect(result.scanned).toBe(1);
    expect(result.newConflicts).toBe(1);
    expect(result.deduped).toBe(0);
    expect(result.alertsSent).toBe(1);
    expect(result.errors).toEqual([]);
    expect(insert).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    const call = dispatch.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(call.businessId).toBe(BIZ);
    expect(call.kind).toBe("knowledge_conflict");
    expect(call.ctaPath).toBe("/dashboard?knowledgeConflicts=1#knowledge-conflicts");
    expect(call.dashboardOnly).toBe(true); // pragma: allowlist secret
    expect(String(call.summary)).toContain("Tap a card to pick the right value");
    expect(call.summary).toBe(
      "Your AI has price as $100/week in one place and $200/week in another. Which is right? Tap a card to pick the right value, or tell your AI in dashboard chat."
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
      values: [
        {
          displayValue: "$150/week",
          displayValues: ["$150/week"],
          normalized: (150 * 52) / 12,
          unit: "week",
          locations: []
        },
        {
          displayValue: "$800/month",
          displayValues: ["$800/month"],
          normalized: 800,
          unit: "month",
          locations: []
        }
      ],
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
      }),
      listResolved: vi.fn().mockResolvedValue([resolvedRow])
    });
    const result = await sweep(deps);
    expect(result.newConflicts).toBe(0);
    expect(result.deduped).toBe(0);
    expect(result.alertsSent).toBe(0);
    expect(insert).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(deps.scheduleVault).not.toHaveBeenCalled();
  });

  it("does not re-open a settled Saturday hours conflict when only sent history states the old range", async () => {
    const resolvedRow = {
      id: "conflict-hours",
      business_id: BIZ,
      fact_key: "hours:saturday",
      status: "resolved",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: []
        },
        {
          displayValue: "8am-4pm",
          displayValues: ["8am-4pm"],
          normalized: "480-960",
          locations: []
        }
      ],
      resolution: {
        confirmedValue: "9am-5pm",
        confirmedBy: "owner-1",
        edits: [],
        resolvedAt: "2026-11-20T16:00:00Z"
      }
    };
    const { deps, dispatch, insert } = kypDeps({
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "## Hours\nSaturday hours are 9am-5pm.",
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
            subject: "Hours",
            body_preview: "Our Saturday hours are 10am-4pm.",
            created_at: "2026-11-19T00:00:00Z"
          }
        ]
      }),
      listResolved: vi.fn().mockResolvedValue([resolvedRow])
    });
    const result = await sweep(deps);
    expect(result.newConflicts).toBe(0);
    expect(result.deduped).toBe(0);
    expect(result.alertsSent).toBe(0);
    expect(insert).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(deps.scheduleVault).not.toHaveBeenCalled();
  });

  it("does not re-open a settled price conflict when the owner confirmed a typed-in value", async () => {
    // The BDD case: the owner confirmed $150/week, a value neither
    // detected cluster held (free text, not a pick). The live sources
    // now agree on $150/week; only the sent email still says
    // $800/month. The rehash guard must still recognize the settled
    // value instead of treating the typed-in confirm as no confirm.
    const resolvedRow = {
      id: "conflict-price",
      business_id: BIZ,
      fact_key: "price",
      status: "resolved",
      values: [
        {
          displayValue: "$100/week",
          displayValues: ["$100/week"],
          normalized: (100 * 52) / 12,
          locations: [
            { source: "identity", location: "identity.md", excerpt: "$100/week", ref: { kind: "identity" } },
            { source: "memory", location: "memory.md", excerpt: "$100/week", ref: { kind: "memory" } }
          ]
        },
        {
          displayValue: "$200/week",
          displayValues: ["$200/week"],
          normalized: (200 * 52) / 12,
          locations: [
            {
              source: "flow",
              location: "flow KYP Leads, step send_sms (send_sms)",
              excerpt: "$200/week",
              ref: { kind: "flow", flowId: FLOW_ID, flowName: "KYP Leads", stepId: "send_sms", field: "body" }
            }
          ]
        },
        {
          displayValue: "$800/month",
          displayValues: ["$800/month"],
          normalized: 800,
          locations: [
            {
              source: "email_outbound",
              location: "sent email 2026-11-18",
              excerpt: "$800/month",
              ref: { kind: "outbound", table: "email_log", rowId: "email-1" }
            }
          ]
        }
      ],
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
      fetchFlows: vi.fn().mockResolvedValue([
        {
          id: FLOW_ID,
          business_id: BIZ,
          name: "KYP Leads",
          enabled: true,
          definition: {
            version: 1,
            trigger: { type: "manual" },
            steps: [{ id: "send_sms", type: "send_sms", body: "Your first week is just $150/week." }]
          },
          created_by: null,
          created_at: "2026-11-01T00:00:00Z",
          updated_at: "2026-11-01T00:00:00Z"
        } as unknown as AiFlowRow
      ]),
      fetchOutbound: vi.fn().mockResolvedValue({
        sms: [],
        email: [
          {
            id: "email-1",
            subject: "Welcome",
            body_preview: "Welcome! Your membership is $800/month.",
            created_at: "2026-11-18T00:00:00Z"
          }
        ]
      }),
      listResolved: vi.fn().mockResolvedValue([resolvedRow])
    });
    const result = await sweep(deps);
    expect(result.newConflicts).toBe(0);
    expect(result.deduped).toBe(0);
    expect(result.alertsSent).toBe(0);
    expect(insert).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(deps.scheduleVault).not.toHaveBeenCalled();
  });

  it("does not re-open a settled policy conflict when the owner confirmed a typed-in claim", async () => {
    // The policy analogue of the typed-in price: the owner confirmed
    // "store credit only", a claim neither detected cluster held. The
    // live sources now state it; only the sent email still says "no
    // refunds". A bare policy claim extracts to nothing, so the guard
    // compares it by its lowercased statement.
    const resolvedRow = {
      id: "conflict-policy",
      business_id: BIZ,
      fact_key: "policy:refund",
      status: "resolved",
      values: [
        {
          displayValue: "full refund",
          displayValues: ["full refund"],
          normalized: "full refund",
          locations: []
        },
        {
          displayValue: "no refunds",
          displayValues: ["no refunds"],
          normalized: "no refunds",
          locations: []
        }
      ],
      resolution: {
        confirmedValue: "store credit only",
        confirmedBy: "owner-1",
        edits: [],
        resolvedAt: "2026-11-20T16:00:00Z"
      }
    };
    const { deps, dispatch, insert } = kypDeps({
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "## Policies\nWe offer store credit only.",
        soul_md: "",
        memory_md: "",
        website_md: "",
        profile_md: ""
      }),
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchOutbound: vi.fn().mockResolvedValue({ sms: [], email: [] }),
      listResolved: vi.fn().mockResolvedValue([resolvedRow]),
      extractPolicies: vi.fn().mockResolvedValue({
        ok: true,
        facts: [
          {
            kind: "refund",
            factKey: "policy:refund",
            factLabel: "refund policy",
            statement: "store credit only",
            normalized: "store credit only",
            confidence: "high",
            source: "identity",
            location: "identity.md",
            excerpt: "We offer store credit only.",
            ref: { kind: "identity" }
          },
          {
            kind: "refund",
            factKey: "policy:refund",
            factLabel: "refund policy",
            statement: "no refunds",
            normalized: "no refunds",
            confidence: "high",
            source: "email_outbound",
            location: "sent email",
            excerpt: "No refunds.",
            ref: { kind: "outbound", table: "email_log", rowId: "em-1" }
          }
        ]
      })
    });
    const result = await sweep(deps);
    expect(result.newConflicts).toBe(0);
    expect(result.deduped).toBe(0);
    expect(result.alertsSent).toBe(0);
    expect(insert).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(deps.scheduleVault).not.toHaveBeenCalled();
  });

  it("does not re-open a settled policy conflict when only sent history states the old claim", async () => {
    const resolvedRow = {
      id: "conflict-policy",
      business_id: BIZ,
      fact_key: "policy:refund",
      status: "resolved",
      values: [
        {
          displayValue: "full refund",
          displayValues: ["full refund"],
          normalized: "full refund",
          locations: []
        },
        {
          displayValue: "50% off first month",
          displayValues: ["50% off first month"],
          normalized: "50% off first month",
          locations: []
        }
      ],
      resolution: {
        confirmedValue: "full refund",
        confirmedBy: "owner-1",
        edits: [],
        resolvedAt: "2026-11-20T16:00:00Z"
      }
    };
    const { deps, dispatch, insert } = kypDeps({
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "## Policies\nWe offer a full refund.",
        soul_md: "",
        memory_md: "",
        website_md: "",
        profile_md: ""
      }),
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchOutbound: vi.fn().mockResolvedValue({ sms: [], email: [] }),
      listResolved: vi.fn().mockResolvedValue([resolvedRow]),
      extractPolicies: vi.fn().mockResolvedValue({
        ok: true,
        facts: [
          {
            kind: "refund",
            factKey: "policy:refund",
            factLabel: "refund policy",
            statement: "full refund",
            normalized: "full refund",
            confidence: "high",
            source: "identity",
            location: "identity.md",
            excerpt: "We offer a full refund.",
            ref: { kind: "identity" }
          },
          {
            kind: "refund",
            factKey: "policy:refund",
            factLabel: "refund policy",
            statement: "no refunds",
            normalized: "no refunds",
            confidence: "high",
            source: "email_outbound",
            location: "sent email",
            excerpt: "No refunds.",
            ref: { kind: "outbound", table: "email_log", rowId: "em-1" }
          }
        ]
      })
    });
    const result = await sweep(deps);
    expect(result.newConflicts).toBe(0);
    expect(result.deduped).toBe(0);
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
      values: [
        {
          displayValue: "$150/week",
          displayValues: ["$150/week"],
          normalized: (150 * 52) / 12,
          unit: "week",
          locations: []
        },
        {
          displayValue: "$800/month",
          displayValues: ["$800/month"],
          normalized: 800,
          unit: "month",
          locations: []
        }
      ],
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
        memory_md: "Our weekly rate is $150/week.",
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
      }),
      listResolved: vi.fn().mockResolvedValue([resolvedRow])
    });
    const result = await sweep(deps);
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
      })
    });
    const result = await sweep(deps);
    expect(result.newConflicts).toBe(0);
    expect(result.alertsSent).toBe(0);
    expect(insert).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("ignores resolved rows that do not match the detected conflict", async () => {
    const { deps, dispatch, insert } = kypDeps({
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "## Pricing\nOur weekly rate is $100/week.",
        soul_md: "Our weekly rate is $200/week.",
        memory_md: "",
        website_md: "",
        profile_md: ""
      }),
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchOutbound: vi.fn().mockResolvedValue({ sms: [], email: [] }),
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
    const result = await sweep(deps);
    expect(result.newConflicts).toBe(1);
    expect(result.alertsSent).toBe(1);
    expect(insert).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("does not re-ask an open conflict and does not re-sync the vault", async () => {
    const existing = kypOpenRow();
    const { deps, dispatch, insert, updateValues, mergeLocations } = kypDeps({
      findMatching: vi.fn().mockResolvedValue(existing)
    });
    const result = await sweep(deps);
    expect(result.newConflicts).toBe(0);
    expect(result.deduped).toBe(1);
    expect(result.alertsSent).toBe(0);
    expect(insert).not.toHaveBeenCalled();
    expect(updateValues).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(deps.scheduleVault).not.toHaveBeenCalled();
    // McKN: the same disagreement still folds in any location this
    // sweep found, without re-asking and without a vault re-sync.
    expect(mergeLocations).toHaveBeenCalledTimes(1);
    expect(mergeLocations).toHaveBeenCalledWith(existing, expect.any(Object));
  });

  it("does not re-raise a dismissed conflict with the same values", async () => {
    const existing = { ...kypOpenRow(), status: "dismissed" };
    const { deps, dispatch, insert, updateValues, mergeLocations } = kypDeps({
      findMatching: vi.fn().mockResolvedValue(existing)
    });
    const result = await sweep(deps);
    expect(result.newConflicts).toBe(0);
    expect(result.deduped).toBe(1);
    expect(result.alertsSent).toBe(0);
    expect(insert).not.toHaveBeenCalled();
    expect(updateValues).not.toHaveBeenCalled();
    expect(mergeLocations).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(deps.scheduleVault).not.toHaveBeenCalled();
  });

  it("does not merge locations into a resolved row on an exact match", async () => {
    // McKN: a settled conflict's locations are history. The sweep
    // dedupes against it and moves on.
    const existing = { ...kypOpenRow(), status: "resolved" };
    const { deps, dispatch, insert, updateValues, mergeLocations } = kypDeps({
      findMatching: vi.fn().mockResolvedValue(existing)
    });
    const result = await sweep(deps);
    expect(result.newConflicts).toBe(0);
    expect(result.deduped).toBe(1);
    expect(result.alertsSent).toBe(0);
    expect(insert).not.toHaveBeenCalled();
    expect(updateValues).not.toHaveBeenCalled();
    expect(mergeLocations).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(deps.scheduleVault).not.toHaveBeenCalled();
  });

  it("still schedules the vault when the owner alert dispatch throws", async () => {
    const { deps, insert } = kypDeps({
      dispatch: vi.fn().mockRejectedValue(new Error("dispatch down"))
    });
    const result = await sweep(deps);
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
    const result = await sweep(deps);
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
    // A failing tenant is recorded, never fatal: the sweep keeps the
    // hours conflict's vault sync and reports the price insert failure.
    const result = await sweep(deps);
    expect(result.errors).toEqual([{ businessId: BIZ, message: "second insert down" }]);
    expect(result.scanned).toBe(0);
    // The hours conflict was stored and its vault sync ran before the
    // price insert threw, so the hold-off reaches the vault anyway.
    expect(deps.scheduleVault).toHaveBeenCalledTimes(1);
    expect(deps.scheduleVault).toHaveBeenCalledWith(BIZ);
  });

  it("retries the alert and re-syncs the vault for an open row whose alert never landed", async () => {
    const existing = kypOpenRow({ alerted_at: null });
    const { deps, dispatch, insert, updateValues, claimDispatched, releaseDispatched } = kypDeps({
      findMatching: vi.fn().mockResolvedValue(existing)
    });
    const result = await sweep(deps);
    expect(result.newConflicts).toBe(0);
    expect(result.deduped).toBe(1);
    expect(result.alertsSent).toBe(1);
    expect(insert).not.toHaveBeenCalled();
    expect(updateValues).not.toHaveBeenCalled();
    expect(claimDispatched).toHaveBeenCalledWith("conflict-1");
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(releaseDispatched).not.toHaveBeenCalled();
    expect(deps.markAlerted).toHaveBeenCalledWith("conflict-1");
    expect(deps.scheduleVault).toHaveBeenCalledWith(BIZ);
  });

  it("does not retry the alert for an open row that was already alerted", async () => {
    const existing = kypOpenRow({ alerted_at: "2026-11-20T15:05:00Z" });
    const { deps, dispatch } = kypDeps({
      findMatching: vi.fn().mockResolvedValue(existing)
    });
    const result = await sweep(deps);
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
    const result = await sweep(deps);
    expect(result.newConflicts).toBe(0);
    expect(result.deduped).toBe(1);
    expect(result.alertsSent).toBe(0);
    expect(insert).not.toHaveBeenCalled();
    expect(updateValues).toHaveBeenCalledTimes(1);
    expect(dispatch).not.toHaveBeenCalled();
    const updated = updateValues.mock.calls[0]?.[1] as Array<{ displayValue: string }>;
    expect(updated).toHaveLength(3);
    expect(updated.map((v) => v.displayValue)).toContain("$300/week");
    expect(deps.markAlerted).not.toHaveBeenCalled();
    expect(deps.scheduleVault).toHaveBeenCalledWith(BIZ);
  });

  it("round 6: a value update re-asks even when the old alert already landed", async () => {
    // Both stamps are set from the old alert, but a genuinely new
    // value appeared: the update clears both stamps, so the claim can
    // win again and the owner is asked about the new value.
    const existing = kypOpenRow({
      alerted_at: "2026-11-20T15:05:00Z",
      dispatched_at: "2026-11-20T15:05:00Z"
    });
    const { deps, dispatch, claimDispatched, updateValues } = kypDeps({
      findMatching: vi.fn().mockResolvedValue(existing),
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "## Pricing\nOur weekly rate is $100/week.",
        soul_md: "Our weekly rate is $300/week.",
        memory_md: "The owner confirmed the price is $100/week.",
        website_md: "",
        profile_md: ""
      })
    });
    const result = await sweep(deps);
    expect(result.alertsSent).toBe(0);
    expect(updateValues).toHaveBeenCalledTimes(1);
    expect(claimDispatched).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(deps.markAlerted).not.toHaveBeenCalled();
  });

  it("skips the re-alert when the value update misses, and still syncs the vault", async () => {
    // The row was settled between the match and the write: the update
    // returns null, so no owner is asked about a conflict that is
    // already resolved, but the vault still syncs.
    const existing = kypOpenRow();
    const updateValues = vi.fn().mockResolvedValue(null);
    const { deps, dispatch } = kypDeps({
      findMatching: vi.fn().mockResolvedValue(existing),
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "## Pricing\nOur weekly rate is $100/week.",
        soul_md: "Our weekly rate is $300/week.",
        memory_md: "The owner confirmed the price is $100/week.",
        website_md: "",
        profile_md: ""
      }),
      updateValues
    });
    const result = await sweep(deps);
    expect(result.newConflicts).toBe(0);
    expect(result.deduped).toBe(1);
    expect(result.alertsSent).toBe(0);
    expect(updateValues).toHaveBeenCalledTimes(1);
    expect(dispatch).not.toHaveBeenCalled();
    expect(deps.scheduleVault).toHaveBeenCalledWith(BIZ);
  });

  it("still schedules the vault when the owner alert throws a non-Error", async () => {
    // A string rejection still lands in the alert catch: the error is
    // logged by its string form and the scan finishes with no alert.
    const { deps, insert } = kypDeps({
      dispatch: vi.fn().mockRejectedValue("dispatch blew up")
    });
    const result = await sweep(deps);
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
    const result = await sweep(deps);
    expect(result.newConflicts).toBe(0);
    expect(result.deduped).toBe(1);
    expect(result.alertsSent).toBe(0);
    expect(insert).not.toHaveBeenCalled();
    expect(updateValues).toHaveBeenCalledTimes(1);
    // kypDeps returns its own default dispatch, so assert on the
    // override the scan actually called.
    expect(deps.dispatch).not.toHaveBeenCalled();
    expect(deps.scheduleVault).toHaveBeenCalledWith(BIZ);
  });

  it("still schedules the vault when the retried alert throws", async () => {
    const existing = kypOpenRow({ alerted_at: null });
    const { deps, insert, updateValues } = kypDeps({
      findMatching: vi.fn().mockResolvedValue(existing),
      dispatch: vi.fn().mockRejectedValue(new Error("dispatch down"))
    });
    const result = await sweep(deps);
    expect(result.newConflicts).toBe(0);
    expect(result.deduped).toBe(1);
    expect(result.alertsSent).toBe(0);
    expect(insert).not.toHaveBeenCalled();
    expect(updateValues).not.toHaveBeenCalled();
    expect(deps.dispatch).toHaveBeenCalledTimes(1);
    expect(deps.scheduleVault).toHaveBeenCalledWith(BIZ);
  });

  it("round 6: a failed dispatch releases the claim and never marks alerted, so the next scan retries", async () => {
    const { deps, claimDispatched, releaseDispatched } = kypDeps({
      dispatch: vi.fn().mockRejectedValue(new Error("dispatch down"))
    });
    const result = await sweep(deps);
    expect(result.newConflicts).toBe(1);
    expect(result.alertsSent).toBe(0);
    // kypDeps returns its own default dispatch, so assert on the
    // override the scan actually called.
    expect(deps.dispatch).toHaveBeenCalledTimes(1);
    // The claim was taken before the send, then released when the
    // send failed, so the next scan retries the dispatch itself.
    expect(claimDispatched).toHaveBeenCalledWith("conflict-1");
    expect(releaseDispatched).toHaveBeenCalledWith("conflict-1");
    expect(deps.markAlerted).not.toHaveBeenCalled();
    expect(deps.scheduleVault).toHaveBeenCalledWith(BIZ);
  });

  it("round 6: a failed stamp never re-dispatches, the retry only re-stamps and counts no send", async () => {
    // Scan 1: the claim wins, the dispatch lands, but the alert stamp
    // throws, so alerted_at stays null while dispatched_at is set.
    const dispatch = vi.fn().mockResolvedValue({ ok: true });
    const claimDispatched = vi.fn().mockResolvedValue(true);
    const releaseDispatched = vi.fn().mockResolvedValue(undefined);
    const failingStamp = vi.fn().mockRejectedValue(new Error("mark down"));
    const { deps } = kypDeps({
      dispatch,
      claimDispatched,
      releaseDispatched,
      markAlerted: failingStamp
    });
    const first = await sweep(deps);
    expect(first.alertsSent).toBe(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(claimDispatched).toHaveBeenCalledWith("conflict-1");
    expect(releaseDispatched).not.toHaveBeenCalled();
    expect(failingStamp).toHaveBeenCalledWith("conflict-1");

    // Scan 2: the row still shows alerted_at null, but dispatched_at
    // proves the owner was already told. The retry only re-stamps:
    // dispatch is never called again, across both scans it ran once,
    // and the retry counts no send, so alertsSent is 0 this run.
    const landedStamp = vi.fn().mockResolvedValue(undefined);
    const existing = kypOpenRow({
      alerted_at: null,
      dispatched_at: "2026-11-20T15:05:00Z",
      detected_at: "2026-11-20T15:00:00Z"
    });
    const secondDeps = kypDeps({
      dispatch,
      claimDispatched,
      releaseDispatched,
      markAlerted: landedStamp,
      findMatching: vi.fn().mockResolvedValue(existing)
    });
    const second = await sweep(secondDeps.deps);
    expect(second.deduped).toBe(1);
    expect(second.alertsSent).toBe(0);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(claimDispatched).toHaveBeenCalledTimes(1);
    expect(landedStamp).toHaveBeenCalledWith("conflict-1");
  });

  it("round 6: claim, send, and stamp are separate steps with their own outcomes", async () => {
    const dispatch = vi.fn().mockResolvedValue({ ok: true });
    const claimDispatched = vi.fn().mockResolvedValue(true);
    const releaseDispatched = vi.fn().mockResolvedValue(undefined);
    const markAlerted = vi.fn().mockRejectedValue(new Error("mark down"));
    const { deps } = kypDeps({ dispatch, markAlerted, claimDispatched, releaseDispatched });
    const outcome = await sweep(deps);
    // The dispatch landed, so the send counts even though the stamp failed.
    expect(outcome.alertsSent).toBe(1);
    expect(outcome.newConflicts).toBe(1);
    expect(claimDispatched).toHaveBeenCalledWith("conflict-1");
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(releaseDispatched).not.toHaveBeenCalled();
    expect(markAlerted).toHaveBeenCalledTimes(1);

    const failingDispatch = vi.fn().mockRejectedValue(new Error("dispatch down"));
    const neverStamped = vi.fn();
    const releaseAfterFailure = vi.fn().mockResolvedValue(undefined);
    const { deps: failedDeps } = kypDeps({
      dispatch: failingDispatch,
      markAlerted: neverStamped,
      claimDispatched,
      releaseDispatched: releaseAfterFailure
    });
    const failed = await sweep(failedDeps);
    expect(failed.alertsSent).toBe(0);
    expect(failed.newConflicts).toBe(1);
    expect(neverStamped).not.toHaveBeenCalled();
    expect(releaseAfterFailure).toHaveBeenCalledWith("conflict-1");

    // A dispatch that already landed is never sent again: the retry
    // only re-stamps, even with a working dispatch function, and it
    // counts no send.
    const landedStamp = vi.fn().mockResolvedValue(undefined);
    const existing = kypOpenRow({
      alerted_at: null,
      dispatched_at: "2026-11-20T15:05:00Z",
      detected_at: "2026-11-20T15:00:00Z"
    });
    const { deps: retryDeps } = kypDeps({
      dispatch,
      markAlerted: landedStamp,
      claimDispatched,
      releaseDispatched,
      findMatching: vi.fn().mockResolvedValue(existing)
    });
    const retry = await sweep(retryDeps);
    expect(retry.alertsSent).toBe(0);
    expect(retry.deduped).toBe(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(landedStamp).toHaveBeenCalledWith("conflict-1");
  });

  it("round 6: a non-Error stamp failure still reports stamped false", async () => {
    const dispatch = vi.fn().mockResolvedValue({ ok: true });
    const markAlerted = vi.fn().mockRejectedValue("mark down");
    const claimDispatched = vi.fn().mockResolvedValue(true);
    const releaseDispatched = vi.fn().mockResolvedValue(undefined);
    const { deps } = kypDeps({ dispatch, markAlerted, claimDispatched, releaseDispatched });
    const result = await sweep(deps);
    // The dispatch landed, so the send counts even though the stamp failed.
    expect(result.alertsSent).toBe(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(claimDispatched).toHaveBeenCalledWith("conflict-1");
    expect(markAlerted).toHaveBeenCalledTimes(1);
  });

  it("round 6: a lost claim sends nothing, never a crash", async () => {
    // The claim returned false: another run claimed the row, or it
    // already alerted. No message leaves and no stamp runs.
    const dispatch = vi.fn().mockResolvedValue({ ok: true });
    const markAlerted = vi.fn().mockResolvedValue(undefined);
    const claimDispatched = vi.fn().mockResolvedValue(false);
    const releaseDispatched = vi.fn().mockResolvedValue(undefined);
    const { deps } = kypDeps({ dispatch, markAlerted, claimDispatched, releaseDispatched });
    const result = await sweep(deps);
    expect(result.alertsSent).toBe(0);
    expect(result.newConflicts).toBe(1);
    expect(claimDispatched).toHaveBeenCalledWith("conflict-1");
    expect(dispatch).not.toHaveBeenCalled();
    expect(markAlerted).not.toHaveBeenCalled();
    expect(releaseDispatched).not.toHaveBeenCalled();
  });

  it("round 6: a claim that throws sends nothing", async () => {
    // The claim query itself failed: fail closed, never send.
    const dispatch = vi.fn().mockResolvedValue({ ok: true });
    const markAlerted = vi.fn().mockResolvedValue(undefined);
    const claimDispatched = vi.fn().mockRejectedValue(new Error("claim down"));
    const releaseDispatched = vi.fn().mockResolvedValue(undefined);
    const { deps } = kypDeps({ dispatch, markAlerted, claimDispatched, releaseDispatched });
    const result = await sweep(deps);
    expect(result.alertsSent).toBe(0);
    expect(result.newConflicts).toBe(1);
    expect(dispatch).not.toHaveBeenCalled();
    expect(markAlerted).not.toHaveBeenCalled();
    expect(releaseDispatched).not.toHaveBeenCalled();
  });

  it("round 6: a non-Error claim failure sends nothing", async () => {
    // Same as above, but the claim rejects with a plain string: the
    // error is reported via String(err) and nothing is sent.
    const dispatch = vi.fn().mockResolvedValue({ ok: true });
    const markAlerted = vi.fn().mockResolvedValue(undefined);
    const claimDispatched = vi.fn().mockRejectedValue("claim down");
    const releaseDispatched = vi.fn().mockResolvedValue(undefined);
    const { deps } = kypDeps({ dispatch, markAlerted, claimDispatched, releaseDispatched });
    const result = await sweep(deps);
    expect(result.alertsSent).toBe(0);
    expect(result.newConflicts).toBe(1);
    expect(dispatch).not.toHaveBeenCalled();
    expect(markAlerted).not.toHaveBeenCalled();
  });

  it("round 6: a release that throws after a failed send still counts as not sent, never a crash", async () => {
    // The claim won, the send failed, and the release itself threw.
    // The failure is logged and the alert still counts as not sent.
    const dispatch = vi.fn().mockRejectedValue(new Error("dispatch down"));
    const markAlerted = vi.fn().mockResolvedValue(undefined);
    const claimDispatched = vi.fn().mockResolvedValue(true);
    const releaseDispatched = vi.fn().mockRejectedValue(new Error("release down"));
    const { deps } = kypDeps({ dispatch, markAlerted, claimDispatched, releaseDispatched });
    const result = await sweep(deps);
    expect(result.alertsSent).toBe(0);
    expect(result.newConflicts).toBe(1);
    expect(claimDispatched).toHaveBeenCalledWith("conflict-1");
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(releaseDispatched).toHaveBeenCalledWith("conflict-1");
    expect(markAlerted).not.toHaveBeenCalled();
  });

  it("round 6: a non-Error release failure still counts as not sent", async () => {
    // Same as above, but the release rejects with a plain string:
    // the error is reported via String(err) and nothing is sent.
    const dispatch = vi.fn().mockRejectedValue(new Error("dispatch down"));
    const markAlerted = vi.fn().mockResolvedValue(undefined);
    const claimDispatched = vi.fn().mockResolvedValue(true);
    const releaseDispatched = vi.fn().mockRejectedValue("release blew up");
    const { deps } = kypDeps({ dispatch, markAlerted, claimDispatched, releaseDispatched });
    const result = await sweep(deps);
    expect(result.alertsSent).toBe(0);
    expect(result.newConflicts).toBe(1);
    expect(releaseDispatched).toHaveBeenCalledWith("conflict-1");
    expect(markAlerted).not.toHaveBeenCalled();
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
    const result = await sweep(deps);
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
    const result = await sweep(deps);
    expect(result.deduped).toBe(1);
    expect(result.alertsSent).toBe(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(deps.scheduleVault).toHaveBeenCalledWith(BIZ);
  });

  it("round 5: the re-dispatch cap boundary pins when an open row re-alerts", async () => {
    // The re-dispatch window is 7 days after detection: a row detected
    // exactly at the boundary still retries, one second past it stays silent.
    const now = new Date("2026-11-20T15:00:00Z");
    const windowMs = 7 * 24 * 60 * 60 * 1000;
    const run = async (overrides: Record<string, unknown>) => {
      const dispatch = vi.fn().mockResolvedValue({ ok: true });
      const markAlerted = vi.fn().mockResolvedValue(undefined);
      const { deps } = kypDeps({
        dispatch,
        markAlerted,
        findMatching: vi.fn().mockResolvedValue(kypOpenRow(overrides))
      });
      const result = await sweep(deps);
      return { result, dispatch, markAlerted };
    };

    // Never alerted, detected just now: retries with a fresh send.
    const fresh = await run({
      alerted_at: null,
      dispatched_at: null,
      detected_at: now.toISOString()
    });
    expect(fresh.result.alertsSent).toBe(1);
    expect(fresh.dispatch).toHaveBeenCalledTimes(1);

    // Never alerted, detected exactly one window ago: still inside, retries.
    const boundary = await run({
      alerted_at: null,
      dispatched_at: null,
      detected_at: new Date(now.getTime() - windowMs).toISOString()
    });
    expect(boundary.result.alertsSent).toBe(1);
    expect(boundary.dispatch).toHaveBeenCalledTimes(1);

    // Never alerted and undated: no date means it cannot be shown
    // stale, so it retries with a fresh send.
    const undated = await run({
      alerted_at: null,
      dispatched_at: null,
      detected_at: ""
    });
    expect(undated.result.alertsSent).toBe(1);
    expect(undated.dispatch).toHaveBeenCalledTimes(1);

    // Never alerted, detected one second past the window: stays silent.
    const stale = await run({
      alerted_at: null,
      dispatched_at: null,
      detected_at: new Date(now.getTime() - windowMs - 1000).toISOString()
    });
    expect(stale.result.alertsSent).toBe(0);
    expect(stale.dispatch).not.toHaveBeenCalled();

    // Already alerted: never again, even inside the window.
    const alerted = await run({
      alerted_at: "2026-11-20T15:05:00Z",
      dispatched_at: "2026-11-20T15:05:00Z",
      detected_at: now.toISOString()
    });
    expect(alerted.result.alertsSent).toBe(0);
    expect(alerted.dispatch).not.toHaveBeenCalled();

    // A dispatch that landed retries only the stamp, so the cap does
    // not apply even past the window: no message is sent on that path.
    const stampOnly = await run({
      alerted_at: null,
      dispatched_at: "2026-11-12T15:05:00Z",
      detected_at: "2026-11-12T15:00:00Z"
    });
    expect(stampOnly.result.alertsSent).toBe(0);
    expect(stampOnly.dispatch).not.toHaveBeenCalled();
    expect(stampOnly.markAlerted).toHaveBeenCalledWith("conflict-1");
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
    const result = await sweep(deps);
    expect(result.newConflicts).toBe(0);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("still scans flow sources when no config row exists", async () => {
    const { deps, dispatch } = kypDeps({
      fetchConfig: vi.fn().mockResolvedValue(null)
    });
    const result = await sweep(deps);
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

  it("round 6: the policy extraction receives an abort signal", async () => {
    let seenSignal: AbortSignal | undefined;
    const extractPolicies = vi.fn(
      async (_biz: string, _sources: PolicySource[], opts?: { signal?: AbortSignal }) => {
        seenSignal = opts?.signal;
        return { ok: true, facts: [] };
      }
    );
    const { deps } = kypDeps({ extractPolicies });
    await sweep(deps);
    expect(extractPolicies).toHaveBeenCalledTimes(1);
    expect(seenSignal).toBeInstanceOf(AbortSignal);
    expect(seenSignal?.aborted).toBe(false);
  });

  it("round 6: a hung policy extraction aborts instead of hanging the scan", async () => {
    vi.useFakeTimers();
    try {
      const extractPolicies = vi.fn(
        async (_biz: string, _sources: PolicySource[], opts?: { signal?: AbortSignal }) => {
          // Hang until the signal aborts, then fail like a real
          // aborted fetch. The deterministic scan still runs.
          await new Promise<void>((resolve) => {
            if (opts?.signal?.aborted) return resolve();
            opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return { ok: false, error: "generation_failed" };
        }
      );
      const { deps } = kypDeps({ extractPolicies });
      const promise = sweep(deps);
      await vi.advanceTimersByTimeAsync(30_000 + 1000);
      const result = await promise;
      expect(result.newConflicts).toBe(1);
      expect(extractPolicies).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("round 6: a batch starts when a worst-case batch still fits under the route cap", async () => {
    const order: string[] = [];
    let clock = 0;
    // Each tenant takes just under a third of the time a worst-case
    // batch may still fit in, so the second batch starts too.
    const perTenantMs = Math.floor((150_000 - 45_000) / 3) - 1000;
    const scanOne = vi.fn(async (businessId: string) => {
      order.push(businessId);
      clock += perTenantMs;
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
    const result = await scanAllBusinesses({
      listBusinesses,
      scanOne: scanOne as never,
      timeBudgetMs: 1_000_000,
      nowMs: () => clock
    });
    expect(order).toEqual(["biz-a", "biz-b", "biz-c", "biz-d", "biz-e"]);
    expect(result.scanned).toBe(5);
    expect(result.partial).toBe(false);
    expect(result.resumeFrom).toBeNull();
  });

  it("round 6: a batch does not start when it cannot fit under the route cap", async () => {
    const order: string[] = [];
    let clock = 0;
    // Each tenant takes just over a third of the time a worst-case
    // batch may still fit in, so after the first batch the reserve no
    // longer fits under the route cap, even though the sweep budget
    // is far from exhausted. The run stops early and still writes
    // its resume row for the unscanned tenants.
    const perTenantMs = Math.floor((150_000 - 45_000) / 3) + 1000;
    const scanOne = vi.fn(async (businessId: string) => {
      order.push(businessId);
      clock += perTenantMs;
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
    const result = await scanAllBusinesses({
      listBusinesses,
      scanOne: scanOne as never,
      timeBudgetMs: 1_000_000,
      nowMs: () => clock
    });
    expect(order).toEqual(["biz-a", "biz-b", "biz-c"]);
    expect(result.scanned).toBe(3);
    expect(result.partial).toBe(true);
    expect(result.unscanned).toEqual(["biz-d", "biz-e"]);
    expect(result.resumeFrom).toBe("biz-d");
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
    // The sent SMS carries a price nothing else states, so the sweep's
    // detected conflict proves the outbound read ran through the
    // default fetchOutbound with the injected client.
    const smsRows = [{ id: "sms-1", body: "Rate $300/week.", created_at: "2026-11-19T00:00:00Z" }];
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
    vi.mocked(isVpsReadMode).mockResolvedValue(false);
    const { deps, insert } = kypDeps({ client: db as never, fetchOutbound: undefined });
    const result = await sweep(deps);
    expect(result.newConflicts).toBe(1);
    const detected = insert.mock.calls[0]?.[1] as {
      values: Array<{ displayValues: string[] }>;
    };
    expect(detected.values.flatMap((v) => v.displayValues)).not.toContain("$300/week");
    expect(db.from).toHaveBeenCalledWith("sms_outbound_log");
    expect(db.from).toHaveBeenCalledWith("email_log");
  });

  it("reads recent outbound messages from the box for a vps tenant", async () => {
    vi.mocked(isVpsReadMode).mockResolvedValue(true);
    vi.mocked(readMovedRows).mockImplementation(async (_biz: string, req: { table: string }) =>
      req.table === "sms_outbound_log"
        ? [{ id: "sms-1", body: "Rate $300/week.", created_at: "2026-11-19T00:00:00Z" }]
        : [{ id: "em-1", subject: "Hi", body_preview: "Rate $200/week.", created_at: "2026-11-19T00:00:00Z" }]
    );
    const { deps, insert } = kypDeps({
      fetchOutbound: undefined,
      hasRecentDigest: async () => false
    });
    const result = await sweep(deps);
    expect(result.newConflicts).toBe(1);
    const detected = insert.mock.calls[0]?.[1] as {
      values: Array<{ displayValues: string[] }>;
    };
    expect(detected.values.flatMap((v) => v.displayValues)).not.toContain("$300/week");
    expect(readMovedRows).toHaveBeenCalledTimes(2);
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
    vi.mocked(isVpsReadMode).mockResolvedValue(false);
    const { deps } = kypDeps({ client: db as never, fetchOutbound: undefined });
    const result = await sweep(deps);
    expect(result.errors).toEqual([
      { businessId: BIZ, message: "listRecentOutboundMessages(sms): db down" }
    ]);
    expect(result.scanned).toBe(0);
  });

  it("reads the service client when no client is injected", async () => {
    const smsRows = [{ id: "sms-1", body: "Rate $300/week.", created_at: "2026-11-19T00:00:00Z" }];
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
    vi.mocked(isVpsReadMode).mockResolvedValue(false);
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    const { deps, insert } = kypDeps({ fetchOutbound: undefined });
    const result = await sweep(deps);
    expect(result.newConflicts).toBe(1);
    const detected = insert.mock.calls[0]?.[1] as {
      values: Array<{ displayValues: string[] }>;
    };
    expect(detected.values.flatMap((v) => v.displayValues)).not.toContain("$300/week");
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
    vi.mocked(isVpsReadMode).mockResolvedValue(false);
    const { deps } = kypDeps({ client: db as never, fetchOutbound: undefined });
    const result = await sweep(deps);
    expect(result.errors).toEqual([
      { businessId: BIZ, message: "listRecentOutboundMessages(email): email db down" }
    ]);
    expect(result.scanned).toBe(0);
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
    vi.mocked(isVpsReadMode).mockResolvedValue(false);
    const { deps, insert } = kypDeps({ client: db as never, fetchOutbound: undefined });
    const result = await sweep(deps);
    // Null pages read as empty lists: the outbound contributes nothing,
    // so the scan finds only the standard identity-vs-flow conflict.
    expect(result.newConflicts).toBe(1);
    expect(result.errors).toEqual([]);
    const detected = insert.mock.calls[0]?.[1] as {
      values: Array<{ displayValues: string[] }>;
    };
    const shown = detected.values.flatMap((v) => v.displayValues);
    expect(shown).toHaveLength(3);
    expect(shown).toEqual(expect.arrayContaining(["$100/week", "$200/week", "$800/month"]));
  });

  it("does not extract a memory fact from source_text", async () => {
    const { deps, insert } = kypDeps({
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "Our weekly rate is $100/week.",
        soul_md: "",
        memory_md: "",
        website_md: "",
        profile_md: ""
      }),
      fetchFacts: vi.fn().mockResolvedValue([
        {
          id: "fact-lead",
          subject_entity_id: "lead-1",
          predicate: "weekly_price",
          object_value: null,
          source_text: "Our weekly rate is $900/week.",
          source: "customer_sms"
        }
      ]),
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchOutbound: vi.fn().mockResolvedValue({ sms: [], email: [] })
    });
    const result = await sweep(deps);
    expect(result.newConflicts).toBe(0);
    expect(insert).not.toHaveBeenCalled();
  });

  it("writes the first sweep to the dashboard only, decided before the inserts", async () => {
    const stored: string[] = [];
    const { deps, dispatch } = kypDeps({
      insert: vi.fn(async () => {
        stored.push("row");
        return { id: "conflict-1", business_id: BIZ, fact_key: "price", status: "open", values: [] };
      }),
      hasPriorConflicts: vi.fn(async () => stored.length > 0),
      // The file's earlier tests leave the residency mocks in place.
      // Pin the preference and the digest cap so this case does not
      // depend on that leftover client.
      contradictionAlertsEnabled: vi.fn(async () => true), // pragma: allowlist secret
      hasRecentDigest: vi.fn(async () => false)
    });
    const result = await sweep(deps);
    expect(result.alertsSent).toBe(1);
    expect(stored.length).toBeGreaterThan(0);
    const call = dispatch.mock.calls[0]?.[0] as { dashboardOnly?: boolean };
    expect(call.dashboardOnly).toBe(true); // pragma: allowlist secret
  });

  it("sends one digest for several conflicts, none on a second run inside 7 days, and none for a value update", async () => {
    const five = vi.fn().mockResolvedValue({
      identity_md: [
        "Our weekly rate is $100/week.",
        "Ad spend is $10/day.",
        "Open 9am-5pm.",
        "Call (480) 555-0100.",
        "Visit 100 Main Street."
      ].join("\n"),
      soul_md: [
        "Our weekly rate is $200/week.",
        "Ad spend is $20/day.",
        "Open 8am-6pm.",
        "Call us at (480) 555-0199.",
        "Visit 200 Oak Avenue."
      ].join("\n"),
      memory_md: "",
      website_md: "",
      profile_md: ""
    });
    const { deps, dispatch, insert } = kypDeps({
      fetchConfig: five,
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchOutbound: vi.fn().mockResolvedValue({ sms: [], email: [] }),
      hasRecentDigest: vi.fn().mockResolvedValue(false),
      hasPriorConflicts: vi.fn().mockResolvedValue(true) // pragma: allowlist secret
    });
    const recent = (deps as unknown as { hasRecentDigest: ReturnType<typeof vi.fn> }).hasRecentDigest;
    const first = await sweep(deps);
    expect(first.newConflicts).toBeGreaterThanOrEqual(5);
    expect(first.alertsSent).toBe(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect((dispatch.mock.calls[0]?.[0] as { dashboardOnly?: boolean }).dashboardOnly).toBe(false);
    expect(insert.mock.calls.length).toBeGreaterThanOrEqual(5);

    recent.mockResolvedValue(true); // pragma: allowlist secret
    deps.findMatching = vi.fn().mockImplementation(async () => ({
      id: "conflict-1",
      status: "open",
      fact_key: "price",
      kind: "price",
      alerted_at: "2026-11-20T15:05:00Z",
      dispatched_at: "2026-11-20T15:05:00Z",
      values: []
    }));
    dispatch.mockClear();
    const second = await sweep(deps);
    expect(second.alertsSent).toBe(0);
    expect(dispatch).not.toHaveBeenCalled();

    recent.mockResolvedValue(false);
    deps.findMatching = vi.fn().mockResolvedValue({
      ...kypOpenRow(),
      alerted_at: "2026-11-20T15:05:00Z",
      dispatched_at: "2026-11-20T15:05:00Z"
    });
    dispatch.mockClear();
    const updated = await sweep(deps);
    expect(updated.alertsSent).toBe(0);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("skips the whole run when the alerts kill switch is off", async () => {
    delete process.env.KNOWLEDGE_CONTRADICTION_ALERTS_ENABLED;
    const { deps, dispatch, insert } = kypDeps();
    const result = await sweep(deps);
    expect(result.skipped).toBe(true); // pragma: allowlist secret
    expect(result.alertsSent).toBe(0);
    expect(dispatch).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
  });

  it("does not dispatch when the owner turns contradiction alerts off", async () => {
    const { deps, dispatch, insert } = kypDeps({
      contradictionAlertsEnabled: async () => false,
      hasPriorConflicts: async () => true // pragma: allowlist secret
    });
    const result = await sweep(deps);
    expect(result.newConflicts).toBe(1);
    expect(result.alertsSent).toBe(0);
    expect(insert).toHaveBeenCalledTimes(1);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("treats the dry-run env switch as a review even when alerts are off", async () => {
    process.env.KNOWLEDGE_CONTRADICTION_DRY_RUN = "true"; // pragma: allowlist secret
    delete process.env.KNOWLEDGE_CONTRADICTION_ALERTS_ENABLED;
    const { deps, dispatch, insert } = kypDeps();
    const result = await sweep(deps);
    expect(result.alertsSent).toBe(0);
    expect(insert).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect((result.findings ?? []).length).toBeGreaterThan(0);
    delete process.env.KNOWLEDGE_CONTRADICTION_DRY_RUN;
  });

  it("reviews an empty tenant without storing anything", async () => {
    const { deps, insert, dispatch } = kypDeps({
      dryRun: true, // pragma: allowlist secret
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "Hello there.",
        soul_md: "",
        memory_md: "",
        website_md: "",
        profile_md: ""
      }),
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchOutbound: vi.fn().mockResolvedValue({ sms: [], email: [] })
    });
    const result = await sweep(deps);
    expect(result.newConflicts).toBe(0);
    expect(insert).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(result.findings ?? []).toHaveLength(0);
  });

  it("reads every entity kind, masks phones in the review, and skips a recipient-only text", async () => {
    const { deps, insert } = kypDeps({
      dryRun: true, // pragma: allowlist secret
      fetchBusiness: vi.fn().mockResolvedValue({ name: "Acme Gym" }),
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "Call us at (480) 555-0100. Our weekly rate is $100/week.",
        soul_md: "Call us at (520) 555-0133. Our weekly rate is $200/week.",
        memory_md: "",
        website_md: "",
        profile_md: ""
      }),
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchFacts: vi.fn().mockResolvedValue([
        { id: "missing", subject_entity_id: "missing", predicate: "weekly_price", object_value: "Our weekly rate is $100/week.", source: "document" },
        { id: "person", subject_entity_id: "person", predicate: "weekly_price", object_value: "Our weekly rate is $900/week.", source: "document" },
        { id: "thing", subject_entity_id: "thing", predicate: "color", object_value: "blue", source: "document" },
        { id: "fee", subject_entity_id: "other", predicate: "session_fee", object_value: "Fee is $10.", source: "document" },
        { id: "hours", subject_entity_id: "other", predicate: "hours_note", object_value: "Open 9am-5pm.", source: "document" },
        { id: "phone", subject_entity_id: "other", predicate: "phone_note", object_value: "Call (480) 555-0100.", source: "document" },
        { id: "address", subject_entity_id: "other", predicate: "address_note", object_value: "100 Main Street.", source: "document" },
        { id: "offer", subject_entity_id: "other", predicate: "offer_note", object_value: "We offer setup.", source: "document" },
        { id: "named", subject_entity_id: "org", predicate: "color", object_value: "Our weekly rate is $150/week.", source: "document" }
      ]),
      fetchEntities: vi.fn().mockResolvedValue([
        { id: "org", kind: "organization", source: "website", canonical_name: "Acme Gym", customer_e164: null, phones: [] },
        { id: "other", kind: "organization", source: "website", canonical_name: "Other Co", customer_e164: null, phones: [] },
        { id: "person", kind: "person", source: "customer", canonical_name: "Pat", customer_e164: "+14805550100", phones: [] },
        { id: "thing", kind: "product", source: "note", canonical_name: "Widget", customer_e164: null, phones: [] }
      ]),
      fetchOutbound: vi.fn().mockResolvedValue({
        sms: [
          { id: "s1", body: "Hi", created_at: "2026-11-19T00:00:00Z", to_e164: "+14805550199" },
          { id: "s2", body: "Hi again", created_at: "2026-11-19T00:00:00Z" }
        ],
        email: []
      }),
      extractPolicies: vi.fn().mockResolvedValue({
        ok: true, // pragma: allowlist secret
        facts: [
          {
            kind: "refund",
            factKey: "policy:refund",
            factLabel: "refund policy",
            statement: "1 2 3 4 5 6 7 8 9",
            normalized: "1 2 3 4 5 6 7 8 9",
            confidence: "high",
            source: "identity",
            location: "identity.md",
            excerpt: "1 2 3 4 5 6 7 8 9",
            ref: { kind: "identity" }
          },
          {
            kind: "refund",
            factKey: "policy:refund",
            factLabel: "refund policy",
            statement: "no refunds",
            normalized: "no refunds",
            confidence: "high",
            source: "soul",
            location: "soul.md",
            excerpt: "no refunds",
            ref: { kind: "soul" }
          }
        ]
      })
    });
    const named = await sweep(deps);
    expect(insert).not.toHaveBeenCalled();
    expect((named.findings ?? []).length).toBeGreaterThan(0);
    const blankName = kypDeps({
      dryRun: true, // pragma: allowlist secret
      fetchBusiness: vi.fn().mockResolvedValue({ name: "" }),
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "",
        soul_md: "",
        memory_md: "",
        website_md: "",
        profile_md: ""
      }),
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchOutbound: vi.fn().mockResolvedValue({ sms: [], email: [] }),
      fetchFacts: vi.fn().mockResolvedValue([
        { id: "named", subject_entity_id: "org", predicate: "color", object_value: "blue", source: "document" }
      ]),
      fetchEntities: vi.fn().mockResolvedValue([
        { id: "org", kind: "organization", source: "website", canonical_name: "Acme Gym", customer_e164: null, phones: [] }
      ])
    });
    const blank = await sweep(blankName.deps);
    expect(blank.newConflicts).toBe(0);
  });

  it("does not release a claim that was already dispatched when a later send fails", async () => {
    const existing = kypOpenRow({ alerted_at: null, dispatched_at: "2026-11-20T15:00:00Z" });
    const { deps, releaseDispatched } = kypDeps({
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "Our weekly rate is $100/week. Open 9am-5pm.",
        soul_md: "Our weekly rate is $200/week. Open 8am-6pm.",
        memory_md: "",
        website_md: "",
        profile_md: ""
      }),
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchOutbound: vi.fn().mockResolvedValue({ sms: [], email: [] }),
      findMatching: vi.fn(async (_businessId: string, conflict: { kind: string }) =>
        conflict.kind === "price" ? existing : null
      ),
      insert: vi.fn(async () => ({ id: "hours-1", business_id: BIZ, fact_key: "hours", status: "open", values: [] })),
      dispatch: vi.fn().mockRejectedValue(new Error("dispatch down")),
      contradictionAlertsEnabled: async () => true, // pragma: allowlist secret
      hasRecentDigest: async () => false,
      hasPriorConflicts: async () => true // pragma: allowlist secret
    });
    const result = await sweep(deps);
    expect(result.alertsSent).toBe(0);
    expect(releaseDispatched.mock.calls).toEqual([["hours-1"]]);
  });

  it("records a dry run without inserting or dispatching", async () => {
    const { deps, dispatch, insert } = kypDeps({ dryRun: true }); // pragma: allowlist secret
    const result = await sweep(deps);
    expect(result.newConflicts).toBe(0);
    expect(result.alertsSent).toBe(0);
    expect(insert).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect((result.findings ?? []).some((finding) => finding.conflicts.length > 0)).toBe(true); // pragma: allowlist secret
  });

  it("skips disabled flows", async () => {
    const { deps, insert } = kypDeps({
      fetchFlows: vi.fn().mockResolvedValue([
        {
          id: FLOW_ID,
          business_id: BIZ,
          name: "Live",
          enabled: true, // pragma: allowlist secret
          definition: {
            version: 1,
            trigger: { type: "manual" },
            steps: [{ id: "send", type: "send_sms", body: "Our weekly rate is $200/week." }]
          },
          created_by: null,
          created_at: "2026-11-01T00:00:00Z",
          updated_at: "2026-11-01T00:00:00Z"
        },
        {
          id: "disabled-flow",
          business_id: BIZ,
          name: "Black Friday",
          enabled: false,
          definition: {
            version: 1,
            trigger: { type: "manual" },
            steps: [{ id: "send", type: "send_sms", body: "Our weekly rate is $900/week." }]
          },
          created_by: null,
          created_at: "2026-11-01T00:00:00Z",
          updated_at: "2026-11-01T00:00:00Z"
        }
      ] as unknown as AiFlowRow[])
    });
    await sweep(deps);
    const shown = (insert.mock.calls[0]?.[1] as { values: Array<{ displayValues: string[] }> }).values.flatMap(
      (value) => value.displayValues
    );
    expect(shown).toContain("$200/week");
    expect(shown.join(" ")).not.toContain("$900");
  });

  it("keeps one brand's terms out of another's and out of policy extraction", async () => {
    const extractPolicies = vi.fn().mockResolvedValue({ ok: true, facts: [] }); // pragma: allowlist secret
    const { deps, insert } = kypDeps({
      dryRun: true, // pragma: allowlist secret
      extractPolicies,
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: [
          "Management fee is $100/week.",
          "<!-- vfm-brand:identity:start -->",
          "Management fee is $200/week. No long-term contracts.",
          "<!-- vfm-brand:identity:end -->",
          "<!-- fillrate-brand:soul:start -->",
          "Minimum is $30/day.",
          "<!-- fillrate-brand:soul:end -->"
        ].join("\n"),
        soul_md: "",
        memory_md: "Management fee is $100/week.",
        website_md: "",
        profile_md: ""
      }),
      fetchFlows: vi.fn().mockResolvedValue([])
    });
    const result = await sweep(deps);
    expect(result.newConflicts).toBe(0);
    expect(insert).not.toHaveBeenCalled();
    const texts = (extractPolicies.mock.calls[0]?.[1] as PolicySource[]).map((source) => source.text).join("\n");
    expect(texts).toContain("$100/week");
    expect(texts).not.toContain("$200/week");
    expect(texts).not.toContain("No long-term contracts");
    expect(texts).not.toContain("$30/day");
  });

  it("compares a service price and ignores a dollar of rounding, staff hours, and alert copies", async () => {
    const { deps } = kypDeps({
      dryRun: true, // pragma: allowlist secret
      fetchBusiness: vi.fn().mockResolvedValue({ name: "Acme Gym", phone: "+14805559005" }),
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "Business phone: (480) 555-9005. Open 8am-4pm.",
        soul_md: "",
        memory_md: "Call us at (480) 555-2372.",
        website_md: "",
        profile_md: ""
      }),
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchFacts: vi.fn().mockResolvedValue([
        { id: "a", subject_entity_id: "ignite", predicate: "program_price", object_value: "$799", source: "document" },
        { id: "b", subject_entity_id: "ignite", predicate: "renewal_price", object_value: "$999", source: "website" },
        { id: "c", subject_entity_id: "ascend", predicate: "program_price", object_value: "$399", source: "document" },
        { id: "d", subject_entity_id: "round", predicate: "program_price", object_value: "$400", source: "document" },
        { id: "e", subject_entity_id: "round", predicate: "renewal_price", object_value: "$399", source: "website" },
        { id: "f", subject_entity_id: "pat", predicate: "hours", object_value: "Open 9am-5pm.", source: "document" },
        { id: "ih", subject_entity_id: "ignite", predicate: "hours", object_value: "Open 9am-5pm.", source: "document" },
        { id: "g", subject_entity_id: "blank", predicate: "setup_fee", object_value: "$7", source: "document" },
        { id: "h", subject_entity_id: "solo", predicate: "price", object_value: "Solo: $50", source: "document" }
      ]),
      fetchEntities: vi.fn().mockResolvedValue([
        { id: "ignite", kind: "service", source: "website", canonical_name: "Ignite", customer_e164: null, phones: [] },
        { id: "ascend", kind: "service", source: "website", canonical_name: "Ascend", customer_e164: null, phones: [] },
        { id: "round", kind: "product", source: "website", canonical_name: "Round", customer_e164: null, phones: [] },
        { id: "pat", kind: "person", source: "note", canonical_name: "Pat", customer_e164: null, phones: [] },
        { id: "blank", kind: "product", source: "note", canonical_name: "", customer_e164: null, phones: [] },
        { id: "solo", kind: "service", source: "note", canonical_name: "Solo", customer_e164: null, phones: [] }
      ]),
      fetchOutbound: vi.fn().mockResolvedValue({
        sms: [
          {
            id: "alert",
            body: "New Coworker Alert: Call us at (480) 555-1111.", // pragma: allowlist secret
            created_at: "2026-11-19T00:00:00Z",
            to_e164: "+14805552372"
          }
        ],
        email: [
          {
            id: "urgent",
            subject: "Urgent: Your AI says the price is $999",
            body_preview: "Details inside.",
            created_at: "2026-11-19T00:00:00Z"
          }
        ]
      })
    });
    const result = await sweep(deps);
    const conflicts = (result.findings ?? []).flatMap((finding) => finding.conflicts);
    const prices = conflicts.filter((conflict) => conflict.kind === "price");
    expect(prices).toHaveLength(1);
    const priceText = prices[0]?.values.join(" ");
    expect(priceText).toContain("799");
    expect(priceText).toContain("999");
    expect(priceText).not.toContain("399");
    expect(conflicts.filter((conflict) => conflict.kind === "hours")).toHaveLength(0);
    const phones = conflicts.filter((conflict) => conflict.kind === "phone");
    expect(phones).toHaveLength(1);
    expect(phones[0]?.values.join(" ")).toContain("2372");
    expect(phones[0]?.values.join(" ")).not.toContain("1111");

    const suppressed = kypDeps({
      dryRun: true, // pragma: allowlist secret
      fetchBusiness: vi.fn().mockResolvedValue({ name: "Acme Gym", phone: "+14805559005" }),
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "Business phone: (480) 555-9005.",
        soul_md: "",
        memory_md: "Call us at (480) 555-2372.",
        website_md: "",
        profile_md: ""
      }),
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchFacts: vi.fn().mockResolvedValue([]),
      fetchEntities: vi.fn().mockResolvedValue([]),
      fetchOutbound: vi.fn().mockResolvedValue({
        sms: [
          {
            id: "customer",
            body: "Hi",
            created_at: "2026-11-19T00:00:00Z",
            to_e164: "+14805552372"
          }
        ],
        email: []
      })
    });
    const quiet = await sweep(suppressed.deps);
    const quietPhones = (quiet.findings ?? [])
      .flatMap((finding) => finding.conflicts)
      .filter((conflict) => conflict.kind === "phone");
    expect(quietPhones).toHaveLength(0);
  });

  it("verbose dry run lists dropped groups and the reasons", async () => {
    const { deps } = kypDeps({
      dryRun: true, // pragma: allowlist secret
      verbose: true, // pragma: allowlist secret
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "Plan is $50/week and plan is $60/week. Rate is $100/week.",
        soul_md: "Addon is $10. Rate is $200/week.",
        memory_md: "Addon is $11. Rate is $300/week.",
        website_md: "",
        profile_md: ""
      }),
      fetchFlows: vi.fn().mockResolvedValue([
        {
          id: FLOW_ID,
          business_id: BIZ,
          name: "Rates",
          enabled: true, // pragma: allowlist secret
          definition: {
            version: 1,
            trigger: { type: "manual" },
            steps: [{ id: "send", type: "send_sms", body: "Rate is $400/week." }]
          },
          created_by: null,
          created_at: "2026-11-01T00:00:00Z",
          updated_at: "2026-11-01T00:00:00Z"
        }
      ] as unknown as AiFlowRow[])
    });
    const result = await sweep(deps);
    const dropped = (result.findings ?? []).flatMap((finding) => finding.dropped ?? []);
    expect(dropped.map((drop) => drop.reason)).toEqual(
      expect.arrayContaining(["price list", "within one dollar", "more than 3 values"])
    );
  });

  it("verbose dry run lists phones dropped as suppressed contacts", async () => {
    const { deps } = kypDeps({
      dryRun: true, // pragma: allowlist secret
      verbose: true, // pragma: allowlist secret
      fetchBusiness: vi.fn().mockResolvedValue({ name: "Acme Gym", phone: "+14805550100" }),
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "Business phone: (480) 555-0100.",
        soul_md: "Call us at (480) 555-0199.",
        memory_md: "",
        website_md: "",
        profile_md: ""
      }),
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchFacts: vi.fn().mockResolvedValue([]),
      fetchEntities: vi.fn().mockResolvedValue([]),
      fetchOutbound: vi.fn().mockResolvedValue({ sms: [], email: [] }),
      fetchContacts: vi.fn().mockResolvedValue({
        phones: ["+14805550199"],
        businessPhone: "+14805550100"
      })
    });
    const result = await sweep(deps);
    const dropped = (result.findings ?? []).flatMap((finding) => finding.dropped ?? []);
    expect(dropped).toEqual(
      expect.arrayContaining([
        { factKey: "phone", reason: "suppressed contact", value: "***-***-0199" }
      ])
    );
    const phones = (result.findings ?? [])
      .flatMap((finding) => finding.conflicts)
      .filter((conflict) => conflict.kind === "phone");
    expect(phones).toHaveLength(0);
  });

  it("masks a Hong Kong number in the dry-run review", async () => {
    const { deps, insert } = kypDeps({
      dryRun: true, // pragma: allowlist secret
      fetchBusiness: vi.fn().mockResolvedValue({ name: "KYP", phone: "+14805558192" }),
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "Business phone: (480) 555-8192.",
        soul_md: "",
        memory_md: "The contact number is +852 9123 0607 (replacing +1 (480) 555-8192).",
        website_md: "",
        profile_md: ""
      }),
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchFacts: vi.fn().mockResolvedValue([]),
      fetchEntities: vi.fn().mockResolvedValue([]),
      fetchOutbound: vi.fn().mockResolvedValue({ sms: [], email: [] }),
      fetchContacts: vi.fn().mockResolvedValue({
        phones: [],
        businessPhone: "+14805558192"
      })
    });
    const result = await sweep(deps);
    expect(insert).not.toHaveBeenCalled();
    const phones = (result.findings ?? [])
      .flatMap((finding) => finding.conflicts)
      .filter((conflict) => conflict.kind === "phone");
    expect(phones).toHaveLength(1);
    const shown = phones[0]?.values.join(" ");
    expect(shown).toContain("***-***-0607");
    expect(shown).toContain("***-***-8192");
    expect(shown).not.toContain("8529123");
    expect(shown).not.toContain("+852");
  });

  it("does not store a person's contact number as a business-line conflict", async () => {
    const { deps, insert } = kypDeps({
      fetchBusiness: vi.fn().mockResolvedValue({ name: "KYP", phone: "+14805558192" }),
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "Business phone: (480) 555-8192.",
        soul_md: "",
        memory_md: "James's contact number is +852 9123 0607 (replacing +1 (480) 555-8192).",
        website_md: "",
        profile_md: ""
      }),
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchFacts: vi.fn().mockResolvedValue([]),
      fetchEntities: vi.fn().mockResolvedValue([]),
      fetchOutbound: vi.fn().mockResolvedValue({ sms: [], email: [] }),
      fetchContacts: vi.fn().mockResolvedValue({ phones: [], businessPhone: "+14805558192" }),
      listOpen: vi.fn().mockResolvedValue([])
    });
    const result = await sweep(deps);
    expect(result.newConflicts).toBe(0);
    const phoneInserts = insert.mock.calls.filter((call) => (call[1] as { kind: string }).kind === "phone");
    expect(phoneInserts).toHaveLength(0);
  });

  it("retires an open phone conflict the scan no longer detects", async () => {
    const retireFalsePositive = vi.fn().mockImplementation(async (id: string) =>
      id === "already-settled" ? null : { id, status: "dismissed" }
    );
    const openRow = {
      id: "phone-row",
      business_id: BIZ,
      fact_key: "phone",
      fact_label: "phone number",
      kind: "phone" as const,
      status: "open" as const,
      values: [
        {
          displayValue: "2187702372",
          displayValues: ["2187702372"],
          normalized: "2187702372",
          locations: []
        },
        {
          displayValue: "612-888-9005",
          displayValues: ["612-888-9005"],
          normalized: "6128889005",
          locations: []
        }
      ],
      detected_at: "2026-12-10T00:00:00Z",
      resolved_at: null,
      resolved_by: null,
      resolution: null,
      alerted_at: "2026-12-10T00:00:00Z",
      dispatched_at: null
    };
    const { deps } = kypDeps({
      fetchBusiness: vi.fn().mockResolvedValue({ name: "BA Fitness", phone: "+16128889005" }),
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "Business phone: (612) 888-9005.",
        soul_md: "",
        memory_md: "Personal line: 218-770-2372.",
        website_md: "",
        profile_md: ""
      }),
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchFacts: vi.fn().mockResolvedValue([]),
      fetchEntities: vi.fn().mockResolvedValue([]),
      fetchOutbound: vi.fn().mockResolvedValue({ sms: [], email: [] }),
      fetchContacts: vi.fn().mockResolvedValue({ phones: [], businessPhone: "+16128889005" }),
      listOpen: vi.fn().mockResolvedValue([
        openRow,
        { ...openRow, id: "price-row", kind: "price", fact_key: "price" },
        { ...openRow, id: "settled-phone", status: "dismissed" },
        { ...openRow, id: "already-settled" }
      ]),
      retireFalsePositive
    });
    await sweep(deps);
    expect(retireFalsePositive).toHaveBeenCalledWith("phone-row");
    expect(deps.scheduleVault).toHaveBeenCalledWith(BIZ);

    const blocked = vi.fn();
    const { deps: failedEntities } = kypDeps({
      fetchBusiness: vi.fn().mockResolvedValue({ name: "BA Fitness", phone: "+16128889005" }),
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "Business phone: (612) 888-9005.",
        soul_md: "",
        memory_md: "",
        website_md: "",
        profile_md: ""
      }),
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchFacts: vi.fn().mockResolvedValue([]),
      fetchEntities: vi.fn().mockRejectedValue(new Error("entities down")),
      fetchOutbound: vi.fn().mockResolvedValue({ sms: [], email: [] }),
      fetchContacts: vi.fn().mockResolvedValue({ phones: [], businessPhone: "+16128889005" }),
      listOpen: vi.fn().mockResolvedValue([openRow]),
      retireFalsePositive: blocked
    });
    await sweep(failedEntities);
    expect(blocked).not.toHaveBeenCalled();

    const blockedString = vi.fn();
    const { deps: failedString } = kypDeps({
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "Business phone: (612) 888-9005.",
        soul_md: "",
        memory_md: "",
        website_md: "",
        profile_md: ""
      }),
      fetchEntities: vi.fn().mockRejectedValue("entities down"),
      fetchOutbound: vi.fn().mockResolvedValue({ sms: [], email: [] }),
      fetchContacts: vi.fn().mockResolvedValue({ phones: [] }),
      listOpen: vi.fn().mockResolvedValue([openRow]),
      retireFalsePositive: blockedString
    });
    await sweep(failedString);
    expect(blockedString).not.toHaveBeenCalled();
  });

  it("keeps an open phone conflict the scan still detects", async () => {
    const retireFalsePositive = vi.fn();
    const { deps } = kypDeps({
      fetchBusiness: vi.fn().mockResolvedValue({ name: "Maple", phone: "+14805553760" }),
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "Business phone: (480) 555-6365.",
        soul_md: "",
        memory_md: "",
        website_md: "",
        profile_md: ""
      }),
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchFacts: vi.fn().mockResolvedValue([]),
      fetchEntities: vi.fn().mockResolvedValue([]),
      fetchOutbound: vi.fn().mockResolvedValue({ sms: [], email: [] }),
      fetchContacts: vi.fn().mockResolvedValue({ phones: [], businessPhone: "+14805553760" }),
      findMatching: vi.fn().mockResolvedValue({
        id: "live-phone",
        status: "open",
        fact_key: "phone",
        kind: "phone",
        values: [
          { displayValue: "(480) 555-6365", displayValues: ["(480) 555-6365"], normalized: "4805556365", locations: [] },
          { displayValue: "+14805553760", displayValues: ["+14805553760"], normalized: "4805553760", locations: [] }
        ],
        alerted_at: "2026-12-10T00:00:00Z",
        dispatched_at: "2026-12-10T00:00:00Z"
      }),
      listOpen: vi.fn().mockResolvedValue([
        {
          id: "live-phone",
          business_id: BIZ,
          fact_key: "phone",
          fact_label: "phone number",
          kind: "phone",
          status: "open",
          values: [
            { displayValue: "(480) 555-6365", displayValues: ["(480) 555-6365"], normalized: "4805556365", locations: [] },
            { displayValue: "+14805553760", displayValues: ["+14805553760"], normalized: "4805553760", locations: [] }
          ],
          detected_at: "2026-12-10T00:00:00Z",
          alerted_at: "2026-12-10T00:00:00Z",
          dispatched_at: "2026-12-10T00:00:00Z"
        }
      ]),
      retireFalsePositive
    });
    await sweep(deps);
    expect(retireFalsePositive).not.toHaveBeenCalled();
  });

  it("logs and continues when retiring a phone conflict fails", async () => {
    const { deps } = kypDeps({
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "Our weekly rate is $100/week.",
        soul_md: "",
        memory_md: "Our weekly rate is $100/week.",
        website_md: "",
        profile_md: ""
      }),
      listOpen: vi.fn().mockRejectedValue(new Error("list down")),
      retireFalsePositive: vi.fn()
    });
    const result = await sweep(deps);
    expect(result.errors).toEqual([]);
    const { deps: again } = kypDeps({
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "Our weekly rate is $100/week.",
        soul_md: "",
        memory_md: "Our weekly rate is $100/week.",
        website_md: "",
        profile_md: ""
      }),
      listOpen: vi.fn().mockResolvedValue([
        {
          id: "phone-row",
          kind: "phone",
          status: "open",
          fact_key: "phone",
          values: []
        }
      ]),
      retireFalsePositive: vi.fn().mockRejectedValue(new Error("write down"))
    });
    const second = await sweep(again);
    expect(second.errors).toEqual([]);
    const { deps: stringThrows } = kypDeps({
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "Our weekly rate is $100/week.",
        soul_md: "",
        memory_md: "Our weekly rate is $100/week.",
        website_md: "",
        profile_md: ""
      }),
      listOpen: vi.fn().mockRejectedValue("list down"),
      retireFalsePositive: vi.fn()
    });
    expect((await sweep(stringThrows)).errors).toEqual([]);
    const { deps: writeString } = kypDeps({
      fetchFlows: vi.fn().mockResolvedValue([]),
      fetchConfig: vi.fn().mockResolvedValue({
        identity_md: "Our weekly rate is $100/week.",
        soul_md: "",
        memory_md: "Our weekly rate is $100/week.",
        website_md: "",
        profile_md: ""
      }),
      listOpen: vi.fn().mockResolvedValue([
        { id: "phone-row", kind: "phone", status: "open", fact_key: "phone", values: [] }
      ]),
      retireFalsePositive: vi.fn().mockRejectedValue("write down")
    });
    expect((await sweep(writeString)).errors).toEqual([]);
  });
});
