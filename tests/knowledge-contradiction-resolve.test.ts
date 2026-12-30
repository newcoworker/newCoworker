import { describe, expect, it, vi } from "vitest";
import type { AiFlowRow } from "@/lib/ai-flows/db";
import * as businesses from "@/lib/db/businesses";
import { detectConflicts, spanHash } from "@/lib/knowledge-contradictions/detect";
import {
  dayQualifiedExcerptSpans,
  daySegmentOccurrenceKinds,
  extractFacts,
  plainHoursOccurrences
} from "@/lib/knowledge-contradictions/extract";
import type { ConflictLocationRef } from "@/lib/knowledge-contradictions/extract";
import { DAY_BINDING_CORPUS, daysForKey } from "./knowledge-contradiction-corpus";
import type { MemoryFactRow } from "@/lib/memory/graph-db";
import {
  replaceIdentitySection,
  sectionBody,
  splitIdentitySections
} from "@/lib/knowledge-tools/identity-sections";
import {
  dismissConflict,
  resolveConflict,
  revertConflictResolution
} from "@/lib/knowledge-contradictions/resolve";
import type {
  ConflictResolution,
  KnowledgeConflictRow
} from "@/lib/knowledge-contradictions/store";

const BIZ = "biz-1";
const FLOW_ID = "b8cf86d6-0000-4000-8000-000000000000";
const ACTOR = "owner-1";

/** KYP sources, as the scan would gather them. */
function kypConflict(): KnowledgeConflictRow {
  const conflicts = detectConflicts([
    {
      source: "identity",
      location: "identity.md",
      text: "## Pricing\nOur weekly rate is $100/week.",
      ref: { kind: "identity" }
    },
    {
      source: "memory",
      location: "memory.md",
      text: "The owner confirmed the price is $100/week.",
      ref: { kind: "memory" }
    },
    {
      source: "flow",
      location: "flow KYP Leads, step send_sms (send_sms)",
      text: "Our weekly rate is $200/week.",
      ref: { kind: "flow", flowId: FLOW_ID, flowName: "KYP Leads", stepId: "send_sms", field: "body" }
    },
    {
      source: "email_outbound",
      location: "sent email 2026-11-18",
      text: "Welcome! Your membership is $800/month.",
      ref: { kind: "outbound", table: "email_log", rowId: "email-1" }
    }
  ]);
  const detected = conflicts[0] as NonNullable<(typeof conflicts)[number]>;
  return {
    id: "conflict-1",
    business_id: BIZ,
    fact_key: detected.factKey,
    fact_label: detected.factLabel,
    kind: detected.kind,
    values: detected.values,
    status: "open",
    detected_at: "2026-11-20T15:00:00Z",
    resolved_at: null,
    resolved_by: null,
    resolution: null,
    alerted_at: "2026-11-20T15:05:00Z",
    created_at: "2026-11-20T15:00:00Z",
    updated_at: "2026-11-20T15:00:00Z"
  };
}

type Harness = ReturnType<typeof makeHarness>;

function makeHarness(overrides: Record<string, unknown> = {}) {
  const state = {
    identityDoc: "## Pricing\nOur weekly rate is $100/week.",
    memoryDoc: "The owner confirmed the price is $100/week.",
    soulDoc: "",
    flowDef: {
      version: 1,
      trigger: { type: "manual" },
      steps: [{ id: "send_sms", type: "send_sms", body: "Our weekly rate is $200/week." }]
    } as Record<string, unknown>,
    facts: [] as Array<Record<string, unknown>>
  };
  const readKnowledge = vi.fn(async () => ({
    sections: splitIdentitySections(state.identityDoc).map((s) => ({
      ...s,
      content: sectionBody(s)
    })),
    total_chars: state.identityDoc.length
  }));
  const updateKnowledge = vi.fn(async (_biz: string, args: Record<string, unknown>) => {
    const spliced = replaceIdentitySection(
      state.identityDoc,
      { index: args.sectionIndex as number },
      args.content as string
    );
    if (!spliced.ok) return spliced;
    state.identityDoc = spliced.next;
    return {
      // Literal true, not widened boolean: the success member of
      // KnowledgeUpdateResult discriminates on `ok: true`.
      ok: true as const,
      sections: splitIdentitySections(state.identityDoc).map((s) => ({
        ...s,
        content: sectionBody(s)
      })),
      total_chars: state.identityDoc.length
    };
  });
  const readConfig = vi.fn(async () => ({
    business_id: BIZ,
    identity_md: state.identityDoc,
    soul_md: state.soulDoc,
    memory_md: state.memoryDoc,
    website_md: "",
    profile_md: "",
    updated_at: "2026-11-20T15:00:00Z"
  }));
  const patchConfig = vi.fn(async (_biz: string, patch: Record<string, unknown>) => {
    if (typeof patch.memory_md === "string") state.memoryDoc = patch.memory_md;
    if (typeof patch.identity_md === "string") state.identityDoc = patch.identity_md;
    if (typeof patch.soul_md === "string") state.soulDoc = patch.soul_md;
  });
  const fetchFlow = vi.fn(async () => {
    return {
      id: FLOW_ID,
      business_id: BIZ,
      name: "KYP Leads",
      enabled: true,
      definition: state.flowDef,
      created_by: null,
      created_at: "2026-11-01T00:00:00Z",
      updated_at: "2026-11-01T00:00:00Z"
      // The fake definition is a plain object, not a parsed AiFlowDefinition.
    } as unknown as AiFlowRow;
  });
  const persistFlow = vi.fn(async (input: Record<string, unknown>) => {
    state.flowDef = JSON.parse(JSON.stringify(input.definition)) as Record<string, unknown>;
    return {
      id: FLOW_ID,
      business_id: BIZ,
      name: "KYP Leads",
      enabled: true,
      definition: state.flowDef,
      created_by: null,
      created_at: "2026-11-01T00:00:00Z",
      updated_at: "2026-11-01T00:00:00Z"
      // Same fake-definition cast as fetchFlow above.
    } as unknown as AiFlowRow;
  });
  const listFacts = vi.fn(async () => state.facts as unknown as MemoryFactRow[]);
  const replaceFact = vi.fn(async () => ({ factId: "fact-2", retired: 1, inserted: true }));
  const markResolved = vi.fn(async (_id: string, _resolution: ConflictResolution) => kypConflict());
  const markDismissed = vi.fn(async (_id: string, _resolution: ConflictResolution) => kypConflict());
  const reopen = vi.fn(async (_id: string) => kypConflict());
  const claimResolution = vi.fn(async () => true);
  const releaseResolution = vi.fn(async () => undefined);
  const scheduleVault = vi.fn();
  const deps = {
    getConflict: vi.fn(async () => kypConflict()),
    readKnowledge,
    updateKnowledge,
    readConfig,
    patchConfig,
    fetchFlow,
    persistFlow,
    listFacts,
    replaceFact,
    markResolved,
    markDismissed,
    reopen,
    claimResolution,
    releaseResolution,
    scheduleVault,
    ...overrides
  };
  return { state, deps };
}

/** A conflict whose flow step is the only stale location: identity and
 * memory already say $200/week, the step still says $100/week, so the
 * flow rewrite is genuine and its undo can be exercised. */
function flowStaleConflict(): KnowledgeConflictRow {
  const conflicts = detectConflicts([
    {
      source: "identity",
      location: "identity.md",
      text: "## Pricing\nOur weekly rate is $200/week.",
      ref: { kind: "identity" }
    },
    {
      source: "memory",
      location: "memory.md",
      text: "The owner confirmed the price is $200/week.",
      ref: { kind: "memory" }
    },
    {
      source: "flow",
      location: "flow KYP Leads, step send_sms (send_sms)",
      text: "Our weekly rate is $100/week.",
      ref: {
        kind: "flow",
        flowId: FLOW_ID,
        flowName: "KYP Leads",
        stepId: "send_sms",
        field: "body"
      }
    }
  ]);
  const detected = conflicts[0] as NonNullable<(typeof conflicts)[number]>;
  return { ...kypConflict(), values: detected.values };
}

function flowStaleHarness() {
  const harness = makeHarness({ getConflict: vi.fn(async () => flowStaleConflict()) });
  harness.state.identityDoc = "## Pricing\nOur weekly rate is $200/week.";
  harness.state.memoryDoc = "The owner confirmed the price is $200/week.";
  (harness.state.flowDef.steps as Array<Record<string, unknown>>)[0]!.body =
    "Our weekly rate is $100/week.";
  return harness;
}

/** A conflict row built from detection on the test documents, never
 * hand-built (fail-first rule): the row carries exactly the locations
 * and excerpts detection found, so a test that passes on a stale row
 * cannot hide a rewrite that would miss a location. */
function detectedHoursConflict(
  identityDoc: string,
  memoryDoc: string,
  factKey: string,
  soulDoc?: string
): KnowledgeConflictRow {
  const sources: Parameters<typeof detectConflicts>[0] = [
    {
      source: "identity",
      location: "identity.md",
      text: identityDoc,
      ref: { kind: "identity" }
    },
    {
      source: "memory",
      location: "memory.md",
      text: memoryDoc,
      ref: { kind: "memory" }
    }
  ];
  if (soulDoc !== undefined) {
    sources.push({
      source: "soul",
      location: "soul.md",
      text: soulDoc,
      ref: { kind: "soul" }
    });
  }
  const detected = detectConflicts(sources).find((conflict) => conflict.factKey === factKey);
  if (!detected) {
    throw new Error(`No ${factKey} conflict detected for the test documents.`);
  }
  return {
    ...kypConflict(),
    fact_key: detected.factKey,
    fact_label: detected.factLabel,
    kind: detected.kind,
    values: detected.values
  };
}

describe("knowledge-contradiction resolve", () => {
  it("rewrites identity, memory, and the flow, and skips the sent email", async () => {
    const { state, deps } = makeHarness();
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(result.ok).toBe(true);
    expect(result.confirmedValue).toBe("$200/week");
    expect(result.message).toBe(
      "Confirmed $200/week. 2 locations updated, 1 already-sent message left as history, 1 location had nothing left to rewrite."
    );
    expect(result.edits.map((e) => e.status)).toEqual([
      "rewritten",
      "rewritten",
      "skipped",
      "skipped"
    ]);
    expect(state.identityDoc).toContain("$200/week");
    expect(state.identityDoc).not.toContain("$100/week");
    expect(state.memoryDoc).toContain("$200/week");
    const step = (state.flowDef.steps as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    expect(step.body).toBe("Our weekly rate is $200/week.");
    // The flow step already says the confirmed value, so there is no
    // write to persist and no prior edit to undo later; the edit is
    // recorded as skipped, not rewritten.
    expect(deps.persistFlow).not.toHaveBeenCalled();
    expect(deps.markResolved).toHaveBeenCalledTimes(1);
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    expect(resolution.confirmedValue).toBe("$200/week");
    expect(resolution.confirmedBy).toBe(ACTOR);
    expect(resolution.edits).toHaveLength(4);
    expect(deps.scheduleVault).toHaveBeenCalledWith(BIZ);
  });

  it("accepts free text that matches none of the found values", async () => {
    const { state, deps } = makeHarness();
    const result = await resolveConflict(BIZ, "conflict-1", "$150/week", ACTOR, deps);
    expect(result.ok).toBe(true);
    expect(state.identityDoc).toContain("$150/week");
    expect(state.memoryDoc).toContain("$150/week");
    // The flow step really changes here, so the versioned save carries
    // the resolution edit source and the resolving owner.
    expect(deps.persistFlow).toHaveBeenCalledTimes(1);
    const flowCall = deps.persistFlow.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(flowCall.editSource).toBe("knowledge-contradiction-resolution");
    expect(flowCall.editActor).toBe(ACTOR);
  });

  it("rejects empty, long, multi-line, and dash values before touching anything", async () => {
    const { deps } = makeHarness();
    for (const bad of ["", "   ", "x".repeat(201), "two\nlines", "a—b", "a–b"]) {
      const result = await resolveConflict(BIZ, "conflict-1", bad, ACTOR, deps);
      expect(result.ok).toBe(false);
      expect(result.edits).toHaveLength(0);
    }
    expect(deps.markResolved).not.toHaveBeenCalled();
    // validateConfirmedValue is internal now: a valid value, even
    // padded with spaces, still resolves through resolveConflict,
    // and the stored value is trimmed.
    const trimmed = makeHarness();
    const ok = await resolveConflict(BIZ, "conflict-1", "  $200/week  ", ACTOR, trimmed.deps);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.confirmedValue).toBe("$200/week");
    expect(trimmed.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("reports a missing or already-resolved conflict without writing", async () => {
    const missing = makeHarness({ getConflict: vi.fn(async () => null) });
    expect((await resolveConflict(BIZ, "nope", "$200/week", ACTOR, missing.deps)).ok).toBe(false);
    expect(missing.deps.markResolved).not.toHaveBeenCalled();
    const resolvedRow = { ...kypConflict(), status: "resolved" as const };
    const already = makeHarness({ getConflict: vi.fn(async () => resolvedRow) });
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, already.deps);
    expect(result.ok).toBe(false);
    expect(result.message).toBe("That conflict was already resolved.");
  });

  it("leaves the conflict open when a location moved, rolls the partial edit back, and retries clean", async () => {
    const { state, deps } = makeHarness({
      fetchFlow: vi.fn(async () => ({
        id: FLOW_ID,
        business_id: BIZ,
        name: "KYP Leads",
        enabled: true,
        definition: { version: 1, trigger: { type: "manual" }, steps: [] },
        created_by: null,
        created_at: "2026-11-01T00:00:00Z",
        updated_at: "2026-11-01T00:00:00Z"
      }))
    });
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("stays open");
    expect(result.message).toContain("put back");
    expect(result.edits.map((e) => e.status)).toEqual([
      "rewritten",
      "rewritten",
      "failed",
      "skipped"
    ]);
    expect(deps.markResolved).not.toHaveBeenCalled();
    // The locations rewritten in this attempt were rolled back, so the
    // retry starts from the pre-confirm state and the vault never synced.
    expect(state.identityDoc).not.toContain("$200/week");
    expect(state.identityDoc).toContain("$100/week");
    expect(state.memoryDoc).toContain("$100/week");
    expect(deps.scheduleVault).not.toHaveBeenCalled();
    // With the flow step restored, the retry completes.
    vi.mocked(deps.fetchFlow).mockResolvedValue({
      id: FLOW_ID,
      business_id: BIZ,
      name: "KYP Leads",
      enabled: true,
      definition: state.flowDef,
      created_by: null,
      created_at: "2026-11-01T00:00:00Z",
      updated_at: "2026-11-01T00:00:00Z"
    } as unknown as AiFlowRow);
    const retried = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(retried.ok).toBe(true);
    expect(state.identityDoc).toContain("$200/week");
    expect(deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites a memory fact through the graph replace path", async () => {
    const factConflict: KnowledgeConflictRow = {
      ...kypConflict(),
      values: [
        {
          displayValue: "$100/week",
          displayValues: ["$100/week"],
          normalized: (100 * 52) / 12,
          locations: [
            {
              source: "memory_fact",
              location: "memory fact weekly_price",
              excerpt: "$100/week",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "weekly_price",
                subjectEntityId: "entity-1"
              }
            }
          ]
        },
        {
          displayValue: "$200/week",
          displayValues: ["$200/week"],
          normalized: (200 * 52) / 12,
          locations: [
            { source: "identity", location: "identity.md", excerpt: "$200/week", ref: { kind: "identity" } }
          ]
        }
      ]
    };
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Pricing", content: "Our weekly rate is $200/week." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "$100/week",
        object_entity_id: null
      }
    ];
    // The identity location already says $200/week, so its rewrite is a
    // no-op replace; the fact is the location under test.
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      subjectEntityId: "entity-1",
      retirePredicate: "weekly_price",
      predicate: "weekly_price",
      objectValue: "$200/week",
      confirmRemoval: true
    });
  });

  it("records memory facts that already hold the confirmed value as unchanged, with no undo entry", async () => {
    const factConflict: KnowledgeConflictRow = {
      ...kypConflict(),
      values: [
        {
          displayValue: "$200/week",
          displayValues: ["$200/week"],
          normalized: (200 * 52) / 12,
          locations: [
            {
              source: "memory_fact",
              location: "memory fact weekly_price",
              excerpt: "$100/week",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "weekly_price",
                subjectEntityId: "entity-1"
              }
            },
            {
              source: "memory_fact",
              location: "memory fact weekly_price",
              excerpt: "$100/week",
              ref: {
                kind: "memory_fact",
                factId: "fact-2",
                predicate: "weekly_price",
                subjectEntityId: "entity-2"
              }
            }
          ]
        },
        {
          displayValue: "$100/week",
          displayValues: ["$100/week"],
          normalized: (100 * 52) / 12,
          locations: [
            { source: "identity", location: "identity.md", excerpt: "$100/week", ref: { kind: "identity" } }
          ]
        }
      ]
    };
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Pricing", content: "Our weekly rate is $200/week." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "$200/week",
        object_entity_id: null
      },
      {
        id: "fact-2",
        business_id: BIZ,
        subject_entity_id: "entity-2",
        predicate: "weekly_price",
        object_value: "$200/week",
        object_entity_id: null
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    // Neither fact was rewritten: no graph replace call.
    expect(harness.deps.replaceFact).not.toHaveBeenCalled();
    // Both memory-fact edits are recorded as unchanged, not rewritten,
    // and carry no invented undo "before": before and after are the
    // confirmed value the facts already held.
    const factEdits = result.edits.filter((edit) => edit.ref.kind === "memory_fact");
    expect(factEdits).toHaveLength(2);
    for (const factEdit of factEdits) {
      expect(factEdit.status).toBe("unchanged");
      expect(factEdit.before).toBe("$200/week");
      expect(factEdit.after).toBe("$200/week");
    }
    expect(result.message).toBe(
      "Confirmed $200/week. 0 locations updated, 1 location had nothing left to rewrite, 2 locations already held the confirmed value."
    );
    // Undo has nothing to restore for them: the stored resolution holds
    // no rewritten edits, so reverting leaves the facts untouched.
    const resolution = harness.deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    expect(resolution.edits.filter((edit) => edit.status === "rewritten")).toHaveLength(0);
    const resolvedRow: KnowledgeConflictRow = {
      ...factConflict,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...harness.deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(true);
    expect(harness.deps.replaceFact).not.toHaveBeenCalled();
    expect(harness.deps.reopen).toHaveBeenCalledWith("conflict-1");
  });

  it("rewrites the stale memory fact even when another fact already holds the confirmed value", async () => {
    // Round 8 (lmSN): two facts share one subject and predicate. One
    // already holds the confirmed value; the other still holds the
    // stale value. The confirmed fact must not short-circuit the whole
    // location to unchanged: the stale fact is rewritten, and only then
    // is the conflict resolved. On the parent head the first location
    // returns unchanged and the dedupe skips the second, so the stale
    // fact stays live while the conflict is marked resolved.
    const factConflict: KnowledgeConflictRow = {
      ...kypConflict(),
      values: [
        {
          displayValue: "$100/week",
          displayValues: ["$100/week"],
          normalized: (100 * 52) / 12,
          locations: [
            {
              source: "memory_fact",
              location: "memory fact weekly_price",
              excerpt: "$100/week",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "weekly_price",
                subjectEntityId: "entity-1"
              }
            },
            {
              source: "memory_fact",
              location: "memory fact weekly_price",
              excerpt: "$100/week",
              ref: {
                kind: "memory_fact",
                factId: "fact-2",
                predicate: "weekly_price",
                subjectEntityId: "entity-1"
              }
            }
          ]
        },
        {
          displayValue: "$200/week",
          displayValues: ["$200/week"],
          normalized: (200 * 52) / 12,
          locations: [
            { source: "identity", location: "identity.md", excerpt: "$200/week", ref: { kind: "identity" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => factConflict) });
    harness.state.identityDoc = "## Pricing\nOur weekly rate is $200/week.";
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "$100/week",
        object_entity_id: null
      },
      {
        id: "fact-2",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "$200/week",
        object_entity_id: null
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    // The stale fact is rewritten; the graph replace retires every fact
    // for the predicate, so the second location is skipped by the dedupe.
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    expect(result.edits.map((edit) => edit.status)).toEqual(["rewritten", "skipped", "skipped"]);
    expect(result.edits[0]?.before).toBe("$100/week");
    expect(result.edits[0]?.after).toBe("$200/week");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("fails the confirm when a second fact still holds the old price in different words", async () => {
    // Bugbot bRBw: two memory facts share one subject and predicate.
    // The first fact already holds "$200/week" (excerpt gone). The
    // second still holds the old price as "100 dollars each week",
    // which does not contain the stored excerpt "$100/week". On the
    // parent head the first location returns unchanged, the
    // per-predicate dedupe skips the second, no fact replacement runs,
    // and the confirm still succeeds with the live fact untouched.
    const factConflict: KnowledgeConflictRow = {
      ...kypConflict(),
      values: [
        {
          displayValue: "$100/week",
          displayValues: ["$100/week"],
          normalized: (100 * 52) / 12,
          locations: [
            {
              source: "memory_fact",
              location: "memory fact weekly_price",
              excerpt: "$100/week",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "weekly_price",
                subjectEntityId: "entity-1"
              }
            },
            {
              source: "memory_fact",
              location: "memory fact weekly_price",
              excerpt: "$100/week",
              ref: {
                kind: "memory_fact",
                factId: "fact-2",
                predicate: "weekly_price",
                subjectEntityId: "entity-1"
              }
            }
          ]
        },
        {
          displayValue: "$200/week",
          displayValues: ["$200/week"],
          normalized: (200 * 52) / 12,
          locations: [
            { source: "identity", location: "identity.md", excerpt: "$200/week", ref: { kind: "identity" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => factConflict) });
    harness.state.identityDoc = "## Pricing\nOur weekly rate is $200/week.";
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "$200/week",
        object_entity_id: null
      },
      {
        id: "fact-2",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "100 dollars each week",
        object_entity_id: null
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps);
    // The confirm must not succeed while the live fact still holds the
    // old price: no fact replacement ran, and the conflict stays open.
    expect(result.ok).toBe(false);
    expect(harness.deps.replaceFact).not.toHaveBeenCalled();
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
    expect(result.message).toContain("Some locations could not be updated, so the conflict stays open.");
    const factEdits = result.edits.filter((edit) => edit.ref.kind === "memory_fact");
    expect(factEdits).toHaveLength(2);
    expect(factEdits[0]?.status).toBe("unchanged");
    expect(factEdits[1]?.status).toBe("failed");
    expect(result.edits.map((edit) => edit.status)).toEqual(["unchanged", "failed", "skipped"]);
  });

  it("rewrites every equivalent spelling, so a confirm plus re-sweep does not reopen", async () => {
    // Bugbot (round 35, c7BCNb1): $100/month and $1200/year in one source
    // collapsed to the first spelling, so the confirm rewrote only that
    // spelling and the other stayed live, reopening the conflict on the
    // next sweep. Both spellings are now facts with their own locations,
    // so the confirm rewrites each one and the re-sweep finds no
    // disagreement.
    const detected = detectConflicts([
      {
        source: "identity",
        location: "identity.md",
        text: "## Pricing\nOur monthly rate is $100/month, or $1200/year.",
        ref: { kind: "identity" }
      },
      {
        source: "memory",
        location: "memory.md",
        text: "Our monthly rate is $150/month.",
        ref: { kind: "memory" }
      }
    ]);
    expect(detected).toHaveLength(1);
    const found = detected[0] as NonNullable<(typeof detected)[number]>;
    expect(found.values).toHaveLength(2);
    expect(found.values[0]?.displayValues).toEqual(["$100/month", "$1200/year"]);
    const factConflict: KnowledgeConflictRow = {
      id: "conflict-1",
      business_id: BIZ,
      fact_key: found.factKey,
      fact_label: found.factLabel,
      kind: found.kind,
      values: found.values,
      status: "open",
      detected_at: "2026-11-20T15:00:00Z",
      resolved_at: null,
      resolved_by: null,
      resolution: null,
      alerted_at: "2026-11-20T15:05:00Z",
      created_at: "2026-11-20T15:00:00Z",
      updated_at: "2026-11-20T15:00:00Z"
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => factConflict) });
    harness.state.identityDoc = "## Pricing\nOur monthly rate is $100/month, or $1200/year.";
    harness.state.memoryDoc = "Our monthly rate is $150/month.";
    const result = await resolveConflict(BIZ, "conflict-1", "$150/month", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe(
      "## Pricing\nOur monthly rate is $150/month, or $150/month."
    );
    // Re-sweep: the rewritten sources no longer disagree.
    const reswept = detectConflicts([
      {
        source: "identity",
        location: "identity.md",
        text: harness.state.identityDoc,
        ref: { kind: "identity" }
      },
      {
        source: "memory",
        location: "memory.md",
        text: harness.state.memoryDoc,
        ref: { kind: "memory" }
      }
    ]);
    expect(reswept).toHaveLength(0);
  });

  it("rewrites only the stale excerpt inside a memory fact's object value", async () => {
    // Round 31 (lupe 4738218457): rewriteMemoryFactLocation matched
    // when the stale excerpt appeared in object_value or source_text,
    // then always called replaceFact with objectValue set to the bare
    // confirmed value, overwriting the whole value. On the parent head
    // the fact becomes "$150/week" instead of "weekly fee of $150/week".
    const factConflict: KnowledgeConflictRow = {
      ...kypConflict(),
      values: [
        {
          displayValue: "$100/week",
          displayValues: ["$100/week"],
          normalized: (100 * 52) / 12,
          locations: [
            {
              source: "memory_fact",
              location: "memory fact weekly_price",
              excerpt: "$100/week",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "weekly_price",
                subjectEntityId: "entity-1"
              }
            }
          ]
        },
        {
          displayValue: "$150/week",
          displayValues: ["$150/week"],
          normalized: (150 * 52) / 12,
          locations: [
            { source: "identity", location: "identity.md", excerpt: "$150/week", ref: { kind: "identity" } }
          ]
        }
      ]
    };
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Pricing", content: "Our weekly rate is $150/week." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "weekly fee of $100/week",
        object_entity_id: null,
        source_text: "Our weekly rate is $100/week."
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "$150/week", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      subjectEntityId: "entity-1",
      retirePredicate: "weekly_price",
      predicate: "weekly_price",
      objectValue: "weekly fee of $150/week",
      sourceText: "Our weekly rate is $150/week.",
      confirmRemoval: true
    });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.before).toBe("weekly fee of $100/week");
    expect(factEdit?.after).toBe("weekly fee of $150/week");
  });

  it("leaves the object value alone when the excerpt lives only in source_text", async () => {
    // Round 31 (lupe 4738218457): the same overwrite, the other way
    // round: the excerpt appears only in source_text and object_value
    // is "Premium", so only source_text is rewritten. On the parent
    // head the fact's object value becomes the bare "$150/week".
    const factConflict: KnowledgeConflictRow = {
      ...kypConflict(),
      values: [
        {
          displayValue: "$100/week",
          displayValues: ["$100/week"],
          normalized: (100 * 52) / 12,
          locations: [
            {
              source: "memory_fact",
              location: "memory fact weekly_price",
              excerpt: "$100/week",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "weekly_price",
                subjectEntityId: "entity-1"
              }
            }
          ]
        },
        {
          displayValue: "$150/week",
          displayValues: ["$150/week"],
          normalized: (150 * 52) / 12,
          locations: [
            { source: "identity", location: "identity.md", excerpt: "$150/week", ref: { kind: "identity" } }
          ]
        }
      ]
    };
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Pricing", content: "Our weekly rate is $150/week." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "Premium",
        object_entity_id: null,
        source_text: "The premium plan costs $100/week."
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "$150/week", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      subjectEntityId: "entity-1",
      retirePredicate: "weekly_price",
      predicate: "weekly_price",
      objectValue: "Premium",
      sourceText: "The premium plan costs $150/week.",
      confirmRemoval: true
    });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.before).toBe("Premium");
    expect(factEdit?.after).toBe("Premium");
  });

  /**
   * A phone conflict whose only live rewrite is a memory fact: the
   * identity location already says the confirmed number, so the memory
   * fact is the one spot the confirm touches.
   */
  function memoryFactPhoneConflict(): KnowledgeConflictRow {
    return {
      ...kypConflict(),
      fact_key: "phone",
      kind: "phone",
      values: [
        {
          displayValue: "480 555-0199",
          displayValues: ["480 555-0199"],
          normalized: 4805550199,
          locations: [
            {
              source: "memory_fact",
              location: "memory fact phone",
              excerpt: "480 555-0199",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "phone",
                subjectEntityId: "entity-1"
              }
            }
          ]
        },
        {
          displayValue: "602-555-0100",
          displayValues: ["602-555-0100"],
          normalized: 6025550100,
          locations: [
            { source: "identity", location: "identity.md", excerpt: "602-555-0100", ref: { kind: "identity" } }
          ]
        }
      ]
    };
  }

  /**
   * An hours conflict whose only live rewrite is a memory fact: the
   * identity location already says the confirmed hours.
   */
  function memoryFactHoursConflict(): KnowledgeConflictRow {
    return {
      ...kypConflict(),
      fact_key: "hours",
      kind: "hours",
      values: [
        {
          displayValue: "9am- 5pm",
          displayValues: ["9am- 5pm"],
          normalized: 540,
          rangeHigh: 1020,
          locations: [
            {
              source: "memory_fact",
              location: "memory fact hours",
              excerpt: "9am- 5pm",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "hours",
                subjectEntityId: "entity-1"
              }
            }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: 480,
          rangeHigh: 1080,
          locations: [
            { source: "identity", location: "identity.md", excerpt: "8am-6pm", ref: { kind: "identity" } }
          ]
        }
      ]
    };
  }

  it("rewrites a collapsed phone spelling in a memory fact's object value", async () => {
    // Round 39 (Bugbot, "Memory facts ignore collapsed spellings"):
    // extractFacts stores a collapsed excerpt, so a phone spelling
    // with extra spaces is missed by the exact includes in
    // rewriteMemoryFactLocation. On the parent head the location fails
    // with "The fact changed since detection" and the whole confirm
    // rolls back.
    const factConflict = memoryFactPhoneConflict();
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Contact", content: "Call 602-555-0100." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "phone",
        object_value: "Call 480  555-0199",
        object_entity_id: null
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "602-555-0100", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      subjectEntityId: "entity-1",
      retirePredicate: "phone",
      predicate: "phone",
      objectValue: "Call 602-555-0100",
      confirmRemoval: true
    });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.before).toBe("Call 480  555-0199");
    expect(factEdit?.after).toBe("Call 602-555-0100");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites a collapsed phone spelling that lives only in source_text", async () => {
    // Round 39: the same collapsed-spelling miss, the other way round:
    // the excerpt lives only in source_text with a line break inside
    // it, so the exact includes misses it and the object value must
    // stay "Office".
    const factConflict = memoryFactPhoneConflict();
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Contact", content: "Call 602-555-0100." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "phone",
        object_value: "Office",
        object_entity_id: null,
        source_text: "Call us at 480\n555-0199"
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "602-555-0100", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      subjectEntityId: "entity-1",
      retirePredicate: "phone",
      predicate: "phone",
      objectValue: "Office",
      sourceText: "Call us at 602-555-0100",
      confirmRemoval: true
    });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.before).toBe("Office");
    expect(factEdit?.after).toBe("Office");
    expect(factEdit?.sourceTextBefore).toBe("Call us at 480\n555-0199");
    expect(factEdit?.sourceTextAfter).toBe("Call us at 602-555-0100");
  });

  it("rewrites a phone number without corrupting a longer number that contains it as a prefix", async () => {
    // Bugbot bRBp: replaceStaleSpellings rewrote through a split/join
    // of the exact stale spelling, so "602-555-0100" also rewrote
    // inside "602-555-01001", and the leftover check then passed
    // because the longer number never matched the excerpt. Expected
    // spans counted on the raw document: the exact stale
    // "602-555-0100" is at 16-28, the longer "602-555-01001" at
    // 37-50. Only the complete span is rewritten.
    const phoneConflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "phone",
      kind: "phone",
      values: [
        {
          displayValue: "602-555-0100",
          displayValues: ["602-555-0100"],
          normalized: 6025550100,
          locations: [
            { source: "identity", location: "identity.md", excerpt: "602-555-0100", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "480-555-0199",
          displayValues: ["480-555-0199"],
          normalized: 4805550199,
          locations: [
            { source: "identity", location: "identity.md", excerpt: "480-555-0199", ref: { kind: "identity" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => phoneConflict) });
    harness.state.identityDoc = "## Contact\nCall 602-555-0100. Ticket 602-555-01001 is open.";
    const result = await resolveConflict(BIZ, "conflict-1", "480-555-0199", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe(
      "## Contact\nCall 480-555-0199. Ticket 602-555-01001 is open."
    );
  });

  it("rewrites an address without corrupting a longer address that contains it as a prefix", async () => {
    // Bugbot bRBp, the address form of the same split/join miss:
    // "100 Main St" also rewrote inside "100 Main Street", yielding
    // "200 Oak Avereet". Expected spans counted on the raw document:
    // "100 Main St" is at 17-28, "100 Main Street" at 37-52. Only the
    // complete span is rewritten.
    const addressConflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "address",
      kind: "address",
      values: [
        {
          displayValue: "100 Main St",
          displayValues: ["100 Main St"],
          normalized: "100 main st",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "100 Main St", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "200 Oak Ave",
          displayValues: ["200 Oak Ave"],
          normalized: "200 oak ave",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "200 Oak Ave", ref: { kind: "identity" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => addressConflict) });
    harness.state.identityDoc = "## Contact\nMail: 100 Main St. Depot: 100 Main Street.";
    const result = await resolveConflict(BIZ, "conflict-1", "200 Oak Ave", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe(
      "## Contact\nMail: 200 Oak Ave. Depot: 100 Main Street."
    );
  });

  it("rewrites a collapsed hours spelling in a memory fact's object value", async () => {
    // Round 39: the hours form of the same miss: "9am-  5pm" with a
    // double space collapses to the stored excerpt "9am- 5pm", so the
    // exact replace misses it.
    const factConflict = memoryFactHoursConflict();
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Hours", content: "Hours 8am-6pm." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "hours",
        object_value: "Open 9am-  5pm",
        object_entity_id: null
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      subjectEntityId: "entity-1",
      retirePredicate: "hours",
      predicate: "hours",
      objectValue: "Open 8am-6pm",
      confirmRemoval: true
    });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.before).toBe("Open 9am-  5pm");
    expect(factEdit?.after).toBe("Open 8am-6pm");
  });

  it("still rewrites a single-spaced phone spelling in a memory fact", async () => {
    // Round 39 control: with single spaces the raw spelling is the
    // excerpt, so exact-match behavior is unchanged.
    const factConflict = memoryFactPhoneConflict();
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Contact", content: "Call 602-555-0100." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "phone",
        object_value: "Call 480 555-0199",
        object_entity_id: null
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "602-555-0100", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({ objectValue: "Call 602-555-0100" });
  });

  it("restores the original object value on undo of a collapsed-spelling memory fact rewrite", async () => {
    // Round 39: undo must restore the original object value, double
    // space and all, not the collapsed excerpt.
    const factConflict = memoryFactPhoneConflict();
    const facts: Array<Record<string, unknown>> = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "phone",
        object_value: "Call 480  555-0199",
        object_entity_id: null
      }
    ];
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Contact", content: "Call 602-555-0100." }],
        total_chars: 30
      })),
      replaceFact: movingReplaceFact(facts)
    });
    harness.state.facts = facts;
    const result = await resolveConflict(BIZ, "conflict-1", "602-555-0100", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(facts[0]?.object_value).toBe("Call 602-555-0100");
    const resolution = harness.deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const resolvedRow: KnowledgeConflictRow = {
      ...factConflict,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...harness.deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(2);
    const undoCall = harness.deps.replaceFact.mock.calls[1] as unknown[];
    expect(undoCall[1]).toMatchObject({ objectValue: "Call 480  555-0199" });
    expect(facts[0]?.object_value).toBe("Call 480  555-0199");
  });

  it("restores the original source text on undo of a collapsed-spelling source_text-only memory fact rewrite", async () => {
    // Round 39: undo must restore the original source text, line
    // break and all, and leave the object value alone.
    const factConflict = memoryFactPhoneConflict();
    const facts: Array<Record<string, unknown>> = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "phone",
        object_value: "Office",
        object_entity_id: null,
        source_text: "Call us at 480\n555-0199"
      }
    ];
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Contact", content: "Call 602-555-0100." }],
        total_chars: 30
      })),
      replaceFact: movingReplaceFact(facts)
    });
    harness.state.facts = facts;
    const result = await resolveConflict(BIZ, "conflict-1", "602-555-0100", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(facts[0]?.source_text).toBe("Call us at 602-555-0100");
    const resolution = harness.deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const resolvedRow: KnowledgeConflictRow = {
      ...factConflict,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...harness.deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(2);
    const undoCall = harness.deps.replaceFact.mock.calls[1] as unknown[];
    expect(undoCall[1]).toMatchObject({
      objectValue: "Office",
      sourceText: "Call us at 480\n555-0199"
    });
    expect(facts[0]?.object_value).toBe("Office");
    expect(facts[0]?.source_text).toBe("Call us at 480\n555-0199");
  });

  /**
   * A weekday-hours conflict whose only live rewrite is a memory
   * fact: the identity location already says the confirmed weekday
   * hours, so the memory fact is the one spot the confirm touches.
   */
  function memoryFactWeekdayHoursConflict(): KnowledgeConflictRow {
    return {
      ...kypConflict(),
      fact_key: "hours:weekday",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            {
              source: "memory_fact",
              location: "memory fact hours",
              excerpt: "9am-5pm",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "hours",
                subjectEntityId: "entity-1"
              }
            }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "8am-6pm", ref: { kind: "identity" } }
          ]
        }
      ]
    };
  }

  /**
   * A plain hours conflict whose only live rewrite is a memory fact:
   * the identity location already says the confirmed hours, so the
   * memory fact is the one spot the confirm touches. Bugbot PBBg.
   */
  function memoryFactPlainHoursConflict(): KnowledgeConflictRow {
    return {
      ...kypConflict(),
      fact_key: "hours",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            {
              source: "memory_fact",
              location: "memory fact hours",
              excerpt: "9am-5pm",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "hours",
                subjectEntityId: "entity-1"
              }
            }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "8am-6pm", ref: { kind: "identity" } }
          ]
        }
      ]
    };
  }

  /**
   * A Saturday-qualified hours conflict whose only live rewrite is a
   * memory fact. Bugbot PBBg control: the day-qualified path already
   * rewrites only the Saturday range.
   */
  function memoryFactSaturdayHoursConflict(): KnowledgeConflictRow {
    return {
      ...kypConflict(),
      fact_key: "hours:saturday",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            {
              source: "memory_fact",
              location: "memory fact hours",
              excerpt: "9am-5pm",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "hours",
                subjectEntityId: "entity-1"
              }
            }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "8am-6pm", ref: { kind: "identity" } }
          ]
        }
      ]
    };
  }

  /**
   * An address conflict whose only live rewrite is a memory fact:
   * the identity location already says the confirmed address, so
   * the memory fact is the one spot the confirm touches.
   */
  function memoryFactAddressConflict(): KnowledgeConflictRow {
    return {
      ...kypConflict(),
      fact_key: "address",
      kind: "address",
      values: [
        {
          displayValue: "100 Main St",
          displayValues: ["100 Main St"],
          normalized: "100 main st",
          locations: [
            {
              source: "memory_fact",
              location: "memory fact address",
              excerpt: "100 Main St",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "address",
                subjectEntityId: "entity-1"
              }
            }
          ]
        },
        {
          displayValue: "200 Oak Ave",
          displayValues: ["200 Oak Ave"],
          normalized: "200 oak ave",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "200 Oak Ave", ref: { kind: "identity" } }
          ]
        }
      ]
    };
  }

  it("rewrites only the weekday range in a memory fact that states Saturday first", async () => {
    // Bugbot K-eu ("Memory facts skip day-aware rewrite"): the
    // memory-fact path calls rewriteMemoryFactLocation without the
    // day qualifier and always splices the first collapsed excerpt.
    // The Saturday range is rewritten and the weekday stale copy
    // stays live. On the parent head the object value becomes
    // "Saturday 8am-6pm, weekdays 9am-5pm".
    const factConflict = memoryFactWeekdayHoursConflict();
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Hours", content: "Weekdays 8am-6pm." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "hours",
        object_value: "Saturday 9am-5pm, weekdays 9am-5pm",
        object_entity_id: null,
        source_text: "Saturday 9am-5pm, weekdays 9am-5pm"
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      subjectEntityId: "entity-1",
      retirePredicate: "hours",
      predicate: "hours",
      objectValue: "Saturday 9am-5pm, weekdays 8am-6pm",
      sourceText: "Saturday 9am-5pm, weekdays 8am-6pm",
      confirmRemoval: true
    });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.before).toBe("Saturday 9am-5pm, weekdays 9am-5pm");
    expect(factEdit?.after).toBe("Saturday 9am-5pm, weekdays 8am-6pm");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the weekday range when the weekday range comes first", async () => {
    // K-eu control: the weekday-first string must rewrite only the
    // weekday range and leave Saturday alone. On the parent head
    // this passes by accident, because the first collapsed excerpt
    // is the weekday one; it stays as a regression guard.
    const factConflict = memoryFactWeekdayHoursConflict();
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Hours", content: "Weekdays 8am-6pm." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "hours",
        object_value: "Weekdays 9am-5pm, Saturday 9am-5pm",
        object_entity_id: null,
        source_text: "Weekdays 9am-5pm, Saturday 9am-5pm"
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      objectValue: "Weekdays 8am-6pm, Saturday 9am-5pm",
      sourceText: "Weekdays 8am-6pm, Saturday 9am-5pm"
    });
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("fails closed when the weekday hours live in two sentences and cannot be pinned down", async () => {
    // K-eu / K-e0: the object value states the weekday hours in two
    // sentences, so the day-aware rewrite cannot pin the day to one
    // sentence and leaves the value alone. The stale weekday copy
    // remains, so the confirm fails closed instead of marking the
    // conflict resolved with the stale value still live.
    const factConflict = memoryFactWeekdayHoursConflict();
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Hours", content: "Weekdays 8am-6pm." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "hours",
        object_value: "Weekdays 9am-5pm. Weekdays 9am-5pm.",
        object_entity_id: null,
        source_text: "Weekdays 9am-5pm. Weekdays 9am-5pm."
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(harness.deps.replaceFact).not.toHaveBeenCalled();
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
    expect(harness.state.facts[0]?.object_value).toBe("Weekdays 9am-5pm. Weekdays 9am-5pm.");
    expect(harness.state.facts[0]?.source_text).toBe("Weekdays 9am-5pm. Weekdays 9am-5pm.");
  });

  it("leaves a Saturday-only source text alone while rewriting the weekday object value", async () => {
    // K-eu: the object value states both days, so the weekday range
    // is rewritten, but the source text states only Saturday hours.
    // The day-aware rewrite cannot target it, so it is left alone
    // rather than canned or rewritten, and the Saturday spelling is
    // not a stale weekday copy, so the confirm still succeeds.
    const factConflict = memoryFactWeekdayHoursConflict();
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Hours", content: "Weekdays 8am-6pm." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "hours",
        object_value: "Saturday 9am-5pm, weekdays 9am-5pm",
        object_entity_id: null,
        source_text: "Saturday 9am-5pm"
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      objectValue: "Saturday 9am-5pm, weekdays 8am-6pm",
      sourceText: "Saturday 9am-5pm"
    });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.sourceTextBefore).toBe("Saturday 9am-5pm");
    expect(factEdit?.sourceTextAfter).toBe("Saturday 9am-5pm");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the undayed copy in a memory fact when a Saturday copy shares the range", async () => {
    // Bugbot PBBg ("Plain hours rewrite clobbers day ranges"): a
    // plain hours confirm (fact_key "hours", no day) rewrites every
    // copy of the range, including day-tied ones. On the parent head
    // the object value becomes "Open 8am-6pm. Saturday 8am-6pm."
    // and the conflict is marked resolved.
    const factConflict = memoryFactPlainHoursConflict();
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Hours", content: "Open 8am-6pm." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "hours",
        object_value: "Open 9am-5pm. Saturday 9am-5pm.",
        object_entity_id: null,
        source_text: "Open 9am-5pm. Saturday 9am-5pm."
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      objectValue: "Open 8am-6pm. Saturday 9am-5pm.",
      sourceText: "Open 8am-6pm. Saturday 9am-5pm."
    });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.before).toBe("Open 9am-5pm. Saturday 9am-5pm.");
    expect(factEdit?.after).toBe("Open 8am-6pm. Saturday 9am-5pm.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the undayed copy in a memory fact when a Weekdays copy shares the range", async () => {
    // Bugbot PBBg: the same clobber with a weekday-tied copy. On
    // the parent head the object value becomes
    // "Open 8am-6pm. Weekdays 8am-6pm." and is marked resolved.
    const factConflict = memoryFactPlainHoursConflict();
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Hours", content: "Open 8am-6pm." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "hours",
        object_value: "Open 9am-5pm. Weekdays 9am-5pm.",
        object_entity_id: null,
        source_text: "Open 9am-5pm. Weekdays 9am-5pm."
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      objectValue: "Open 8am-6pm. Weekdays 9am-5pm.",
      sourceText: "Open 8am-6pm. Weekdays 9am-5pm."
    });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.before).toBe("Open 9am-5pm. Weekdays 9am-5pm.");
    expect(factEdit?.after).toBe("Open 8am-6pm. Weekdays 9am-5pm.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the Saturday range for a Saturday-qualified memory fact", async () => {
    // Bugbot PBBg control: the same raw text as the plain case, but
    // fact_key hours:saturday, so the day-qualified path rewrites
    // only the Saturday range. This already holds; it stays as a
    // regression guard.
    const factConflict = memoryFactSaturdayHoursConflict();
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Hours", content: "Open 8am-6pm." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "hours",
        object_value: "Open 9am-5pm. Saturday 9am-5pm.",
        object_entity_id: null,
        source_text: "Open 9am-5pm. Saturday 9am-5pm."
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      objectValue: "Open 9am-5pm. Saturday 8am-6pm.",
      sourceText: "Open 9am-5pm. Saturday 8am-6pm."
    });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.before).toBe("Open 9am-5pm. Saturday 9am-5pm.");
    expect(factEdit?.after).toBe("Open 9am-5pm. Saturday 8am-6pm.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites a lone undayed range in a memory fact", async () => {
    // Bugbot PBBg control: a plain hours fact with only the undayed
    // copy rewrites as before. This already holds; it stays as a
    // regression guard.
    const factConflict = memoryFactPlainHoursConflict();
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Hours", content: "Open 8am-6pm." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "hours",
        object_value: "Open 9am-5pm.",
        object_entity_id: null,
        source_text: "Open 9am-5pm."
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      objectValue: "Open 8am-6pm.",
      sourceText: "Open 8am-6pm."
    });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.before).toBe("Open 9am-5pm.");
    expect(factEdit?.after).toBe("Open 8am-6pm.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the undayed copy in a memory fact when a holidays range shares the excerpt", async () => {
    // Bugbot PBBg: a skipped range (holidays) shares the excerpt, so
    // it must stay exactly as written while the plain hours rewrite.
    // On the parent head the object value becomes
    // "Open 8am-6pm, holidays 8am-6pm." and is marked resolved.
    const factConflict = memoryFactPlainHoursConflict();
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Hours", content: "Open 8am-6pm." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "hours",
        object_value: "Open 9am-5pm, holidays 9am-5pm.",
        object_entity_id: null,
        source_text: "Open 9am-5pm, holidays 9am-5pm."
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      objectValue: "Open 8am-6pm, holidays 9am-5pm.",
      sourceText: "Open 8am-6pm, holidays 9am-5pm."
    });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.before).toBe("Open 9am-5pm, holidays 9am-5pm.");
    expect(factEdit?.after).toBe("Open 8am-6pm, holidays 9am-5pm.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("confirms a longer hours spelling when a holidays range shares the excerpt", async () => {
    // Bugbot (round 31): after the memory-fact hours rewrite, the
    // leftover check still classifies the new field against the
    // pre-rewrite combined document, so the longer confirmed
    // spelling shifts the holidays copy onto the wrong span and the
    // confirm is rejected even though the plain-hours copy was
    // already replaced. The leftover check must rebuild its context
    // from the rewritten text. On the parent head the confirm fails
    // and nothing is written.
    const factConflict = memoryFactPlainHoursConflict();
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Hours", content: "Open 9:00 AM to 5:00 PM." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "hours",
        object_value: "Open 9am-5pm, holidays 9am-5pm.",
        object_entity_id: null,
        source_text: "Open 9am-5pm, holidays 9am-5pm."
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "9:00 AM to 5:00 PM", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      objectValue: "Open 9:00 AM to 5:00 PM, holidays 9am-5pm.",
      sourceText: "Open 9:00 AM to 5:00 PM, holidays 9am-5pm."
    });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.before).toBe("Open 9am-5pm, holidays 9am-5pm.");
    expect(factEdit?.after).toBe("Open 9:00 AM to 5:00 PM, holidays 9am-5pm.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("leaves a Saturday-only source text alone while rewriting the plain object value", async () => {
    // Bugbot PBBg: the object value states the plain hours, so it is
    // rewritten, but the source text states only Saturday hours. The
    // plain-hours rewrite cannot target it, so it is left alone
    // rather than canned or rewritten, and the Saturday spelling is
    // not a stale plain-hours copy, so the confirm still succeeds.
    const factConflict = memoryFactPlainHoursConflict();
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Hours", content: "Open 8am-6pm." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "hours",
        object_value: "Open 9am-5pm.",
        object_entity_id: null,
        source_text: "Saturday 9am-5pm."
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      objectValue: "Open 8am-6pm.",
      sourceText: "Saturday 9am-5pm."
    });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.sourceTextBefore).toBe("Saturday 9am-5pm.");
    expect(factEdit?.sourceTextAfter).toBe("Saturday 9am-5pm.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("fails a plain hours memory fact whose excerpt only names a day", async () => {
    // Bugbot PBBg: the fact's object value states the range only for
    // Saturday, so there is no plain-hours occurrence to rewrite. The
    // location fails and the conflict stays open instead of rewriting
    // Saturday's hours as plain hours.
    const factConflict = memoryFactPlainHoursConflict();
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Hours", content: "Open 8am-6pm." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "hours",
        object_value: "Saturday 9am-5pm.",
        object_entity_id: null,
        source_text: "Saturday 9am-5pm."
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(harness.deps.replaceFact).not.toHaveBeenCalled();
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
    expect(harness.state.facts[0]?.object_value).toBe("Saturday 9am-5pm.");
    expect(harness.state.facts[0]?.source_text).toBe("Saturday 9am-5pm.");
  });

  /**
   * A bare-price conflict whose only live rewrite is a memory fact:
   * the identity location already says the confirmed price, so the
   * memory fact is the one spot the confirm touches. Lupe R2ZK.
   */
  function memoryFactBarePriceConflict(): KnowledgeConflictRow {
    return {
      ...kypConflict(),
      fact_key: "price:amount",
      kind: "price",
      values: [
        {
          displayValue: "$100",
          displayValues: ["$100"],
          normalized: 100,
          locations: [
            {
              source: "memory_fact",
              location: "memory fact price",
              excerpt: "$100",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "price",
                subjectEntityId: "entity-1"
              }
            }
          ]
        },
        {
          displayValue: "$150",
          displayValues: ["$150"],
          normalized: 150,
          locations: [
            { source: "identity", location: "identity.md", excerpt: "$150", ref: { kind: "identity" } }
          ]
        }
      ]
    };
  }

  it("fails a memory fact price confirm whose excerpt sits inside a range", async () => {
    // Lupe R2ZK ("memory-fact price rewrite corrupts ranges and
    // decimals"): a price confirm replaces the money excerpt as a
    // raw substring, so "$100/week" inside "$50-$100/week" becomes
    // "$150/week" and the range is corrupted. On the parent head
    // the object value becomes "Weekly fee of $50-$150/week." and
    // the conflict is marked resolved.
    const factConflict = memoryFactPriceConflict();
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Pricing", content: "Our weekly rate is $150/week." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "Weekly fee of $50-$100/week.",
        object_entity_id: null,
        source_text: "Weekly fee of $50-$100/week."
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "$150/week", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(harness.deps.replaceFact).not.toHaveBeenCalled();
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
    expect(harness.state.facts[0]?.object_value).toBe("Weekly fee of $50-$100/week.");
    expect(harness.state.facts[0]?.source_text).toBe("Weekly fee of $50-$100/week.");
  });

  it("fails a memory fact price confirm whose excerpt sits inside a decimal amount", async () => {
    // Lupe R2ZK: "$100" inside "$100.50" becomes "$150.50" on the
    // parent head, and the conflict is marked resolved.
    const factConflict = memoryFactBarePriceConflict();
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Pricing", content: "The price is $150." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "price",
        object_value: "The price is $100.50.",
        object_entity_id: null,
        source_text: "The price is $100.50."
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "$150", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(harness.deps.replaceFact).not.toHaveBeenCalled();
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
    expect(harness.state.facts[0]?.object_value).toBe("The price is $100.50.");
    expect(harness.state.facts[0]?.source_text).toBe("The price is $100.50.");
  });

  it("fails a memory fact price confirm whose excerpt sits inside a thousands-separated amount", async () => {
    // Lupe R2ZK: "$100" inside "$100,000" becomes "$150,000" on the
    // parent head, and the conflict is marked resolved.
    const factConflict = memoryFactBarePriceConflict();
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Pricing", content: "The price is $150." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "price",
        object_value: "Budget is $100,000.",
        object_entity_id: null,
        source_text: "Budget is $100,000."
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "$150", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(harness.deps.replaceFact).not.toHaveBeenCalled();
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
    expect(harness.state.facts[0]?.object_value).toBe("Budget is $100,000.");
    expect(harness.state.facts[0]?.source_text).toBe("Budget is $100,000.");
  });

  it("rewrites an exact price excerpt standing alone in a memory fact", async () => {
    // Lupe R2ZK control: a price excerpt standing alone still
    // rewrites to the confirmed value. This already holds; it stays
    // as a regression guard.
    const factConflict = memoryFactPriceConflict();
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Pricing", content: "Our weekly rate is $150/week." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "The weekly fee is $100/week.",
        object_entity_id: null,
        source_text: "The weekly fee is $100/week."
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "$150/week", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      objectValue: "The weekly fee is $150/week.",
      sourceText: "The weekly fee is $150/week."
    });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.before).toBe("The weekly fee is $100/week.");
    expect(factEdit?.after).toBe("The weekly fee is $150/week.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("leaves a range-only source text alone while rewriting the exact object value", async () => {
    // Lupe R2ZK: the object value states the exact price, so it is
    // rewritten, but the source text states only a range containing
    // the stale digits. The exact-money rewrite cannot target it, so
    // it is left alone rather than canned or rewritten, and the range
    // is not a stale exact spelling, so the confirm still succeeds.
    const factConflict = memoryFactPriceConflict();
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Pricing", content: "Our weekly rate is $150/week." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "The weekly fee is $100/week.",
        object_entity_id: null,
        source_text: "Weekly fee of $50-$100/week."
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "$150/week", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      objectValue: "The weekly fee is $150/week.",
      sourceText: "Weekly fee of $50-$100/week."
    });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.sourceTextBefore).toBe("Weekly fee of $50-$100/week.");
    expect(factEdit?.sourceTextAfter).toBe("Weekly fee of $50-$100/week.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  /**
   * A policy:cancellation conflict whose only live rewrite is a
   * memory fact. The stale sentence merely contains a day-tied time
   * range; the confirmed sentence is a policy claim. Bugbot R8VE.
   * The caller sets the stale sentence (with or without its trailing
   * period) and the confirmed sentence; the stored excerpt is the
   * sentence without its trailing period, as extraction stores it.
   */
  function memoryFactPolicyCancellationConflict(
    staleSentence: string,
    confirmedSentence: string
  ): KnowledgeConflictRow {
    const excerpt = staleSentence.replace(/\.$/, "");
    return {
      ...kypConflict(),
      fact_key: "policy:cancellation",
      fact_label: "cancellation policy",
      kind: "policy",
      values: [
        {
          displayValue: staleSentence,
          displayValues: [staleSentence],
          normalized: staleSentence,
          locations: [
            {
              source: "memory_fact",
              location: "memory fact cancellation_policy",
              excerpt,
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "cancellation_policy",
                subjectEntityId: "entity-1"
              }
            }
          ]
        },
        {
          displayValue: confirmedSentence,
          displayValues: [confirmedSentence],
          normalized: confirmedSentence,
          locations: [
            {
              source: "identity",
              location: "identity.md",
              excerpt: confirmedSentence,
              ref: { kind: "identity" }
            }
          ]
        }
      ]
    };
  }

  it("rewrites a policy memory fact whose excerpt merely contains a day-tied time range", async () => {
    // Bugbot R8VE ("hours rewrite misfires on mixed excerpts"): the
    // memory-fact path gates hours rewrite and stale checks on a fact
    // re-extracted from the stored excerpt, so a policy sentence that
    // merely contains a Saturday range is treated as hours. The
    // day-tied check then says it is not stale, and confirm fails
    // closed with "The fact changed since detection". On the parent
    // head the conflict stays open and nothing is rewritten.
    const factConflict = memoryFactPolicyCancellationConflict(
      "Cancellations are accepted Saturday 9am-5pm.",
      "Cancellations are accepted anytime."
    );
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Policies", content: "Cancellations are accepted anytime." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "cancellation_policy",
        object_value: "Cancellations are accepted Saturday 9am-5pm.",
        object_entity_id: null,
        source_text: "Cancellations are accepted Saturday 9am-5pm."
      }
    ];
    const result = await resolveConflict(
      BIZ,
      "conflict-1",
      "Cancellations are accepted anytime.",
      ACTOR,
      harness.deps
    );
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      objectValue: "Cancellations are accepted anytime.",
      sourceText: "Cancellations are accepted anytime."
    });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.before).toBe("Cancellations are accepted Saturday 9am-5pm.");
    expect(factEdit?.after).toBe("Cancellations are accepted anytime.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites a policy memory fact whose sentence holds no time range", async () => {
    // Bugbot R8VE control: the same policy confirm on a sentence with
    // no day-tied range already rewrites cleanly. This stays as a
    // regression guard.
    const factConflict = memoryFactPolicyCancellationConflict(
      "Cancellations are accepted within 24 hours.",
      "Cancellations are accepted anytime."
    );
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Policies", content: "Cancellations are accepted anytime." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "cancellation_policy",
        object_value: "Cancellations are accepted within 24 hours.",
        object_entity_id: null,
        source_text: "Cancellations are accepted within 24 hours."
      }
    ];
    const result = await resolveConflict(
      BIZ,
      "conflict-1",
      "Cancellations are accepted anytime.",
      ACTOR,
      harness.deps
    );
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      objectValue: "Cancellations are accepted anytime.",
      sourceText: "Cancellations are accepted anytime."
    });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.before).toBe("Cancellations are accepted within 24 hours.");
    expect(factEdit?.after).toBe("Cancellations are accepted anytime.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("keeps the stored period when the confirmed sentence has none", async () => {
    // Bugbot R8VE terminator branch: the stored excerpt drops the
    // sentence's trailing period, so a confirmed sentence without one
    // must keep the stored period instead of doubling or dropping it.
    // The excerpt still re-extracts as hours on the parent head, so
    // this also fails closed there.
    const factConflict = memoryFactPolicyCancellationConflict(
      "Cancellations are accepted Saturday 9am-5pm.",
      "Cancellations are accepted anytime"
    );
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Policies", content: "Cancellations are accepted anytime" }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "cancellation_policy",
        object_value: "Cancellations are accepted Saturday 9am-5pm.",
        object_entity_id: null,
        source_text: "Cancellations are accepted Saturday 9am-5pm."
      }
    ];
    const result = await resolveConflict(
      BIZ,
      "conflict-1",
      "Cancellations are accepted anytime",
      ACTOR,
      harness.deps
    );
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      objectValue: "Cancellations are accepted anytime.",
      sourceText: "Cancellations are accepted anytime."
    });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.after).toBe("Cancellations are accepted anytime.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites a policy memory fact whose stored sentence has no trailing period", async () => {
    // Bugbot R8VE terminator branch: the stored sentence ends at the
    // excerpt, so there is no source terminator to collapse and the
    // confirmed sentence supplies the only period. The excerpt still
    // re-extracts as hours on the parent head, so this also fails
    // closed there.
    const factConflict = memoryFactPolicyCancellationConflict(
      "Cancellations are accepted Saturday 9am-5pm",
      "Cancellations are accepted anytime."
    );
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Policies", content: "Cancellations are accepted anytime." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "cancellation_policy",
        object_value: "Cancellations are accepted Saturday 9am-5pm",
        object_entity_id: null,
        source_text: "Cancellations are accepted Saturday 9am-5pm"
      }
    ];
    const result = await resolveConflict(
      BIZ,
      "conflict-1",
      "Cancellations are accepted anytime.",
      ACTOR,
      harness.deps
    );
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      objectValue: "Cancellations are accepted anytime.",
      sourceText: "Cancellations are accepted anytime."
    });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.after).toBe("Cancellations are accepted anytime.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("leaves an amenity range alone while rewriting the main hours in the other field", async () => {
    // Bugbot R8VQ ("memory-fact hours miss amenity context"):
    // detection scans object_value plus source_text as one document,
    // so the pool range is skipped when the main hours live in the
    // other field, but the memory-fact rewrite classifies each field
    // alone and treats the amenity copy as plain hours. On the
    // parent head confirm marks the conflict resolved and writes
    // object_value "Pool 8am-6pm."
    const factConflict = memoryFactPlainHoursConflict();
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Hours", content: "Open 8am-6pm." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      // An entity-linked row holding the same stale values is never
      // the row to rewrite: the match skips it and rewrites the
      // plain fact below instead.
      {
        id: "fact-0",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "hours",
        object_value: "Pool 9am-5pm.",
        object_entity_id: "entity-2",
        source_text: "Open 9am-5pm."
      },
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "hours",
        object_value: "Pool 9am-5pm.",
        object_entity_id: null,
        source_text: "Open 9am-5pm."
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      objectValue: "Pool 9am-5pm.",
      sourceText: "Open 8am-6pm."
    });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.before).toBe("Pool 9am-5pm.");
    expect(factEdit?.after).toBe("Pool 9am-5pm.");
    expect(factEdit?.sourceTextBefore).toBe("Open 9am-5pm.");
    expect(factEdit?.sourceTextAfter).toBe("Open 8am-6pm.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("leaves a source sentence alone when it does not hold the stale excerpt", async () => {
    // Bugbot XOJQ ("Confirm wipes unrelated fact source"): the
    // source_text is an unrelated sentence that does not hold the
    // stale excerpt, so confirm replaces it with the canned
    // "Owner-confirmed value: 8am-6pm." line and discards the
    // original sentence, then marks the conflict resolved. The
    // object value rewrites as before; only the unrelated source
    // sentence must survive.
    const factConflict = memoryFactPlainHoursConflict();
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Hours", content: "Open 8am-6pm." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "hours",
        object_value: "Open 9am-5pm.",
        object_entity_id: null,
        source_text: "Captured from the listing page on Nov 12."
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      objectValue: "Open 8am-6pm.",
      sourceText: "Captured from the listing page on Nov 12."
    });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.before).toBe("Open 9am-5pm.");
    expect(factEdit?.after).toBe("Open 8am-6pm.");
    expect(factEdit?.sourceTextBefore).toBe("Captured from the listing page on Nov 12.");
    expect(factEdit?.sourceTextAfter).toBe("Captured from the listing page on Nov 12.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites plain hours standing alone in a memory fact", async () => {
    // Bugbot R8VQ control: a plain hours excerpt standing alone still
    // rewrites to the confirmed value. This already holds; it stays
    // as a regression guard.
    const factConflict = memoryFactPlainHoursConflict();
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Hours", content: "Open 8am-6pm." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "hours",
        object_value: "Open 9am-5pm.",
        object_entity_id: null,
        source_text: "Open 9am-5pm."
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      objectValue: "Open 8am-6pm.",
      sourceText: "Open 8am-6pm."
    });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.before).toBe("Open 9am-5pm.");
    expect(factEdit?.after).toBe("Open 8am-6pm.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites both copies of a stale phone in a memory fact", async () => {
    // Bugbot K-e0 ("Memory fact rewrite leaves stale copies"):
    // replaceFirstCollapsedExcerpt rewrites only the first raw
    // spelling and there is no leftover stale-copy check. On the
    // parent head the object value becomes
    // "Call 602-555-0100 or 480 555-0199" and the second stale copy
    // stays live while the conflict is marked resolved.
    const factConflict = memoryFactPhoneConflict();
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Contact", content: "Call 602-555-0100." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "phone",
        object_value: "Call 480 555-0199 or 480 555-0199",
        object_entity_id: null,
        source_text: "Call 480 555-0199 or 480 555-0199"
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "602-555-0100", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      objectValue: "Call 602-555-0100 or 602-555-0100",
      sourceText: "Call 602-555-0100 or 602-555-0100"
    });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.before).toBe("Call 480 555-0199 or 480 555-0199");
    expect(factEdit?.after).toBe("Call 602-555-0100 or 602-555-0100");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("leaves a longer address alone when the excerpt is a prefix of it", async () => {
    // Bugbot K-e9 ("Excerpt replace clips longer tokens"):
    // collapsedExcerptSpans has no token boundary, so the excerpt
    // "100 Main St" matches as a prefix of "100 Main Street" and
    // the rewrite splices the confirmed address into the longer
    // token. On the parent head the confirm succeeds and the object
    // value becomes the garbled "Visit 200 Oak Avereet.".
    const factConflict = memoryFactAddressConflict();
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Contact", content: "Visit 200 Oak Ave." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "address",
        object_value: "Visit 100 Main Street.",
        object_entity_id: null,
        source_text: "Visit 100 Main Street."
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "200 Oak Ave", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(harness.deps.replaceFact).not.toHaveBeenCalled();
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
    expect(harness.state.facts[0]?.object_value).toBe("Visit 100 Main Street.");
    expect(harness.state.facts[0]?.source_text).toBe("Visit 100 Main Street.");
  });

  it("still rewrites an exact address spelling in a memory fact", async () => {
    // K-e9 control: the exact excerpt "100 Main St" still rewrites
    // to the confirmed address; only the longer-token prefix is
    // left alone.
    const factConflict = memoryFactAddressConflict();
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Contact", content: "Visit 200 Oak Ave." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "address",
        object_value: "Visit 100 Main St.",
        object_entity_id: null,
        source_text: "Visit 100 Main St."
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "200 Oak Ave", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      objectValue: "Visit 200 Oak Ave.",
      sourceText: "Visit 200 Oak Ave."
    });
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites a parenthesized phone in a memory fact without leaving a stray paren", async () => {
    // lupe O7wh ("phone excerpt drops the leading '('"): the excerpt
    // is stored as "480) 555-1234", so the confirm splices the
    // confirmed value over that span only and the "(" stays behind.
    // On the parent head the object value becomes
    // "Call us at ((480) 555-9999." and the conflict is marked
    // resolved. The excerpt here comes from extractFacts, the
    // production pipeline: the source is extracted, the excerpt is
    // stored on a memory-fact location whose object_value is the
    // same raw text, then the confirm runs.
    const source = "Call us at (480) 555-1234.";
    const extracted = extractFacts({
      source: "identity",
      location: "identity.md",
      text: source,
      ref: { kind: "identity" }
    });
    const phoneFact = extracted.find((fact) => fact.factKey === "phone");
    const factConflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "phone",
      kind: "phone",
      values: [
        {
          displayValue: phoneFact?.displayValue ?? "",
          displayValues: [phoneFact?.displayValue ?? ""],
          normalized: 4805551234,
          locations: [
            {
              source: "memory_fact",
              location: "memory fact phone",
              excerpt: phoneFact?.excerpt ?? "",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "phone",
                subjectEntityId: "entity-1"
              }
            }
          ]
        },
        {
          displayValue: "(480) 555-9999",
          displayValues: ["(480) 555-9999"],
          normalized: 4805559999,
          locations: [
            { source: "identity", location: "identity.md", excerpt: "(480) 555-9999", ref: { kind: "identity" } }
          ]
        }
      ]
    };
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Contact", content: "Call us at (480) 555-9999." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "phone",
        object_value: source,
        object_entity_id: null,
        source_text: source
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "(480) 555-9999", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      objectValue: "Call us at (480) 555-9999.",
      sourceText: "Call us at (480) 555-9999."
    });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.before).toBe(source);
    expect(factEdit?.after).toBe("Call us at (480) 555-9999.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("still rewrites a bare phone in a memory fact", async () => {
    // lupe O7wh control: "Call us at 480-555-1234." excerpt
    // "480-555-1234" [11, 23], confirm 602-555-0100, becomes
    // "Call us at 602-555-0100." The bare-phone path must stay green.
    const source = "Call us at 480-555-1234.";
    const extracted = extractFacts({
      source: "identity",
      location: "identity.md",
      text: source,
      ref: { kind: "identity" }
    });
    const phoneFact = extracted.find((fact) => fact.factKey === "phone");
    expect(phoneFact?.excerpt).toBe("480-555-1234");
    const factConflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "phone",
      kind: "phone",
      values: [
        {
          displayValue: phoneFact?.displayValue ?? "",
          displayValues: [phoneFact?.displayValue ?? ""],
          normalized: 4805551234,
          locations: [
            {
              source: "memory_fact",
              location: "memory fact phone",
              excerpt: phoneFact?.excerpt ?? "",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "phone",
                subjectEntityId: "entity-1"
              }
            }
          ]
        },
        {
          displayValue: "602-555-0100",
          displayValues: ["602-555-0100"],
          normalized: 6025550100,
          locations: [
            { source: "identity", location: "identity.md", excerpt: "602-555-0100", ref: { kind: "identity" } }
          ]
        }
      ]
    };
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Contact", content: "Call us at 602-555-0100." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "phone",
        object_value: source,
        object_entity_id: null,
        source_text: source
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "602-555-0100", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({
      objectValue: "Call us at 602-555-0100.",
      sourceText: "Call us at 602-555-0100."
    });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.before).toBe(source);
    expect(factEdit?.after).toBe("Call us at 602-555-0100.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("restores both copies on undo of a two-copy phone memory fact rewrite", async () => {
    // K-e0 undo: the undo must restore the original object value
    // and source text, both stale copies and all, not a
    // half-rewritten value.
    const factConflict = memoryFactPhoneConflict();
    const facts: Array<Record<string, unknown>> = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "phone",
        object_value: "Call 480 555-0199 or 480 555-0199",
        object_entity_id: null,
        source_text: "Call 480 555-0199 or 480 555-0199"
      }
    ];
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Contact", content: "Call 602-555-0100." }],
        total_chars: 30
      })),
      replaceFact: movingReplaceFact(facts)
    });
    harness.state.facts = facts;
    const result = await resolveConflict(BIZ, "conflict-1", "602-555-0100", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const confirmCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(confirmCall[1]).toMatchObject({
      objectValue: "Call 602-555-0100 or 602-555-0100",
      sourceText: "Call 602-555-0100 or 602-555-0100"
    });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.before).toBe("Call 480 555-0199 or 480 555-0199");
    expect(factEdit?.after).toBe("Call 602-555-0100 or 602-555-0100");
    expect(factEdit?.sourceTextBefore).toBe("Call 480 555-0199 or 480 555-0199");
    expect(factEdit?.sourceTextAfter).toBe("Call 602-555-0100 or 602-555-0100");

    const resolution = harness.deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const resolvedRow: KnowledgeConflictRow = {
      ...factConflict,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...harness.deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(2);
    const undoCall = harness.deps.replaceFact.mock.calls[1] as unknown[];
    expect(undoCall[1]).toMatchObject({
      objectValue: "Call 480 555-0199 or 480 555-0199",
      sourceText: "Call 480 555-0199 or 480 555-0199"
    });
    expect(facts[0]?.object_value).toBe("Call 480 555-0199 or 480 555-0199");
    expect(facts[0]?.source_text).toBe("Call 480 555-0199 or 480 555-0199");
  });

  it("refuses undo of a memory fact rewrite when only its source text moved", async () => {
    // Bugbot (round 31): undo matches the live row only on
    // object_value against the stored after text, so a later edit to
    // source_text is not treated as moved and the undo overwrites
    // that sentence with sourceTextBefore. The undo must also require
    // source_text to equal the stored after source text. On the
    // parent head the undo succeeds and clobbers the edited sentence.
    const factConflict = memoryFactPhoneConflict();
    const facts: Array<Record<string, unknown>> = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "phone",
        object_value: "Call 480 555-0199 or 480 555-0199",
        object_entity_id: null,
        source_text: "Call 480 555-0199 or 480 555-0199"
      }
    ];
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Contact", content: "Call 602-555-0100." }],
        total_chars: 30
      })),
      replaceFact: movingReplaceFact(facts)
    });
    harness.state.facts = facts;
    const result = await resolveConflict(BIZ, "conflict-1", "602-555-0100", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(facts[0]?.object_value).toBe("Call 602-555-0100 or 602-555-0100");
    expect(facts[0]?.source_text).toBe("Call 602-555-0100 or 602-555-0100");
    const resolution = harness.deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const resolvedRow: KnowledgeConflictRow = {
      ...factConflict,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    // A later edit touches only the source text: the object value
    // still says the confirmed value, so an object-only match would
    // still find the row.
    facts[0] = {
      ...facts[0],
      source_text: "Call 602-555-0100 or 602-555-0100 any time, day or night."
    };
    const undoDeps = { ...harness.deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(false);
    expect(undone.edits).toHaveLength(1);
    expect(undone.edits[0]?.status).toBe("failed");
    expect(undone.edits[0]?.reason).toBe(
      "The fact changed since the resolution, so the undo refused to touch it."
    );
    // The undo wrote nothing: the confirm's replaceFact is the only
    // call, and the edited sentence is untouched.
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    expect(facts[0]?.object_value).toBe("Call 602-555-0100 or 602-555-0100");
    expect(facts[0]?.source_text).toBe("Call 602-555-0100 or 602-555-0100 any time, day or night.");
    expect(harness.deps.reopen).not.toHaveBeenCalled();
  });

  it("refuses the undo when the live fact row carries no source text to compare", async () => {
    // Round 31: the undo matches on the source text too. A live row
    // whose object value still says the confirmed value but whose
    // source text is gone cannot be verified against the stored
    // after source text, so it is treated as moved and the undo
    // refuses instead of overwriting it. The record is hand-built
    // here because the confirm always writes a source text: only a
    // later change can leave the row without one.
    const factConflict = memoryFactPhoneConflict();
    const resolution: ConflictResolution = {
      confirmedValue: "602-555-0100",
      confirmedBy: ACTOR,
      resolvedAt: "2026-11-20T16:00:00Z",
      edits: [
        {
          location: "memory fact phone",
          source: "memory_fact",
          before: "Call 480 555-0199",
          after: "Call 602-555-0100",
          sourceTextBefore: "Call 480 555-0199",
          sourceTextAfter: "Call 602-555-0100",
          status: "rewritten",
          ref: {
            kind: "memory_fact",
            factId: "fact-1",
            predicate: "phone",
            subjectEntityId: "entity-1"
          }
        }
      ]
    };
    const resolvedRow: KnowledgeConflictRow = {
      ...factConflict,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => resolvedRow) });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "phone",
        object_value: "Call 602-555-0100",
        object_entity_id: null,
        source_text: null
      }
    ];
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, harness.deps);
    expect(undone.ok).toBe(false);
    expect(undone.edits).toHaveLength(1);
    expect(undone.edits[0]?.status).toBe("failed");
    expect(undone.edits[0]?.reason).toBe(
      "The fact changed since the resolution, so the undo refused to touch it."
    );
    expect(harness.deps.replaceFact).not.toHaveBeenCalled();
    expect(harness.deps.reopen).not.toHaveBeenCalled();
  });

  it("refuses the undo when a source-text-only rewrite moved after the confirm", async () => {
    // Lupe (round 31, new head): the already-put-back fallback
    // compares only object_value to edit.before. A rewrite can change
    // only source_text, so edit.before equals edit.after for the
    // object value; if the owner later edits the source_text, the
    // strict match fails and the fallback reports the spot already
    // put back even though the original source text was never
    // restored. Only treat the spot as already reverted when
    // edit.sourceTextBefore is defined and equals the row's
    // source_text. On the parent head the undo succeeds and reopens
    // the conflict.
    const factConflict = memoryFactPriceConflict();
    const facts: Array<Record<string, unknown>> = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "Premium",
        object_entity_id: null,
        source_text: "The premium plan costs $100/week."
      },
      // A second fact for the same predicate with the confirmed
      // object value but no source text: the source comparison must
      // treat a missing source as moved, not as a match.
      {
        id: "fact-9",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "Premium",
        object_entity_id: null,
        source_text: null
      }
    ];
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Pricing", content: "Our weekly rate is $150/week." }],
        total_chars: 30
      })),
      replaceFact: movingReplaceFact(facts)
    });
    harness.state.facts = facts;
    const result = await resolveConflict(BIZ, "conflict-1", "$150/week", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(facts[0]?.object_value).toBe("Premium");
    expect(facts[0]?.source_text).toBe("The premium plan costs $150/week.");
    const resolution = harness.deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const resolvedRow: KnowledgeConflictRow = {
      ...factConflict,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    // A later edit touches only the source text: the object value
    // still says the confirmed value, so the object-only fallback
    // would still find the row.
    facts[0] = {
      ...facts[0],
      source_text: "The premium plan costs $150/week, billed monthly."
    };
    const undoDeps = { ...harness.deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(false);
    expect(undone.edits).toHaveLength(1);
    expect(undone.edits[0]?.status).toBe("failed");
    expect(undone.edits[0]?.reason).toBe(
      "The fact changed since the resolution, so the undo refused to touch it."
    );
    // The undo wrote nothing: the confirm's replaceFact is the only
    // call, and the edited sentence is untouched.
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    expect(facts[0]?.source_text).toBe("The premium plan costs $150/week, billed monthly.");
    expect(facts[1]?.source_text).toBe(null);
    expect(harness.deps.reopen).not.toHaveBeenCalled();
  });

  /**
   * A conflict whose only live rewrite is a memory fact: the identity
   * location already says the confirmed value, so the memory fact is
   * the one spot the confirm touches.
   */
  function memoryFactPriceConflict(): KnowledgeConflictRow {
    return {
      ...kypConflict(),
      values: [
        {
          displayValue: "$100/week",
          displayValues: ["$100/week"],
          normalized: (100 * 52) / 12,
          locations: [
            {
              source: "memory_fact",
              location: "memory fact weekly_price",
              excerpt: "$100/week",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "weekly_price",
                subjectEntityId: "entity-1"
              }
            }
          ]
        },
        {
          displayValue: "$150/week",
          displayValues: ["$150/week"],
          normalized: (150 * 52) / 12,
          locations: [
            { source: "identity", location: "identity.md", excerpt: "$150/week", ref: { kind: "identity" } }
          ]
        }
      ]
    };
  }

  /** A replaceFact that actually moves the fact row, like the live one. */
  function movingReplaceFact(facts: Array<Record<string, unknown>>) {
    return vi.fn(async (_biz: string, args: Record<string, unknown>) => {
      const row = facts[0];
      if (row) {
        facts[0] = {
          ...row,
          object_value: args.objectValue as string,
          source_text: args.sourceText as string
        };
      }
      return { factId: "fact-2", retired: 1, inserted: true };
    });
  }

  it("restores the original source text on undo of a source_text-only memory fact, and a second confirm succeeds", async () => {
    // Round 32 (lupe 4738666921): the forward rewrite leaves
    // object_value "Premium" alone and only rewrites source_text, so
    // the edit record gets before === after === "Premium" and stores
    // no copy of the original source text. The undo then writes the
    // canned "Undo of owner-confirmed value: Premium" and the original
    // sentence is lost; a later confirm cannot find the excerpt and
    // fails with "The fact changed since detection", so the conflict
    // can never be resolved after that undo. On the parent head the
    // record carries no source text and the undo loses the sentence.
    const factConflict = memoryFactPriceConflict();
    const facts: Array<Record<string, unknown>> = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "Premium",
        object_entity_id: null,
        source_text: "The premium plan costs $100/week."
      }
    ];
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Pricing", content: "Our weekly rate is $150/week." }],
        total_chars: 30
      })),
      replaceFact: movingReplaceFact(facts)
    });
    harness.state.facts = facts;
    const result = await resolveConflict(BIZ, "conflict-1", "$150/week", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const confirmCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(confirmCall[1]).toMatchObject({
      objectValue: "Premium",
      sourceText: "The premium plan costs $150/week."
    });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.before).toBe("Premium");
    expect(factEdit?.after).toBe("Premium");
    // The record must carry the source text both ways, so the undo
    // can put the original sentence back.
    expect(factEdit?.sourceTextBefore).toBe("The premium plan costs $100/week.");
    expect(factEdit?.sourceTextAfter).toBe("The premium plan costs $150/week.");
    expect(facts[0]?.source_text).toBe("The premium plan costs $150/week.");

    const resolution = harness.deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const resolvedRow: KnowledgeConflictRow = {
      ...factConflict,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...harness.deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(true);
    // The undo restores the original source text, not the canned
    // "Undo of owner-confirmed value: Premium".
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(2);
    const undoCall = harness.deps.replaceFact.mock.calls[1] as unknown[];
    expect(undoCall[1]).toMatchObject({
      objectValue: "Premium",
      sourceText: "The premium plan costs $100/week."
    });
    expect(facts[0]?.object_value).toBe("Premium");
    expect(facts[0]?.source_text).toBe("The premium plan costs $100/week.");

    // A second confirm of the same value must succeed now that the
    // original source text is back.
    const confirmDeps = { ...harness.deps, getConflict: vi.fn(async () => factConflict) };
    const second = await resolveConflict(BIZ, "conflict-1", "$150/week", ACTOR, confirmDeps);
    expect(second.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(3);
    expect(facts[0]?.source_text).toBe("The premium plan costs $150/week.");
  });

  it("restores both fields on undo when a memory fact rewrite touched both", async () => {
    // Round 32 (lupe 4738666921): the same lost source text, the
    // other way round: both fields held the stale excerpt, so the
    // undo must put both back, not the object value plus a canned
    // source string. On the parent head the undo writes "Undo of
    // owner-confirmed value: weekly fee of $100/week" and the
    // original source sentence is lost.
    const factConflict = memoryFactPriceConflict();
    const facts: Array<Record<string, unknown>> = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "weekly fee of $100/week",
        object_entity_id: null,
        source_text: "Our weekly rate is $100/week."
      }
    ];
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Pricing", content: "Our weekly rate is $150/week." }],
        total_chars: 30
      })),
      replaceFact: movingReplaceFact(facts)
    });
    harness.state.facts = facts;
    const result = await resolveConflict(BIZ, "conflict-1", "$150/week", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.before).toBe("weekly fee of $100/week");
    expect(factEdit?.after).toBe("weekly fee of $150/week");
    expect(factEdit?.sourceTextBefore).toBe("Our weekly rate is $100/week.");
    expect(factEdit?.sourceTextAfter).toBe("Our weekly rate is $150/week.");

    const resolution = harness.deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const resolvedRow: KnowledgeConflictRow = {
      ...factConflict,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...harness.deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(2);
    const undoCall = harness.deps.replaceFact.mock.calls[1] as unknown[];
    expect(undoCall[1]).toMatchObject({
      objectValue: "weekly fee of $100/week",
      sourceText: "Our weekly rate is $100/week."
    });
    expect(facts[0]?.object_value).toBe("weekly fee of $100/week");
    expect(facts[0]?.source_text).toBe("Our weekly rate is $100/week.");
  });

  it("lets a retry finish after a source_text-only spot was already put back", async () => {
    // Round 32 (lupe 4738666921): the object value alone cannot tell
    // an already-reverted source_text-only spot from a rewritten one,
    // because before === after === "Premium", so the retry writes the
    // undo a second time. That write is identical (the stored
    // original source text, not the canned string), so nothing is lost
    // and the retry finishes instead of failing. On the parent head
    // the first undo already wrote the canned string, so the original
    // was lost before the retry even ran.
    const factConflict = memoryFactPriceConflict();
    const facts: Array<Record<string, unknown>> = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "Premium",
        object_entity_id: null,
        source_text: "The premium plan costs $100/week."
      }
    ];
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Pricing", content: "Our weekly rate is $150/week." }],
        total_chars: 30
      })),
      replaceFact: movingReplaceFact(facts)
    });
    harness.state.facts = facts;
    const resolved = await resolveConflict(BIZ, "conflict-1", "$150/week", ACTOR, harness.deps);
    expect(resolved.ok).toBe(true);
    const resolution = harness.deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const resolvedRow: KnowledgeConflictRow = {
      ...factConflict,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...harness.deps, getConflict: vi.fn(async () => resolvedRow) };
    undoDeps.reopen.mockRejectedValueOnce(new Error("reopen failed"));
    const first = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(first.ok).toBe(false);
    expect(first.edits.map((e) => e.status)).toEqual(["rewritten"]);
    expect(facts[0]?.source_text).toBe("The premium plan costs $100/week.");
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(2);

    const second = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(second.ok).toBe(true);
    expect(second.edits.map((e) => e.status)).toEqual(["rewritten"]);
    // Round 31: the retry no longer writes the undo a second time.
    // The undo now matches on the source text too, so the reverted
    // spot (object "Premium", source back to the original sentence)
    // no longer matches the stored after text, and the retry takes
    // the already-put-back path instead. The fact keeps the original
    // sentence either way.
    expect(second.edits[0]?.reason).toBe(
      "This location was already put back, so there was nothing left to undo."
    );
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(2);
    expect(facts[0]?.source_text).toBe("The premium plan costs $100/week.");
    expect(undoDeps.reopen).toHaveBeenCalledTimes(2);
  });

  it("writes the canned undo source text for a record written before the source text was stored", async () => {
    // Round 32 (lupe 4738666921): the undo restores the stored
    // original source text when the record carries it. A record
    // written before this round carries no copy, so the undo falls
    // back to the canned "Undo of owner-confirmed value: ..." string
    // instead of failing. The record is hand-built here because the
    // current code always stores the source text: there is no other
    // way to produce a pre-fix record.
    const factConflict = memoryFactPriceConflict();
    const resolution: ConflictResolution = {
      confirmedValue: "$150/week",
      confirmedBy: ACTOR,
      resolvedAt: "2026-11-20T16:00:00Z",
      edits: [
        {
          location: "memory fact weekly_price",
          source: "memory_fact",
          before: "Premium",
          after: "Premium",
          status: "rewritten",
          ref: {
            kind: "memory_fact",
            factId: "fact-1",
            predicate: "weekly_price",
            subjectEntityId: "entity-1"
          }
        }
      ]
    };
    const resolvedRow: KnowledgeConflictRow = {
      ...factConflict,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const facts: Array<Record<string, unknown>> = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "Premium",
        object_entity_id: null,
        source_text: "The premium plan costs $150/week."
      }
    ];
    const harness = makeHarness({
      getConflict: vi.fn(async () => resolvedRow),
      replaceFact: movingReplaceFact(facts)
    });
    harness.state.facts = facts;
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, harness.deps);
    expect(undone.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const undoCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(undoCall[1]).toMatchObject({
      objectValue: "Premium",
      sourceText: "Undo of owner-confirmed value: Premium"
    });
    expect(facts[0]?.source_text).toBe("Undo of owner-confirmed value: Premium");
  });

  it("lets a retry finish after a pre-source-text record was already put back", async () => {
    // Lupe (round 31): records written before the source text was
    // stored carry no sourceTextBefore, so the already-put-back check
    // keeps the object-only match for them. The record is hand-built
    // here because the current code always stores the source text.
    const factConflict = memoryFactPriceConflict();
    const resolution: ConflictResolution = {
      confirmedValue: "$150/week",
      confirmedBy: ACTOR,
      resolvedAt: "2026-11-20T16:00:00Z",
      edits: [
        {
          location: "memory fact weekly_price",
          source: "memory_fact",
          before: "$100/week",
          after: "$150/week",
          status: "rewritten",
          ref: {
            kind: "memory_fact",
            factId: "fact-1",
            predicate: "weekly_price",
            subjectEntityId: "entity-1"
          }
        }
      ]
    };
    const resolvedRow: KnowledgeConflictRow = {
      ...factConflict,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const facts: Array<Record<string, unknown>> = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "$150/week",
        object_entity_id: null,
        source_text: "The premium plan costs $150/week."
      }
    ];
    const harness = makeHarness({
      getConflict: vi.fn(async () => resolvedRow),
      replaceFact: movingReplaceFact(facts)
    });
    harness.state.facts = facts;
    const undoDeps = { ...harness.deps, getConflict: vi.fn(async () => resolvedRow) };
    undoDeps.reopen.mockRejectedValueOnce(new Error("reopen failed"));
    const first = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(first.ok).toBe(false);
    expect(first.edits.map((e) => e.status)).toEqual(["rewritten"]);
    expect(facts[0]?.object_value).toBe("$100/week");
    expect(facts[0]?.source_text).toBe("Undo of owner-confirmed value: $100/week");
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);

    const second = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(second.ok).toBe(true);
    expect(second.edits.map((e) => e.status)).toEqual(["rewritten"]);
    expect(second.edits[0]?.reason).toBe(
      "This location was already put back, so there was nothing left to undo."
    );
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    expect(facts[0]?.object_value).toBe("$100/week");
    expect(undoDeps.reopen).toHaveBeenCalledTimes(2);
  });

  it("records a memory fact already holding the confirmed value inside a longer value as unchanged", async () => {
    // Round 31: the retry after a partial confirm. The fact already
    // holds "weekly fee of $150/week" from an earlier rewrite, so the
    // excerpt is gone and the confirmed value is in place. On the
    // parent head the location fails with "The fact changed since
    // detection", because the already-holds check only matched the
    // bare confirmed value.
    const factConflict: KnowledgeConflictRow = {
      ...kypConflict(),
      values: [
        {
          displayValue: "$100/week",
          displayValues: ["$100/week"],
          normalized: (100 * 52) / 12,
          locations: [
            {
              source: "memory_fact",
              location: "memory fact weekly_price",
              excerpt: "$100/week",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "weekly_price",
                subjectEntityId: "entity-1"
              }
            }
          ]
        },
        {
          displayValue: "$150/week",
          displayValues: ["$150/week"],
          normalized: (150 * 52) / 12,
          locations: [
            { source: "identity", location: "identity.md", excerpt: "$150/week", ref: { kind: "identity" } }
          ]
        }
      ]
    };
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Pricing", content: "Our weekly rate is $150/week." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "weekly fee of $150/week",
        object_entity_id: null,
        source_text: "Our weekly rate is $150/week."
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "$150/week", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).not.toHaveBeenCalled();
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("unchanged");
    expect(factEdit?.before).toBe("$150/week");
    expect(factEdit?.after).toBe("$150/week");
  });

  /**
   * A policy:refund conflict. The identity location states the stale
   * claim; the soul location already says the confirmed value, so it
   * is left alone. The caller sets the identity excerpt: a paraphrase
   * (the old detection) or the verbatim sentence the source has since
   * moved on from.
   */
  function policyRefundConflict(identityExcerpt: string, withSpanHash: boolean): KnowledgeConflictRow {
    return {
      id: "conflict-1",
      business_id: BIZ,
      fact_key: "policy:refund",
      fact_label: "refund policy",
      kind: "policy",
      values: [
        {
          displayValue: "full refund within 30 days",
          displayValues: ["full refund within 30 days"],
          normalized: "full refund within 30 days",
          locations: [
            {
              source: "identity",
              location: "identity.md",
              excerpt: identityExcerpt,
              ...(withSpanHash ? { spanHash: spanHash(identityExcerpt) } : {}),
              ref: { kind: "identity" }
            }
          ]
        },
        {
          displayValue: "no refunds",
          displayValues: ["no refunds"],
          normalized: "no refunds",
          locations: [
            {
              source: "soul",
              location: "soul.md",
              excerpt: "no refunds",
              ref: { kind: "soul" }
            }
          ]
        }
      ],
      status: "open",
      detected_at: "2026-11-20T15:00:00Z",
      resolved_at: null,
      resolved_by: null,
      resolution: null,
      alerted_at: "2026-11-20T15:05:00Z",
      created_at: "2026-11-20T15:00:00Z",
      updated_at: "2026-11-20T15:00:00Z"
    };
  }

  it("fails a policy confirm when the stored excerpt is a paraphrase that the live source never states", async () => {
    const conflict = policyRefundConflict("full refund within 30 days", false);
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "## Policies\nWe give you your money back in full within 30 days.";
    harness.state.soulDoc = "Our policy is no refunds.";
    const result = await resolveConflict(BIZ, "conflict-1", "no refunds", ACTOR, harness.deps);
    // The stored excerpt is the model's canonical claim, which the
    // live text never states verbatim. The resolve used to re-scan
    // the live source for a sentence that states the claim, but that
    // loose word-overlap match rewrote unrelated sentences in other
    // sections. Now the stored sentence is the only thing rewritten:
    // when it is not there, the edit fails and the owner sees it as
    // "couldn't apply automatically", and the conflict stays open.
    expect(result.ok).toBe(false);
    expect(harness.deps.updateKnowledge).not.toHaveBeenCalled();
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("failed");
    expect(identityEdit?.reason).toContain("couldn't apply automatically");
    expect(result.message).toContain("stays open");
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
  });

  it("fails a policy confirm when the stored verbatim span moved since detection", async () => {
    const conflict = policyRefundConflict(
      "We offer a full refund within 30 days of purchase.",
      true
    );
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "## Policies\nWe give you your money back in full within 30 days.";
    harness.state.soulDoc = "Our policy is no refunds.";
    const result = await resolveConflict(BIZ, "conflict-1", "no refunds", ACTOR, harness.deps);
    // The stored span is verbatim, but the owner rewrote the sentence
    // since detection: the old span is gone, so there is nothing to
    // rewrite. No re-scan: the edit fails and the conflict stays open.
    expect(result.ok).toBe(false);
    expect(harness.deps.updateKnowledge).not.toHaveBeenCalled();
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("failed");
    expect(identityEdit?.reason).toContain("couldn't apply automatically");
    expect(result.message).toContain("stays open");
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
  });

  it("rewrites only the section holding the stored policy sentence, never a similar sentence elsewhere", async () => {
    const conflict = policyRefundConflict(
      "We offer a full refund within 30 days.",
      true
    );
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc =
      "## Policies\nWe offer a full refund within 30 days.\n## Billing\nFull payment is due within 30 days.";
    harness.state.soulDoc = "Our policy is no refunds.";
    const result = await resolveConflict(BIZ, "conflict-1", "no refunds", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    // Only the section holding the stored sentence is rewritten. The
    // Billing section states a different sentence that shares words
    // with the claim ("Full payment is due within 30 days."): the old
    // re-scan matched it by word overlap and rewrote it to
    // "no refunds" too. It must survive byte-for-byte.
    expect(harness.deps.updateKnowledge).toHaveBeenCalledTimes(1);
    expect(harness.deps.updateKnowledge).toHaveBeenCalledWith(BIZ, {
      mode: "replace",
      sectionIndex: 0,
      content: "no refunds",
      confirmRemoval: true
    });
    expect(harness.state.identityDoc).toBe(
      "## Policies\nno refunds\n## Billing\nFull payment is due within 30 days."
    );
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("rewritten");
    expect(identityEdit?.before).toBe("We offer a full refund within 30 days.");
    expect(identityEdit?.after).toBe("no refunds");
    expect(result.message).toBe(
      "Confirmed no refunds. 1 location updated, 1 location had nothing left to rewrite."
    );
    expect(harness.deps.markResolved).toHaveBeenCalledWith(
      "conflict-1",
      expect.objectContaining({ confirmedValue: "no refunds" })
    );
  });

  it("replaces the whole policy sentence when it contains a dollar amount, not just the amount", async () => {
    // Bugbot (new thread): the policy excerpt is a whole grounded
    // sentence, but excerptFact took the first deterministic fact in
    // it. A sentence with a dollar amount went down the money path,
    // replacing only the amount with the confirmed policy text and
    // garbling the sentence.
    const conflict = policyRefundConflict(
      "Our cancellation fee is $50 and there are no refunds.",
      true
    );
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc =
      "## Policies\nOur cancellation fee is $50 and there are no refunds.";
    harness.state.soulDoc = "Our policy is no refunds.";
    const result = await resolveConflict(BIZ, "conflict-1", "no refunds", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.updateKnowledge).toHaveBeenCalledWith(BIZ, {
      mode: "replace",
      sectionIndex: 0,
      content: "no refunds",
      confirmRemoval: true
    });
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("rewritten");
    expect(identityEdit?.before).toBe("Our cancellation fee is $50 and there are no refunds.");
    expect(identityEdit?.after).toBe("no refunds");
  });

  it("leaves a policy sentence that already states the confirmed claim alone, and records it unchanged", async () => {
    // Round 8 (lmSG): confirming "full refund within 30 days" must not
    // replace the identity sentence that already states it in its own
    // words ("We offer a full refund within 30 days.") with the bare
    // canonical fragment. The agreeing location is recorded unchanged;
    // only the soul sentence stating the stale claim is rewritten.
    const conflict = policyRefundConflict("We offer a full refund within 30 days.", true);
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "## Policies\nWe offer a full refund within 30 days.";
    harness.state.soulDoc = "Our policy is no refunds.";
    const result = await resolveConflict(
      BIZ,
      "conflict-1",
      "full refund within 30 days",
      ACTOR,
      harness.deps
    );
    expect(result.ok).toBe(true);
    // The agreeing sentence survives byte-for-byte: no identity rewrite.
    expect(harness.state.identityDoc).toBe("## Policies\nWe offer a full refund within 30 days.");
    expect(harness.deps.updateKnowledge).not.toHaveBeenCalled();
    // The stale soul sentence is rewritten to the confirmed claim.
    expect(harness.state.soulDoc).toBe("Our policy is full refund within 30 days.");
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("unchanged");
    expect(identityEdit?.before).toBe("We offer a full refund within 30 days.");
    expect(identityEdit?.after).toBe("We offer a full refund within 30 days.");
    expect(identityEdit?.reason).toContain("already agrees");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("leaves a soul sentence that already states the confirmed claim alone, and records it unchanged", async () => {
    // Round 8 (lmSG): the cluster skip applies to soul and memory docs
    // too, not just identity: a soul sentence stating the confirmed
    // claim in its own words is left alone, while the stale identity
    // sentence is rewritten to the confirmed claim.
    const conflict: KnowledgeConflictRow = {
      id: "conflict-1",
      business_id: BIZ,
      fact_key: "policy:refund",
      fact_label: "refund policy",
      kind: "policy",
      values: [
        {
          displayValue: "full refund within 30 days",
          displayValues: ["full refund within 30 days"],
          normalized: "full refund within 30 days",
          locations: [
            {
              source: "soul",
              location: "soul.md",
              excerpt: "We offer a full refund within 30 days.",
              ref: { kind: "soul" }
            }
          ]
        },
        {
          displayValue: "no refunds",
          displayValues: ["no refunds"],
          normalized: "no refunds",
          locations: [
            {
              source: "identity",
              location: "identity.md",
              excerpt: "no refunds",
              ref: { kind: "identity" }
            }
          ]
        }
      ],
      status: "open",
      detected_at: "2026-11-20T15:00:00Z",
      resolved_at: null,
      resolved_by: null,
      resolution: null,
      alerted_at: "2026-11-20T15:05:00Z",
      created_at: "2026-11-20T15:00:00Z",
      updated_at: "2026-11-20T15:00:00Z"
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "## Policies\nOur policy is no refunds.";
    harness.state.soulDoc = "Our policy is: We offer a full refund within 30 days.";
    const result = await resolveConflict(
      BIZ,
      "conflict-1",
      "full refund within 30 days",
      ACTOR,
      harness.deps
    );
    expect(result.ok).toBe(true);
    expect(harness.state.soulDoc).toBe("Our policy is: We offer a full refund within 30 days.");
    expect(harness.deps.patchConfig).not.toHaveBeenCalled();
    expect(harness.state.identityDoc).toBe("## Policies\nOur policy is full refund within 30 days.");
    const soulEdit = result.edits.find((edit) => edit.ref.kind === "soul");
    expect(soulEdit?.status).toBe("unchanged");
    expect(soulEdit?.before).toBe("We offer a full refund within 30 days.");
    expect(soulEdit?.reason).toContain("already agrees");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("leaves a flow step that already states the confirmed claim alone, and records it unchanged", async () => {
    // Round 8 (lmSG): the cluster skip applies to flow steps too: a
    // step stating the confirmed claim in its own words is left alone
    // (no versioned save), while the stale identity sentence is
    // rewritten to the confirmed claim.
    const conflict: KnowledgeConflictRow = {
      id: "conflict-1",
      business_id: BIZ,
      fact_key: "policy:refund",
      fact_label: "refund policy",
      kind: "policy",
      values: [
        {
          displayValue: "full refund within 30 days",
          displayValues: ["full refund within 30 days"],
          normalized: "full refund within 30 days",
          locations: [
            {
              source: "flow",
              location: "flow KYP Leads, step send_sms (send_sms)",
              excerpt: "We offer a full refund within 30 days.",
              ref: {
                kind: "flow",
                flowId: FLOW_ID,
                flowName: "KYP Leads",
                stepId: "send_sms",
                field: "body"
              }
            }
          ]
        },
        {
          displayValue: "no refunds",
          displayValues: ["no refunds"],
          normalized: "no refunds",
          locations: [
            {
              source: "identity",
              location: "identity.md",
              excerpt: "no refunds",
              ref: { kind: "identity" }
            }
          ]
        }
      ],
      status: "open",
      detected_at: "2026-11-20T15:00:00Z",
      resolved_at: null,
      resolved_by: null,
      resolution: null,
      alerted_at: "2026-11-20T15:05:00Z",
      created_at: "2026-11-20T15:00:00Z",
      updated_at: "2026-11-20T15:00:00Z"
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "## Policies\nOur policy is no refunds.";
    (harness.state.flowDef.steps as Array<Record<string, unknown>>)[0]!.body =
      "We offer a full refund within 30 days.";
    const result = await resolveConflict(
      BIZ,
      "conflict-1",
      "full refund within 30 days",
      ACTOR,
      harness.deps
    );
    expect(result.ok).toBe(true);
    const step = (harness.state.flowDef.steps as Array<Record<string, unknown>>)[0] as Record<
      string,
      unknown
    >;
    expect(step.body).toBe("We offer a full refund within 30 days.");
    expect(harness.deps.persistFlow).not.toHaveBeenCalled();
    expect(harness.state.identityDoc).toBe("## Policies\nOur policy is full refund within 30 days.");
    const flowEdit = result.edits.find((edit) => edit.ref.kind === "flow");
    expect(flowEdit?.status).toBe("unchanged");
    expect(flowEdit?.before).toBe("We offer a full refund within 30 days.");
    expect(flowEdit?.reason).toContain("already agrees");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("refuses a memory fact that changed since detection", async () => {
    const factConflict: KnowledgeConflictRow = {
      ...kypConflict(),
      values: [
        {
          displayValue: "$100/week",
          displayValues: ["$100/week"],
          normalized: (100 * 52) / 12,
          locations: [
            {
              source: "memory_fact",
              location: "memory fact weekly_price",
              excerpt: "$100/week",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "weekly_price",
                subjectEntityId: "entity-1"
              }
            }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => factConflict) });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "$300/week",
        object_entity_id: null
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(harness.deps.replaceFact).not.toHaveBeenCalled();
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
  });

  it("undoes a resolution and re-opens the conflict", async () => {
    const { state, deps } = makeHarness();
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const resolvedRow: KnowledgeConflictRow = {
      ...kypConflict(),
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(true);
    expect(undone.message).toContain("Undone.");
    expect(state.identityDoc).toContain("$100/week");
    expect(state.memoryDoc).toContain("$100/week");
    const step = (state.flowDef.steps as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    expect(step.body).toBe("Our weekly rate is $200/week.");
    expect(deps.reopen).toHaveBeenCalledWith("conflict-1");
    expect(deps.scheduleVault).toHaveBeenCalledTimes(2);
  });

  it("refuses an undo when a location moved since the resolution", async () => {
    const { state, deps } = makeHarness();
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    // The owner edited the Pricing section after confirming.
    state.identityDoc = "## Pricing\nOur weekly rate is $250/week.";
    const resolvedRow: KnowledgeConflictRow = {
      ...kypConflict(),
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(false);
    expect(undone.message).toContain("stays in place");
    expect(deps.reopen).not.toHaveBeenCalled();
  });

  it("reports a missing or un-resolved conflict on undo without writing", async () => {
    const missing = makeHarness({ getConflict: vi.fn(async () => null) });
    expect((await revertConflictResolution(BIZ, "nope", ACTOR, missing.deps)).ok).toBe(false);
    const open = makeHarness();
    expect((await revertConflictResolution(BIZ, "conflict-1", ACTOR, open.deps)).ok).toBe(false);
    expect(open.deps.reopen).not.toHaveBeenCalled();
  });

  it("fails the identity rewrite when the text moved, and leaves the conflict open", async () => {
    const { state, deps } = makeHarness();
    state.identityDoc = "## Pricing\nOur weekly rate is $300/week.";
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(result.ok).toBe(false);
    expect(result.edits.map((e) => e.status)).toEqual([
      "failed",
      "rewritten",
      "skipped",
      "skipped"
    ]);
    expect(deps.markResolved).not.toHaveBeenCalled();
  });

  it("fails the identity rewrite when the knowledge save refuses it", async () => {
    const { deps } = makeHarness({
      updateKnowledge: vi.fn(async () => ({ ok: false, message: "save refused" }))
    });
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(result.ok).toBe(false);
    expect(result.edits[0]?.status).toBe("failed");
    expect(result.edits[0]?.reason).toContain("save refused");
    expect(deps.markResolved).not.toHaveBeenCalled();
  });

  it("fails the memory rewrite when the text moved", async () => {
    const { state, deps } = makeHarness();
    state.memoryDoc = "No price mentioned here.";
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(result.ok).toBe(false);
    expect(result.edits.map((e) => e.status)).toEqual([
      "rewritten",
      "failed",
      "skipped",
      "skipped"
    ]);
    expect(deps.markResolved).not.toHaveBeenCalled();
  });

  it("fails a document rewrite when the splice hits the size cap", async () => {
    const { state, deps } = makeHarness();
    state.memoryDoc = `${"x".repeat(8000)} The price is $100/week.`;
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(result.ok).toBe(false);
    expect(result.edits.map((e) => e.status)).toEqual([
      "rewritten",
      "failed",
      "skipped",
      "skipped"
    ]);
    expect(result.edits[1]?.reason).toContain("per-edit limit");
    expect(deps.markResolved).not.toHaveBeenCalled();
  });

  it("rewrites the soul document through the same section splice", async () => {
    const conflict = kypConflict();
    const soulValue = conflict.values[0] as NonNullable<(typeof conflict.values)[number]>;
    soulValue.locations.push({
      source: "soul",
      location: "soul.md",
      excerpt: "$100/week",
      ref: { kind: "soul" }
    });
    const { state, deps } = makeHarness({
      getConflict: vi.fn(async () => conflict)
    });
    state.soulDoc = "Be kind. Our weekly rate is $100/week.";
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(result.ok).toBe(true);
    expect(state.soulDoc).toContain("$200/week");
    expect(state.soulDoc).not.toContain("$100/week");
    expect(result.edits).toHaveLength(5);
  });

  it("skips a deleted automation instead of failing the whole confirm", async () => {
    const { deps } = makeHarness({ fetchFlow: vi.fn(async () => null) });
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(result.ok).toBe(true);
    expect(result.edits[2]?.status).toBe("skipped");
    expect(result.edits[2]?.reason).toContain("deleted");
    expect(result.message).toBe(
      "Confirmed $200/week. 2 locations updated, 1 already-sent message left as history, 1 location had nothing left to rewrite."
    );
    expect(deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("fails the flow rewrite when the step text moved", async () => {
    const { state, deps } = makeHarness();
    (state.flowDef.steps as Array<Record<string, unknown>>)[0]!.body =
      "Our weekly rate is $300/week.";
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(result.ok).toBe(false);
    expect(result.edits[2]?.status).toBe("failed");
    expect(result.edits[2]?.reason).toContain("moved since detection");
    expect(deps.persistFlow).not.toHaveBeenCalled();
    expect(deps.markResolved).not.toHaveBeenCalled();
  });

  it("fails the memory fact rewrite when the replacement still needs confirmation", async () => {
    const factConflict: KnowledgeConflictRow = {
      ...kypConflict(),
      values: [
        {
          displayValue: "$100/week",
          displayValues: ["$100/week"],
          normalized: (100 * 52) / 12,
          locations: [
            {
              source: "memory_fact",
              location: "memory fact weekly_price",
              excerpt: "$100/week",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "weekly_price",
                subjectEntityId: "entity-1"
              }
            }
          ]
        }
      ]
    };
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      replaceFact: vi.fn(async () => ({ needsConfirmation: true }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "$100/week",
        object_entity_id: null
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(result.edits[0]?.status).toBe("failed");
    expect(result.edits[0]?.reason).toContain("needs confirmation");
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
  });

  it("fails a document rewrite when the config read returns nothing", async () => {
    const { deps } = makeHarness({ readConfig: vi.fn(async () => null) });
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(result.ok).toBe(false);
    expect(result.edits.map((e) => e.status)).toEqual([
      "rewritten",
      "failed",
      "skipped",
      "skipped"
    ]);
    expect(deps.markResolved).not.toHaveBeenCalled();
  });

  it("fails the flow rewrite when the definition has no steps", async () => {
    const { deps } = makeHarness({
      fetchFlow: vi.fn(async () => ({
        id: FLOW_ID,
        business_id: BIZ,
        name: "KYP Leads",
        enabled: true,
        definition: { version: 1, trigger: { type: "manual" } },
        created_by: null,
        created_at: "2026-11-01T00:00:00Z",
        updated_at: "2026-11-01T00:00:00Z"
      }))
    });
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(result.ok).toBe(false);
    expect(result.edits[2]?.status).toBe("failed");
    expect(deps.markResolved).not.toHaveBeenCalled();
  });

  it("fails the memory fact rewrite when the fact value is missing", async () => {
    const factConflict: KnowledgeConflictRow = {
      ...kypConflict(),
      values: [
        {
          displayValue: "$100/week",
          displayValues: ["$100/week"],
          normalized: (100 * 52) / 12,
          locations: [
            {
              source: "memory_fact",
              location: "memory fact weekly_price",
              excerpt: "$100/week",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "weekly_price",
                subjectEntityId: "entity-1"
              }
            }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => factConflict) });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: null,
        object_entity_id: null
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(result.edits[0]?.status).toBe("failed");
    expect(harness.deps.replaceFact).not.toHaveBeenCalled();
  });

  it("counts two already-sent messages in the plural in the summary", async () => {
    const conflict = kypConflict();
    const emailValue = conflict.values[1] as NonNullable<(typeof conflict.values)[number]>;
    emailValue.locations.push({
      source: "email_outbound",
      location: "sent email 2026-11-17",
      excerpt: "$800/month",
      ref: { kind: "outbound", table: "email_log", rowId: "email-2" }
    });
    const { deps } = makeHarness({ getConflict: vi.fn(async () => conflict) });
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(result.ok).toBe(true);
    expect(result.message).toBe(
      "Confirmed $200/week. 2 locations updated, 2 already-sent messages left as history, 1 location had nothing left to rewrite."
    );
  });

  it("does not re-sync the vault when nothing was rewritten", async () => {
    const { state, deps } = makeHarness({
      fetchFlow: vi.fn(async () => null)
    });
    state.identityDoc = "## Pricing\nOur weekly rate is $300/week.";
    state.memoryDoc = "No price mentioned here.";
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(result.ok).toBe(false);
    expect(result.edits.map((e) => e.status)).toEqual([
      "failed",
      "failed",
      "skipped",
      "skipped"
    ]);
    expect(deps.scheduleVault).not.toHaveBeenCalled();
  });

  it("fails the undo when the knowledge save refuses it", async () => {
    const { state, deps } = makeHarness();
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    deps.updateKnowledge.mockResolvedValue({ ok: false, message: "save refused" } as never);
    const resolvedRow: KnowledgeConflictRow = {
      ...kypConflict(),
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(false);
    expect(undone.edits[0]?.status).toBe("failed");
    expect(undone.edits[0]?.reason).toContain("save refused");
    expect(deps.reopen).not.toHaveBeenCalled();
    expect(state.identityDoc).toContain("$200/week");
  });

  it("fails the undo when a document section changed since the resolution", async () => {
    const { state, deps } = makeHarness();
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    state.memoryDoc = "Changed after the resolution.";
    const resolvedRow: KnowledgeConflictRow = {
      ...kypConflict(),
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(false);
    expect(undone.edits.map((e) => e.status)).toEqual(["rewritten", "failed"]);
    expect(deps.reopen).not.toHaveBeenCalled();
  });

  it("fails the undo when the document splice hits the size cap", async () => {
    const { state, deps } = makeHarness();
    state.memoryDoc = `${"x".repeat(7996)}$100/week`;
    const resolved = await resolveConflict(BIZ, "conflict-1", "$1", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const resolvedRow: KnowledgeConflictRow = {
      ...kypConflict(),
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(false);
    expect(undone.edits.find((e) => e.source === "memory")?.status).toBe("failed");
    expect(undone.edits.find((e) => e.source === "memory")?.reason).toContain("per-edit limit");
    expect(deps.reopen).not.toHaveBeenCalled();
  });

  it("undoes a soul rewrite through the same section splice", async () => {
    const conflict = kypConflict();
    const soulValue = conflict.values[0] as NonNullable<(typeof conflict.values)[number]>;
    soulValue.locations.push({
      source: "soul",
      location: "soul.md",
      excerpt: "$100/week",
      ref: { kind: "soul" }
    });
    const { state, deps } = makeHarness({
      getConflict: vi.fn(async () => conflict)
    });
    state.soulDoc = "Be kind. Our weekly rate is $100/week.";
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const resolvedRow: KnowledgeConflictRow = {
      ...kypConflict(),
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(true);
    expect(state.soulDoc).toContain("$100/week");
    expect(state.soulDoc).not.toContain("$200/week");
    expect(deps.reopen).toHaveBeenCalledWith("conflict-1");
  });

  it("fails the undo when the config read returns nothing", async () => {
    const { deps } = makeHarness();
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    deps.readConfig.mockResolvedValue(null as never);
    const resolvedRow: KnowledgeConflictRow = {
      ...kypConflict(),
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(false);
    expect(undone.edits.find((e) => e.source === "memory")?.status).toBe("failed");
    expect(deps.reopen).not.toHaveBeenCalled();
  });

  it("fails the undo when the automation definition has no steps", async () => {
    const harness = flowStaleHarness();
    const { state, deps } = harness;
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    state.flowDef = { version: 1, trigger: { type: "manual" } };
    const resolvedRow: KnowledgeConflictRow = {
      ...flowStaleConflict(),
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(false);
    expect(undone.edits.find((e) => e.source === "flow")?.status).toBe("failed");
    expect(deps.reopen).not.toHaveBeenCalled();
  });

  it("fails the undo when the automation is gone", async () => {
    const harness = flowStaleHarness();
    const { deps } = harness;
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const resolvedRow: KnowledgeConflictRow = {
      ...flowStaleConflict(),
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = {
      ...deps,
      getConflict: vi.fn(async () => resolvedRow),
      fetchFlow: vi.fn(async () => null)
    };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(false);
    expect(undone.edits.find((e) => e.source === "flow")?.status).toBe("failed");
    expect(undone.edits.find((e) => e.source === "flow")?.reason).toContain("no longer exists");
    expect(deps.reopen).not.toHaveBeenCalled();
  });

  it("fails the undo when the flow step changed since the resolution", async () => {
    const harness = flowStaleHarness();
    const { state, deps } = harness;
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    expect(resolved.edits.map((e) => e.status)).toEqual(["skipped", "skipped", "rewritten"]);
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    (state.flowDef.steps as Array<Record<string, unknown>>)[0]!.body =
      "Our weekly rate is $999/week.";
    const resolvedRow: KnowledgeConflictRow = {
      ...flowStaleConflict(),
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(false);
    expect(undone.edits.find((e) => e.source === "flow")?.status).toBe("failed");
    expect(deps.reopen).not.toHaveBeenCalled();
  });

  it("undoes a memory fact rewrite through the graph replace path", async () => {
    const factConflict: KnowledgeConflictRow = {
      ...kypConflict(),
      values: [
        {
          displayValue: "$100/week",
          displayValues: ["$100/week"],
          normalized: (100 * 52) / 12,
          locations: [
            {
              source: "memory_fact",
              location: "memory fact weekly_price",
              excerpt: "$100/week",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "weekly_price",
                subjectEntityId: "entity-1"
              }
            }
          ]
        },
        {
          displayValue: "$200/week",
          displayValues: ["$200/week"],
          normalized: (200 * 52) / 12,
          locations: [
            { source: "identity", location: "identity.md", excerpt: "$200/week", ref: { kind: "identity" } }
          ]
        }
      ]
    };
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Pricing", content: "Our weekly rate is $200/week." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "$100/week",
        object_entity_id: null
      }
    ];
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps);
    expect(resolved.ok).toBe(true);
    const resolution = harness.deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "$200/week",
        object_entity_id: null,
        // Round 31: the undo matches on the source text too, so the
        // simulated post-confirm row must carry the source text the
        // confirm wrote, like the live graph row does.
        source_text: "Owner-confirmed value: $200/week"
      }
    ];
    const resolvedRow: KnowledgeConflictRow = {
      ...factConflict,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...harness.deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(2);
    const undoCall = harness.deps.replaceFact.mock.calls[1] as unknown[];
    expect(undoCall[1]).toMatchObject({ objectValue: "$100/week" });
    expect(harness.deps.reopen).toHaveBeenCalledWith("conflict-1");
  });

  it("lets a second undo call finish after a partial undo", async () => {
    // Round 31 (lupe 4738218440, and the earlier same-defect thread
    // 4738080578): revertConflictResolution reverted rewritten edits
    // one at a time and returned ok false on the first failure without
    // recording which edits already went back, so a retry looked for
    // edit.after on spots already reverted and failed the same way.
    // On the parent head the second undo call still fails.
    const { state, deps } = makeHarness();
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const resolvedRow: KnowledgeConflictRow = {
      ...kypConflict(),
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    // The memory revert goes first (reverse order) and succeeds; the
    // identity revert then fails on the save.
    deps.updateKnowledge.mockResolvedValueOnce({ ok: false, message: "save refused" } as never);
    const first = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(first.ok).toBe(false);
    expect(first.edits.map((e) => e.status)).toEqual(["failed", "rewritten"]);
    expect(deps.reopen).not.toHaveBeenCalled();
    // The memory revert wrote, so the vault is scheduled even though
    // the undo failed. (One call already happened on the resolve.)
    expect(deps.scheduleVault).toHaveBeenCalledTimes(2);
    expect(state.memoryDoc).toContain("$100/week");
    expect(state.identityDoc).toContain("$200/week");

    const second = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(second.ok).toBe(true);
    expect(second.edits.map((e) => e.status)).toEqual(["rewritten", "rewritten"]);
    expect(deps.reopen).toHaveBeenCalledWith("conflict-1");
    expect(deps.scheduleVault).toHaveBeenCalledTimes(3);
    expect(state.identityDoc).toContain("$100/week");
    expect(state.identityDoc).not.toContain("$200/week");
    expect(state.memoryDoc).toContain("$100/week");
  });

  it("lets a retry reopen the conflict when the first undo's reopen throws", async () => {
    // Round 31 (lupe 4738218440): when every revert succeeded and
    // reopen threw, the text was already restored and a retry failed
    // the same way, because revertEdit looked for edit.after. On the
    // parent head the throw escapes revertConflictResolution instead
    // of returning a failed result.
    const { state, deps } = makeHarness();
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const resolvedRow: KnowledgeConflictRow = {
      ...kypConflict(),
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    deps.reopen.mockRejectedValueOnce(new Error("reopen failed"));
    const first = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(first.ok).toBe(false);
    expect(first.edits.map((e) => e.status)).toEqual(["rewritten", "rewritten"]);
    expect(state.identityDoc).toContain("$100/week");
    expect(state.memoryDoc).toContain("$100/week");
    // The reverts wrote, so the vault is scheduled even though the
    // reopen failed. (One call already happened on the resolve.)
    expect(deps.scheduleVault).toHaveBeenCalledTimes(2);

    const second = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(second.ok).toBe(true);
    expect(deps.reopen).toHaveBeenCalledTimes(2);
    expect(deps.scheduleVault).toHaveBeenCalledTimes(3);
  });

  it("lets a retry finish when flow and memory-fact spots were already put back", async () => {
    // Round 31 (lupe 4738218440): the flow and memory_fact
    // already-put-back branches in revertEdit had no test hitting
    // them, so the coverage thresholds failed in CI even though every
    // test passed. A resolution with a flow step and a memory fact,
    // undone once with a throwing reopen, must finish on the retry
    // through the already-put-back path for both kinds.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      values: [
        {
          displayValue: "$100/week",
          displayValues: ["$100/week"],
          normalized: (100 * 52) / 12,
          locations: [
            {
              source: "flow",
              location: "flow KYP Leads, step send_sms (send_sms)",
              excerpt: "$100/week",
              ref: {
                kind: "flow",
                flowId: FLOW_ID,
                flowName: "KYP Leads",
                stepId: "send_sms",
                field: "body"
              }
            },
            {
              source: "memory_fact",
              location: "memory fact weekly_price",
              excerpt: "$100/week",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "weekly_price",
                subjectEntityId: "entity-1"
              }
            }
          ]
        },
        {
          displayValue: "$150/week",
          displayValues: ["$150/week"],
          normalized: (150 * 52) / 12,
          locations: [
            { source: "identity", location: "identity.md", excerpt: "$150/week", ref: { kind: "identity" } }
          ]
        }
      ]
    };
    // The fake replaceFact does not move the fact row; mirror the
    // live replace so the undo can find the fact by its new value
    // and put it back by its old one. Swap in a new row object
    // instead of mutating the old one: the forward rewrite reads
    // the matched row's object_value after the replace returns, and
    // an in-place edit would rewrite the edit record's before.
    const facts: Array<Record<string, unknown>> = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "weekly fee of $100/week",
        object_entity_id: null,
        source_text: "Our weekly rate is $100/week."
      }
    ];
    const harness = makeHarness({
      getConflict: vi.fn(async () => conflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Pricing", content: "Our weekly rate is $150/week." }],
        total_chars: 30
      })),
      replaceFact: vi.fn(async (_biz: string, args: Record<string, unknown>) => {
        const row = facts[0];
        if (row) {
          facts[0] = {
            ...row,
            object_value: args.objectValue as string,
            source_text: args.sourceText as string
          };
        }
        return { factId: "fact-2", retired: 1, inserted: true };
      })
    });
    (harness.state.flowDef.steps as Array<Record<string, unknown>>)[0]!.body =
      "Our weekly rate is $100/week.";
    harness.state.facts = facts;
    const resolved = await resolveConflict(BIZ, "conflict-1", "$150/week", ACTOR, harness.deps);
    expect(resolved.ok).toBe(true);
    const flowEdit = resolved.edits.find((edit) => edit.ref.kind === "flow");
    expect(flowEdit?.status).toBe("rewritten");
    expect(flowEdit?.before).toBe("Our weekly rate is $100/week.");
    expect(flowEdit?.after).toBe("Our weekly rate is $150/week.");
    const factEdit = resolved.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.before).toBe("weekly fee of $100/week");
    expect(factEdit?.after).toBe("weekly fee of $150/week");
    const resolution = harness.deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const resolvedRow: KnowledgeConflictRow = {
      ...conflict,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...harness.deps, getConflict: vi.fn(async () => resolvedRow) };
    undoDeps.reopen.mockRejectedValueOnce(new Error("reopen failed"));
    const first = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(first.ok).toBe(false);
    expect(first.edits.map((e) => e.status)).toEqual(["rewritten", "rewritten"]);
    expect(
      (harness.state.flowDef.steps as Array<Record<string, unknown>>)[0]!.body
    ).toBe("Our weekly rate is $100/week.");
    expect(harness.state.facts[0]?.object_value).toBe("weekly fee of $100/week");
    // The reverts wrote, so the vault is scheduled even though the
    // reopen failed. (One call already happened on the resolve.)
    expect(harness.deps.scheduleVault).toHaveBeenCalledTimes(2);

    const second = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(second.ok).toBe(true);
    expect(second.edits.map((e) => e.status)).toEqual(["rewritten", "rewritten"]);
    expect(second.edits.map((e) => e.reason)).toEqual([
      "This location was already put back, so there was nothing left to undo.",
      "This location was already put back, so there was nothing left to undo."
    ]);
    expect(undoDeps.reopen).toHaveBeenCalledTimes(2);
    expect(harness.deps.scheduleVault).toHaveBeenCalledTimes(3);
  });

  it("records a source_text-only memory fact already holding the confirmed value as unchanged", async () => {
    // Round 31: the retry after a partial confirm, the source_text
    // shape. The fact already holds "$150/week" in its source text
    // from an earlier rewrite ("Premium" object value, excerpt only
    // in source_text), so the excerpt is gone and the confirmed value
    // is in place. The already-holds check must match on source_text
    // too, or the retry fails with "The fact changed since
    // detection". This also covers the source_text arms of that
    // check, which no other test evaluates.
    const factConflict: KnowledgeConflictRow = {
      ...kypConflict(),
      values: [
        {
          displayValue: "$100/week",
          displayValues: ["$100/week"],
          normalized: (100 * 52) / 12,
          locations: [
            {
              source: "memory_fact",
              location: "memory fact weekly_price",
              excerpt: "$100/week",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "weekly_price",
                subjectEntityId: "entity-1"
              }
            }
          ]
        },
        {
          displayValue: "$150/week",
          displayValues: ["$150/week"],
          normalized: (150 * 52) / 12,
          locations: [
            { source: "identity", location: "identity.md", excerpt: "$150/week", ref: { kind: "identity" } }
          ]
        }
      ]
    };
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Pricing", content: "Our weekly rate is $150/week." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "Premium",
        object_entity_id: null,
        source_text: "The premium plan costs $150/week."
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "$150/week", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).not.toHaveBeenCalled();
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("unchanged");
    expect(factEdit?.before).toBe("$150/week");
    expect(factEdit?.after).toBe("$150/week");
  });

  it("records a memory fact with no object value already holding the confirmed value as unchanged", async () => {
    // Round 31: the same already-holds match with no object value:
    // the confirmed value lives only in source_text. This also
    // covers the null object_value arm of that check, which no other
    // test evaluates.
    const factConflict: KnowledgeConflictRow = {
      ...kypConflict(),
      values: [
        {
          displayValue: "$100/week",
          displayValues: ["$100/week"],
          normalized: (100 * 52) / 12,
          locations: [
            {
              source: "memory_fact",
              location: "memory fact weekly_price",
              excerpt: "$100/week",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "weekly_price",
                subjectEntityId: "entity-1"
              }
            }
          ]
        },
        {
          displayValue: "$150/week",
          displayValues: ["$150/week"],
          normalized: (150 * 52) / 12,
          locations: [
            { source: "identity", location: "identity.md", excerpt: "$150/week", ref: { kind: "identity" } }
          ]
        }
      ]
    };
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Pricing", content: "Our weekly rate is $150/week." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: null,
        object_entity_id: null,
        source_text: "The premium plan costs $150/week."
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "$150/week", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).not.toHaveBeenCalled();
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("unchanged");
    expect(factEdit?.before).toBe("$150/week");
    expect(factEdit?.after).toBe("$150/week");
  });

  it("records a memory fact with no source text already holding the confirmed value as unchanged", async () => {
    // Round 31: the same already-holds match, the other null arm:
    // the confirmed value lives in a longer object value and the
    // fact has no source text.
    const factConflict: KnowledgeConflictRow = {
      ...kypConflict(),
      values: [
        {
          displayValue: "$100/week",
          displayValues: ["$100/week"],
          normalized: (100 * 52) / 12,
          locations: [
            {
              source: "memory_fact",
              location: "memory fact weekly_price",
              excerpt: "$100/week",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "weekly_price",
                subjectEntityId: "entity-1"
              }
            }
          ]
        },
        {
          displayValue: "$150/week",
          displayValues: ["$150/week"],
          normalized: (150 * 52) / 12,
          locations: [
            { source: "identity", location: "identity.md", excerpt: "$150/week", ref: { kind: "identity" } }
          ]
        }
      ]
    };
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Pricing", content: "Our weekly rate is $150/week." }],
        total_chars: 30
      }))
    });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "weekly fee of $150/week",
        object_entity_id: null,
        source_text: null
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "$150/week", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).not.toHaveBeenCalled();
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("unchanged");
    expect(factEdit?.before).toBe("$150/week");
    expect(factEdit?.after).toBe("$150/week");
  });

  it("reports a non-Error reopen failure instead of throwing", async () => {
    // Round 31: the reopen-failure path stringifies a non-Error
    // throw. A string rejection must land in the failed result's
    // message, and the retry must still finish the undo.
    const { state, deps } = makeHarness();
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const resolvedRow: KnowledgeConflictRow = {
      ...kypConflict(),
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    undoDeps.reopen.mockRejectedValueOnce("reopen failed");
    const first = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(first.ok).toBe(false);
    expect(first.message).toContain("reopen failed");
    expect(first.edits.map((e) => e.status)).toEqual(["rewritten", "rewritten"]);
    expect(state.identityDoc).toContain("$100/week");
    expect(state.memoryDoc).toContain("$100/week");

    const second = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(second.ok).toBe(true);
    expect(deps.reopen).toHaveBeenCalledTimes(2);
  });

  it("reopens a resolution with no rewritten edits without scheduling the vault on a failed reopen", async () => {
    // Round 31: the reopen-failure path schedules the vault only
    // when a revert wrote something. A resolution whose locations
    // all already agreed has no rewritten edits, so a throwing
    // reopen must not schedule the vault, and the retry must still
    // reopen. This also covers the no-rewrite arm of that guard.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      values: [
        {
          displayValue: "$200/week",
          displayValues: ["$200/week"],
          normalized: (200 * 52) / 12,
          locations: [
            { source: "identity", location: "identity.md", excerpt: "$200/week", ref: { kind: "identity" } },
            { source: "memory", location: "memory.md", excerpt: "$200/week", ref: { kind: "memory" } },
            {
              source: "flow",
              location: "flow KYP Leads, step send_sms (send_sms)",
              excerpt: "$200/week",
              ref: {
                kind: "flow",
                flowId: FLOW_ID,
                flowName: "KYP Leads",
                stepId: "send_sms",
                field: "body"
              }
            }
          ]
        }
      ]
    };
    const harness = makeHarness({
      getConflict: vi.fn(async () => conflict),
      readKnowledge: vi.fn(async () => ({
        sections: [{ index: 0, heading: "Pricing", content: "Our weekly rate is $200/week." }],
        total_chars: 30
      }))
    });
    harness.state.memoryDoc = "The owner confirmed the price is $200/week.";
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps);
    expect(resolved.ok).toBe(true);
    expect(resolved.edits.length).toBeGreaterThan(0);
    // Every spot already says the confirmed value, so nothing is
    // rewritten (the spots come back "skipped").
    expect(resolved.edits.every((edit) => edit.status !== "rewritten")).toBe(true);
    expect(harness.deps.scheduleVault).toHaveBeenCalledTimes(1);
    const resolution = harness.deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const resolvedRow: KnowledgeConflictRow = {
      ...conflict,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...harness.deps, getConflict: vi.fn(async () => resolvedRow) };
    undoDeps.reopen.mockRejectedValueOnce(new Error("reopen failed"));
    const first = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(first.ok).toBe(false);
    expect(first.edits).toEqual([]);
    // Nothing was written, so the vault is not scheduled on the
    // failed reopen. (One call already happened on the resolve.)
    expect(harness.deps.scheduleVault).toHaveBeenCalledTimes(1);

    const second = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(second.ok).toBe(true);
    expect(undoDeps.reopen).toHaveBeenCalledTimes(2);
    expect(harness.deps.scheduleVault).toHaveBeenCalledTimes(2);
  });

  it("fails the fact undo when the fact changed since the resolution", async () => {
    const factConflict: KnowledgeConflictRow = {
      ...kypConflict(),
      values: [
        {
          displayValue: "$100/week",
          displayValues: ["$100/week"],
          normalized: (100 * 52) / 12,
          locations: [
            {
              source: "memory_fact",
              location: "memory fact weekly_price",
              excerpt: "$100/week",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "weekly_price",
                subjectEntityId: "entity-1"
              }
            }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => factConflict) });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "$100/week",
        object_entity_id: null
      }
    ];
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps);
    expect(resolved.ok).toBe(true);
    const resolution = harness.deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "$300/week",
        object_entity_id: null
      }
    ];
    const resolvedRow: KnowledgeConflictRow = {
      ...factConflict,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...harness.deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(false);
    expect(undone.edits[0]?.status).toBe("failed");
    expect(undone.edits[0]?.reason).toContain("changed since the resolution");
    expect(harness.deps.reopen).not.toHaveBeenCalled();
  });

  it("fails the fact undo when the fact value is missing", async () => {
    const factConflict: KnowledgeConflictRow = {
      ...kypConflict(),
      values: [
        {
          displayValue: "$100/week",
          displayValues: ["$100/week"],
          normalized: (100 * 52) / 12,
          locations: [
            {
              source: "memory_fact",
              location: "memory fact weekly_price",
              excerpt: "$100/week",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "weekly_price",
                subjectEntityId: "entity-1"
              }
            }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => factConflict) });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "$100/week",
        object_entity_id: null
      }
    ];
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps);
    expect(resolved.ok).toBe(true);
    const resolution = harness.deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: null,
        object_entity_id: null
      }
    ];
    const resolvedRow: KnowledgeConflictRow = {
      ...factConflict,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...harness.deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(false);
    expect(undone.edits[0]?.status).toBe("failed");
    expect(harness.deps.reopen).not.toHaveBeenCalled();
  });

  it("fails the fact undo when the replacement still needs confirmation", async () => {
    const factConflict: KnowledgeConflictRow = {
      ...kypConflict(),
      values: [
        {
          displayValue: "$100/week",
          displayValues: ["$100/week"],
          normalized: (100 * 52) / 12,
          locations: [
            {
              source: "memory_fact",
              location: "memory fact weekly_price",
              excerpt: "$100/week",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "weekly_price",
                subjectEntityId: "entity-1"
              }
            }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => factConflict) });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "$100/week",
        object_entity_id: null
      }
    ];
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps);
    expect(resolved.ok).toBe(true);
    const resolution = harness.deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "$200/week",
        object_entity_id: null,
        // Round 31: the undo matches on the source text too, so the
        // simulated post-confirm row must carry the source text the
        // confirm wrote, like the live graph row does.
        source_text: "Owner-confirmed value: $200/week"
      }
    ];
    harness.deps.replaceFact.mockResolvedValue({ needsConfirmation: true } as never);
    const resolvedRow: KnowledgeConflictRow = {
      ...factConflict,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...harness.deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(false);
    expect(undone.edits[0]?.status).toBe("failed");
    expect(undone.edits[0]?.reason).toContain("needs confirmation");
    expect(harness.deps.reopen).not.toHaveBeenCalled();
  });

  it("leaves a nearby price in the same section untouched on confirm", async () => {
    const { state, deps } = makeHarness();
    // The section states the stale $100/week and, next to it, a $109/week
    // that is a different price, not another spelling of the stale value.
    state.identityDoc = "## Pricing\nOur weekly rate is $100/week, and the premium is $109/week.";
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(result.ok).toBe(true);
    expect(state.identityDoc).toBe(
      "## Pricing\nOur weekly rate is $200/week, and the premium is $109/week."
    );
  });

  it("rewrites both spellings of the stale value in one section", async () => {
    const { state, deps } = makeHarness();
    state.identityDoc = "## Pricing\nOur weekly rate is $100/week ($100 per week).";
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(result.ok).toBe(true);
    expect(state.identityDoc).toBe("## Pricing\nOur weekly rate is $200/week ($200/week).");
  });

  it("undoes chained edits to the same section in reverse order", async () => {
    const doc = "## Pricing\nOur weekly rate is $100/week, and the premium is $200/week.";
    const conflicts = detectConflicts([
      { source: "identity", location: "identity.md", text: doc, ref: { kind: "identity" } },
      {
        source: "flow",
        location: "flow KYP Leads, step send_sms (send_sms)",
        text: "Our weekly rate is $200/week.",
        ref: {
          kind: "flow",
          flowId: FLOW_ID,
          flowName: "KYP Leads",
          stepId: "send_sms",
          field: "body"
        }
      }
    ]);
    expect(conflicts).toHaveLength(1);
    const detected = conflicts[0] as NonNullable<(typeof conflicts)[number]>;
    const chained: KnowledgeConflictRow = { ...kypConflict(), values: detected.values };
    const { state, deps } = makeHarness({ getConflict: vi.fn(async () => chained) });
    state.identityDoc = doc;
    const resolved = await resolveConflict(BIZ, "conflict-1", "$150/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    expect(state.identityDoc).toBe(
      "## Pricing\nOur weekly rate is $150/week, and the premium is $150/week."
    );
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    expect(resolution.edits.filter((e) => e.status === "rewritten")).toHaveLength(3);
    const resolvedRow: KnowledgeConflictRow = {
      ...chained,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(true);
    expect(state.identityDoc).toBe(doc);
    const step = (state.flowDef.steps as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    expect(step.body).toBe("Our weekly rate is $200/week.");
    expect(deps.reopen).toHaveBeenCalledWith("conflict-1");
  });

  it("undoes two sections that rewrote to the same body into their own section, not the first match", async () => {
    // Bugbot (round 32, c7A7KuA): identity undos picked a section by
    // comparing its body to edit.after, not by section index. When
    // two sections end up with the same body, reverse-order undo
    // writes each edit's before into the first match, swapping
    // distinct prior text. The rewrite records the section index in
    // the edit ref, so the undo writes each before back to its own
    // section. On the parent head the two spellings come back
    // swapped: Pricing ends up with the spaced spelling and Details
    // with the plain one.
    const doc = "## Pricing\nRate $100/week.\n## Details\nRate $100 / week.";
    const conflicts = detectConflicts([
      { source: "identity", location: "identity.md", text: doc, ref: { kind: "identity" } },
      {
        source: "flow",
        location: "flow KYP Leads, step send_sms (send_sms)",
        text: "Our weekly rate is $200/week.",
        ref: {
          kind: "flow",
          flowId: FLOW_ID,
          flowName: "KYP Leads",
          stepId: "send_sms",
          field: "body"
        }
      }
    ]);
    expect(conflicts).toHaveLength(1);
    const detected = conflicts[0] as NonNullable<(typeof conflicts)[number]>;
    const twin: KnowledgeConflictRow = { ...kypConflict(), values: detected.values };
    const { state, deps } = makeHarness({ getConflict: vi.fn(async () => twin) });
    state.identityDoc = doc;
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    expect(state.identityDoc).toBe("## Pricing\nRate $200/week.\n## Details\nRate $200/week.");
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const identityEdits = resolution.edits.filter(
      (e) => e.ref.kind === "identity" && e.status === "rewritten"
    );
    expect(identityEdits).toHaveLength(2);
    expect(identityEdits.map((e) => (e.ref as { sectionIndex?: number }).sectionIndex)).toEqual([
      0, 1
    ]);
    const resolvedRow: KnowledgeConflictRow = {
      ...twin,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(true);
    expect(state.identityDoc).toBe(doc);
    expect(deps.reopen).toHaveBeenCalledWith("conflict-1");
  });

  it("undoes two memory sections that rewrote to the same body into their own section", async () => {
    // Bugbot (round 32, c7A7KuA): the soul/memory undo has the same
    // body-match defect as the identity undo: the section is picked
    // by body, so twin sections swap their prior text on a
    // reverse-order undo. The doc rewrite records the section index
    // too.
    const doc = "## Notes\nRate $100/week.\n## More\nRate $100 / week.";
    const conflicts = detectConflicts([
      { source: "memory", location: "memory.md", text: doc, ref: { kind: "memory" } },
      {
        source: "flow",
        location: "flow KYP Leads, step send_sms (send_sms)",
        text: "Our weekly rate is $200/week.",
        ref: {
          kind: "flow",
          flowId: FLOW_ID,
          flowName: "KYP Leads",
          stepId: "send_sms",
          field: "body"
        }
      }
    ]);
    expect(conflicts).toHaveLength(1);
    const detected = conflicts[0] as NonNullable<(typeof conflicts)[number]>;
    const twin: KnowledgeConflictRow = { ...kypConflict(), values: detected.values };
    const { state, deps } = makeHarness({ getConflict: vi.fn(async () => twin) });
    state.memoryDoc = doc;
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    expect(state.memoryDoc).toBe("## Notes\nRate $200/week.\n## More\nRate $200/week.");
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const memoryEdits = resolution.edits.filter(
      (e) => e.ref.kind === "memory" && e.status === "rewritten"
    );
    expect(memoryEdits).toHaveLength(2);
    expect(memoryEdits.map((e) => (e.ref as { sectionIndex?: number }).sectionIndex)).toEqual([
      0, 1
    ]);
    const resolvedRow: KnowledgeConflictRow = {
      ...twin,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(true);
    expect(state.memoryDoc).toBe(doc);
    expect(deps.reopen).toHaveBeenCalledWith("conflict-1");
  });

  it("refuses an undo when two sections share a body and the record carries no section index", async () => {
    // Bugbot (round 32, c7A7KuA): records written before the section
    // index was recorded have no index to trust, so a body search
    // that matches more than one section must refuse to guess which
    // one to restore, instead of writing the before text into the
    // first match. The doc is left untouched and the resolution stays
    // in place.
    const doc = "## Pricing\nRate $100/week.\n## Details\nRate $100 / week.";
    const conflicts = detectConflicts([
      { source: "identity", location: "identity.md", text: doc, ref: { kind: "identity" } },
      {
        source: "flow",
        location: "flow KYP Leads, step send_sms (send_sms)",
        text: "Our weekly rate is $200/week.",
        ref: {
          kind: "flow",
          flowId: FLOW_ID,
          flowName: "KYP Leads",
          stepId: "send_sms",
          field: "body"
        }
      }
    ]);
    expect(conflicts).toHaveLength(1);
    const detected = conflicts[0] as NonNullable<(typeof conflicts)[number]>;
    const twin: KnowledgeConflictRow = { ...kypConflict(), values: detected.values };
    const { state, deps } = makeHarness({ getConflict: vi.fn(async () => twin) });
    state.identityDoc = doc;
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    // Strip the recorded index, as a record written before round 32.
    const oldResolution: ConflictResolution = {
      ...resolution,
      edits: resolution.edits.map((edit) =>
        edit.ref.kind === "identity"
          ? { ...edit, ref: { kind: "identity" as const } }
          : edit
      )
    };
    const resolvedRow: KnowledgeConflictRow = {
      ...twin,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution: oldResolution
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(false);
    expect(undone.message).toContain("stays in place");
    expect(state.identityDoc).toBe("## Pricing\nRate $200/week.\n## Details\nRate $200/week.");
    expect(deps.reopen).not.toHaveBeenCalled();
  });

  it("restores each section by heading identity when a section is inserted before them", async () => {
    // Bugbot (round 33, c7A-feV): the recorded section index is a
    // position in document order, so inserting a section before the
    // rewritten ones shifts every later position and the undo writes
    // into the wrong section. The rewrite records the section heading
    // plus which occurrence of that heading it was, so the undo finds
    // the same section by heading identity. On the parent head the
    // insert shifts Pricing to index 1 and Details to index 2, and
    // the index-based undo writes Pricing's before text into Details.
    const doc = "## Pricing\nRate $100/week.\n## Details\nRate $100 / week.";
    const conflicts = detectConflicts([
      { source: "identity", location: "identity.md", text: doc, ref: { kind: "identity" } },
      {
        source: "flow",
        location: "flow KYP Leads, step send_sms (send_sms)",
        text: "Our weekly rate is $200/week.",
        ref: {
          kind: "flow",
          flowId: FLOW_ID,
          flowName: "KYP Leads",
          stepId: "send_sms",
          field: "body"
        }
      }
    ]);
    expect(conflicts).toHaveLength(1);
    const detected = conflicts[0] as NonNullable<(typeof conflicts)[number]>;
    const twin: KnowledgeConflictRow = { ...kypConflict(), values: detected.values };
    const { state, deps } = makeHarness({ getConflict: vi.fn(async () => twin) });
    state.identityDoc = doc;
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    expect(state.identityDoc).toBe("## Pricing\nRate $200/week.\n## Details\nRate $200/week.");
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const identityEdits = resolution.edits.filter(
      (e) => e.ref.kind === "identity" && e.status === "rewritten"
    );
    expect(identityEdits).toHaveLength(2);
    expect(
      identityEdits.map((e) => (e.ref as { sectionHeading?: string }).sectionHeading)
    ).toEqual(["Pricing", "Details"]);
    expect(
      identityEdits.map((e) => (e.ref as { sectionHeadingOccurrence?: number }).sectionHeadingOccurrence)
    ).toEqual([0, 0]);
    // A section inserted before the rewritten ones shifts the positions.
    state.identityDoc =
      "## Intro\nWelcome.\n## Pricing\nRate $200/week.\n## Details\nRate $200/week.";
    const resolvedRow: KnowledgeConflictRow = {
      ...twin,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(true);
    expect(state.identityDoc).toBe(
      "## Intro\nWelcome.\n## Pricing\nRate $100/week.\n## Details\nRate $100 / week."
    );
    expect(deps.reopen).toHaveBeenCalledWith("conflict-1");
  });

  it("restores each section by heading identity when a section is deleted before them", async () => {
    // Bugbot (round 33, c7A-feV): deleting a section before the
    // rewritten ones shifts every later position down, so the undo
    // writes into the section that slid into the stored index. The
    // heading identity still names the right sections. On the parent
    // head the delete shifts Details to index 1, and the index-based
    // undo writes Pricing's before text into Details.
    const doc = "## Intro\nWelcome.\n## Pricing\nRate $100/week.\n## Details\nRate $100 / week.";
    const conflicts = detectConflicts([
      { source: "identity", location: "identity.md", text: doc, ref: { kind: "identity" } },
      {
        source: "flow",
        location: "flow KYP Leads, step send_sms (send_sms)",
        text: "Our weekly rate is $200/week.",
        ref: {
          kind: "flow",
          flowId: FLOW_ID,
          flowName: "KYP Leads",
          stepId: "send_sms",
          field: "body"
        }
      }
    ]);
    expect(conflicts).toHaveLength(1);
    const detected = conflicts[0] as NonNullable<(typeof conflicts)[number]>;
    const twin: KnowledgeConflictRow = { ...kypConflict(), values: detected.values };
    const { state, deps } = makeHarness({ getConflict: vi.fn(async () => twin) });
    state.identityDoc = doc;
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    expect(state.identityDoc).toBe(
      "## Intro\nWelcome.\n## Pricing\nRate $200/week.\n## Details\nRate $200/week."
    );
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const identityEdits = resolution.edits.filter(
      (e) => e.ref.kind === "identity" && e.status === "rewritten"
    );
    expect(identityEdits).toHaveLength(2);
    // The leading section is deleted, shifting the positions down.
    state.identityDoc = "## Pricing\nRate $200/week.\n## Details\nRate $200/week.";
    const resolvedRow: KnowledgeConflictRow = {
      ...twin,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(true);
    // Both sections are back to their own prior text. The deleted
    // Intro section stays deleted: the undo restores rewritten
    // sections, it does not resurrect one the owner removed.
    expect(state.identityDoc).toBe("## Pricing\nRate $100/week.\n## Details\nRate $100 / week.");
    expect(deps.reopen).toHaveBeenCalledWith("conflict-1");
  });

  it("refuses an undo when the heading identity is ambiguous", async () => {
    // Bugbot (round 33, c7A-feV): headings repeat, so a heading
    // identity without an occurrence can name more than one section.
    // The undo refuses instead of writing into whatever section the
    // stored index now points at. The record here is stripped of its
    // occurrence, as a record written by a version that recorded the
    // heading but not which occurrence it was.
    const doc = "## Pricing\nRate $100/week.\n## Pricing\nRate $100 / week.";
    const conflicts = detectConflicts([
      { source: "identity", location: "identity.md", text: doc, ref: { kind: "identity" } },
      {
        source: "flow",
        location: "flow KYP Leads, step send_sms (send_sms)",
        text: "Our weekly rate is $200/week.",
        ref: {
          kind: "flow",
          flowId: FLOW_ID,
          flowName: "KYP Leads",
          stepId: "send_sms",
          field: "body"
        }
      }
    ]);
    expect(conflicts).toHaveLength(1);
    const detected = conflicts[0] as NonNullable<(typeof conflicts)[number]>;
    const twin: KnowledgeConflictRow = { ...kypConflict(), values: detected.values };
    const { state, deps } = makeHarness({ getConflict: vi.fn(async () => twin) });
    state.identityDoc = doc;
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const identityEdits = resolution.edits.filter(
      (e) => e.ref.kind === "identity" && e.status === "rewritten"
    );
    expect(identityEdits).toHaveLength(2);
    expect(
      identityEdits.map((e) => (e.ref as { sectionHeadingOccurrence?: number }).sectionHeadingOccurrence)
    ).toEqual([0, 1]);
    const headingOnlyResolution: ConflictResolution = {
      ...resolution,
      edits: resolution.edits.map((edit) => {
        if (edit.ref.kind !== "identity") return edit;
        const { sectionHeadingOccurrence: _dropped, ...ref } = edit.ref as {
          sectionHeadingOccurrence?: number;
        } & ConflictLocationRef;
        return { ...edit, ref };
      })
    };
    const resolvedRow: KnowledgeConflictRow = {
      ...twin,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution: headingOnlyResolution
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(false);
    expect(undone.message).toContain("stays in place");
    expect(state.identityDoc).toBe("## Pricing\nRate $200/week.\n## Pricing\nRate $200/week.");
    expect(deps.reopen).not.toHaveBeenCalled();
  });

  it("restores by heading identity when the record carries a heading but no occurrence and the heading is unique", async () => {
    // A heading-only record (no occurrence) still names its section
    // when the heading occurs exactly once in the document, so the
    // undo restores it instead of refusing.
    const doc = "## Pricing\nRate $100/week.\n## Details\nRate $100 / week.";
    const conflicts = detectConflicts([
      { source: "identity", location: "identity.md", text: doc, ref: { kind: "identity" } },
      {
        source: "flow",
        location: "flow KYP Leads, step send_sms (send_sms)",
        text: "Our weekly rate is $200/week.",
        ref: {
          kind: "flow",
          flowId: FLOW_ID,
          flowName: "KYP Leads",
          stepId: "send_sms",
          field: "body"
        }
      }
    ]);
    expect(conflicts).toHaveLength(1);
    const detected = conflicts[0] as NonNullable<(typeof conflicts)[number]>;
    const twin: KnowledgeConflictRow = { ...kypConflict(), values: detected.values };
    const { state, deps } = makeHarness({ getConflict: vi.fn(async () => twin) });
    state.identityDoc = doc;
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const headingOnlyResolution: ConflictResolution = {
      ...resolution,
      edits: resolution.edits.map((edit) => {
        if (edit.ref.kind !== "identity") return edit;
        const { sectionHeadingOccurrence: _dropped, ...ref } = edit.ref as {
          sectionHeadingOccurrence?: number;
        } & ConflictLocationRef;
        return { ...edit, ref };
      })
    };
    const resolvedRow: KnowledgeConflictRow = {
      ...twin,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution: headingOnlyResolution
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(true);
    expect(state.identityDoc).toBe(doc);
    expect(deps.reopen).toHaveBeenCalledWith("conflict-1");
  });

  it("refuses an undo when the section heading changed since the resolution", async () => {
    // Bugbot (round 33, c7A-feV): the heading identity is missing
    // when the section was renamed, so the undo refuses instead of
    // writing into whatever section now sits at the stored index.
    // The other section still restores; the resolution stays in place.
    const doc = "## Pricing\nRate $100/week.\n## Details\nRate $100 / week.";
    const conflicts = detectConflicts([
      { source: "identity", location: "identity.md", text: doc, ref: { kind: "identity" } },
      {
        source: "flow",
        location: "flow KYP Leads, step send_sms (send_sms)",
        text: "Our weekly rate is $200/week.",
        ref: {
          kind: "flow",
          flowId: FLOW_ID,
          flowName: "KYP Leads",
          stepId: "send_sms",
          field: "body"
        }
      }
    ]);
    expect(conflicts).toHaveLength(1);
    const detected = conflicts[0] as NonNullable<(typeof conflicts)[number]>;
    const twin: KnowledgeConflictRow = { ...kypConflict(), values: detected.values };
    const { state, deps } = makeHarness({ getConflict: vi.fn(async () => twin) });
    state.identityDoc = doc;
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    // The Pricing section was renamed after the resolution.
    state.identityDoc = "## Rates\nRate $200/week.\n## Details\nRate $200/week.";
    const resolvedRow: KnowledgeConflictRow = {
      ...twin,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(false);
    expect(undone.message).toContain("stays in place");
    expect(state.identityDoc).toBe("## Rates\nRate $200/week.\n## Details\nRate $100 / week.");
    expect(deps.reopen).not.toHaveBeenCalled();
  });

  it("refuses an undo when a heading-only record names a section that is gone", async () => {
    // A heading-only record (no occurrence) whose heading matches no
    // section anymore refuses, instead of falling back to the stored
    // index or a body search.
    const doc = "## Pricing\nRate $100/week.\n## Details\nRate $100 / week.";
    const conflicts = detectConflicts([
      { source: "identity", location: "identity.md", text: doc, ref: { kind: "identity" } },
      {
        source: "flow",
        location: "flow KYP Leads, step send_sms (send_sms)",
        text: "Our weekly rate is $200/week.",
        ref: {
          kind: "flow",
          flowId: FLOW_ID,
          flowName: "KYP Leads",
          stepId: "send_sms",
          field: "body"
        }
      }
    ]);
    expect(conflicts).toHaveLength(1);
    const detected = conflicts[0] as NonNullable<(typeof conflicts)[number]>;
    const twin: KnowledgeConflictRow = { ...kypConflict(), values: detected.values };
    const { state, deps } = makeHarness({ getConflict: vi.fn(async () => twin) });
    state.identityDoc = doc;
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const headingOnlyResolution: ConflictResolution = {
      ...resolution,
      edits: resolution.edits.map((edit) => {
        if (edit.ref.kind !== "identity") return edit;
        const { sectionHeadingOccurrence: _dropped, ...ref } = edit.ref as {
          sectionHeadingOccurrence?: number;
        } & ConflictLocationRef;
        return { ...edit, ref };
      })
    };
    // The Pricing section was renamed after the resolution.
    state.identityDoc = "## Rates\nRate $200/week.\n## Details\nRate $200/week.";
    const resolvedRow: KnowledgeConflictRow = {
      ...twin,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution: headingOnlyResolution
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(false);
    expect(undone.message).toContain("stays in place");
    expect(state.identityDoc).toBe("## Rates\nRate $200/week.\n## Details\nRate $100 / week.");
    expect(deps.reopen).not.toHaveBeenCalled();
  });

  it("lets a retry finish after an identity spot was already put back", async () => {
    // A second undo of the same resolution finds every section
    // already saying edit.before through the heading identity, so it
    // reports already put back and reopens instead of failing.
    const doc = "## Pricing\nRate $100/week.\n## Details\nRate $100 / week.";
    const conflicts = detectConflicts([
      { source: "identity", location: "identity.md", text: doc, ref: { kind: "identity" } },
      {
        source: "flow",
        location: "flow KYP Leads, step send_sms (send_sms)",
        text: "Our weekly rate is $200/week.",
        ref: {
          kind: "flow",
          flowId: FLOW_ID,
          flowName: "KYP Leads",
          stepId: "send_sms",
          field: "body"
        }
      }
    ]);
    expect(conflicts).toHaveLength(1);
    const detected = conflicts[0] as NonNullable<(typeof conflicts)[number]>;
    const twin: KnowledgeConflictRow = { ...kypConflict(), values: detected.values };
    const { state, deps } = makeHarness({ getConflict: vi.fn(async () => twin) });
    state.identityDoc = doc;
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const resolvedRow: KnowledgeConflictRow = {
      ...twin,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(true);
    expect(state.identityDoc).toBe(doc);
    const retried = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(retried.ok).toBe(true);
    expect(state.identityDoc).toBe(doc);
    expect(deps.reopen).toHaveBeenCalledTimes(2);
  });

  /** Strip the heading identity from one kind's edits, as a record written
      before round 33: the section index stays, the heading does not. */
  function stripSectionHeading(
    resolution: ConflictResolution,
    kind: "identity" | "memory" | "soul"
  ): ConflictResolution {
    return {
      ...resolution,
      edits: resolution.edits.map((edit) => {
        if (edit.ref.kind !== kind) return edit;
        const { sectionHeading: _heading, sectionHeadingOccurrence: _occurrence, ...ref } =
          edit.ref as {
            sectionHeading?: string | null;
            sectionHeadingOccurrence?: number;
          } & ConflictLocationRef;
        return { ...edit, ref };
      })
    };
  }

  it("refuses a memory undo when the heading identity is ambiguous", async () => {
    // The soul/memory ambiguous branch: headings repeat, so a heading
    // identity without an occurrence can name more than one section,
    // and the undo refuses instead of guessing.
    const doc = "## Notes\nRate $100/week.\n## Notes\nRate $100 / week.";
    const conflicts = detectConflicts([
      { source: "memory", location: "memory.md", text: doc, ref: { kind: "memory" } },
      {
        source: "flow",
        location: "flow KYP Leads, step send_sms (send_sms)",
        text: "Our weekly rate is $200/week.",
        ref: {
          kind: "flow",
          flowId: FLOW_ID,
          flowName: "KYP Leads",
          stepId: "send_sms",
          field: "body"
        }
      }
    ]);
    expect(conflicts).toHaveLength(1);
    const detected = conflicts[0] as NonNullable<(typeof conflicts)[number]>;
    const twin: KnowledgeConflictRow = { ...kypConflict(), values: detected.values };
    const { state, deps } = makeHarness({ getConflict: vi.fn(async () => twin) });
    state.memoryDoc = doc;
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const memoryEdits = resolution.edits.filter(
      (e) => e.ref.kind === "memory" && e.status === "rewritten"
    );
    expect(memoryEdits).toHaveLength(2);
    expect(
      memoryEdits.map((e) => (e.ref as { sectionHeadingOccurrence?: number }).sectionHeadingOccurrence)
    ).toEqual([0, 1]);
    const headingOnlyResolution: ConflictResolution = {
      ...resolution,
      edits: resolution.edits.map((edit) => {
        if (edit.ref.kind !== "memory") return edit;
        const { sectionHeadingOccurrence: _dropped, ...ref } = edit.ref as {
          sectionHeadingOccurrence?: number;
        } & ConflictLocationRef;
        return { ...edit, ref };
      })
    };
    const resolvedRow: KnowledgeConflictRow = {
      ...twin,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution: headingOnlyResolution
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(false);
    expect(undone.message).toContain("stays in place");
    expect(state.memoryDoc).toBe("## Notes\nRate $200/week.\n## Notes\nRate $200/week.");
    expect(deps.reopen).not.toHaveBeenCalled();
  });

  it("restores by section index when the record predates heading identity, and lets a retry finish", async () => {
    // Records written before round 33 carry a section index but no
    // heading. The undo still trusts the index while the section
    // there holds the rewritten text, and a retry finds the spot
    // already put back through the same index path.
    const doc = "## Pricing\nRate $100/week.\n## Details\nRate $100 / week.";
    const conflicts = detectConflicts([
      { source: "identity", location: "identity.md", text: doc, ref: { kind: "identity" } },
      {
        source: "flow",
        location: "flow KYP Leads, step send_sms (send_sms)",
        text: "Our weekly rate is $200/week.",
        ref: {
          kind: "flow",
          flowId: FLOW_ID,
          flowName: "KYP Leads",
          stepId: "send_sms",
          field: "body"
        }
      }
    ]);
    expect(conflicts).toHaveLength(1);
    const detected = conflicts[0] as NonNullable<(typeof conflicts)[number]>;
    const twin: KnowledgeConflictRow = { ...kypConflict(), values: detected.values };
    const { state, deps } = makeHarness({ getConflict: vi.fn(async () => twin) });
    state.identityDoc = doc;
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const legacyResolution = stripSectionHeading(resolution, "identity");
    const identityEdits = legacyResolution.edits.filter(
      (e) => e.ref.kind === "identity" && e.status === "rewritten"
    );
    expect(identityEdits).toHaveLength(2);
    expect(identityEdits.map((e) => (e.ref as { sectionIndex?: number }).sectionIndex)).toEqual([
      0, 1
    ]);
    expect(
      identityEdits.map((e) => (e.ref as { sectionHeading?: string | null }).sectionHeading)
    ).toEqual([undefined, undefined]);
    const resolvedRow: KnowledgeConflictRow = {
      ...twin,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution: legacyResolution
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(true);
    expect(state.identityDoc).toBe(doc);
    const retried = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(retried.ok).toBe(true);
    expect(state.identityDoc).toBe(doc);
    expect(deps.reopen).toHaveBeenCalledTimes(2);
  });

  it("refuses a pre-heading record when the recorded section no longer matches", async () => {
    // A pre-round-33 record names its section only by index. When
    // the section at that index holds neither the rewritten text nor
    // the original, the undo refuses instead of writing anywhere.
    const doc = "## Pricing\nRate $100/week.\n## Details\nRate $100 / week.";
    const conflicts = detectConflicts([
      { source: "identity", location: "identity.md", text: doc, ref: { kind: "identity" } },
      {
        source: "flow",
        location: "flow KYP Leads, step send_sms (send_sms)",
        text: "Our weekly rate is $200/week.",
        ref: {
          kind: "flow",
          flowId: FLOW_ID,
          flowName: "KYP Leads",
          stepId: "send_sms",
          field: "body"
        }
      }
    ]);
    expect(conflicts).toHaveLength(1);
    const detected = conflicts[0] as NonNullable<(typeof conflicts)[number]>;
    const twin: KnowledgeConflictRow = { ...kypConflict(), values: detected.values };
    const { state, deps } = makeHarness({ getConflict: vi.fn(async () => twin) });
    state.identityDoc = doc;
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const resolvedRow: KnowledgeConflictRow = {
      ...twin,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution: stripSectionHeading(resolution, "identity")
    };
    state.identityDoc = "## Pricing\nSomething else.\n## Details\nSomething different.";
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(false);
    expect(undone.message).toContain("stays in place");
    expect(state.identityDoc).toBe("## Pricing\nSomething else.\n## Details\nSomething different.");
    expect(deps.reopen).not.toHaveBeenCalled();
  });

  it("lets a retry finish for a pre-heading record after a section was inserted before it", async () => {
    // The pre-round-33 missing-path fallback is scoped by the
    // recorded section: after an insert shifts the stored index, a
    // retry still finishes because the original section says
    // edit.before, while the index itself no longer points at it.
    const doc = "## Pricing\nRate $100/week.\n## Details\nRate $100 / week.";
    const conflicts = detectConflicts([
      { source: "identity", location: "identity.md", text: doc, ref: { kind: "identity" } },
      {
        source: "flow",
        location: "flow KYP Leads, step send_sms (send_sms)",
        text: "Our weekly rate is $200/week.",
        ref: {
          kind: "flow",
          flowId: FLOW_ID,
          flowName: "KYP Leads",
          stepId: "send_sms",
          field: "body"
        }
      }
    ]);
    expect(conflicts).toHaveLength(1);
    const detected = conflicts[0] as NonNullable<(typeof conflicts)[number]>;
    const twin: KnowledgeConflictRow = { ...kypConflict(), values: detected.values };
    const { state, deps } = makeHarness({ getConflict: vi.fn(async () => twin) });
    state.identityDoc = doc;
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const resolvedRow: KnowledgeConflictRow = {
      ...twin,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution: stripSectionHeading(resolution, "identity")
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(true);
    expect(state.identityDoc).toBe(doc);
    state.identityDoc =
      "## Intro\nWelcome.\n## Pricing\nRate $100/week.\n## Details\nRate $100 / week.";
    const retried = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(retried.ok).toBe(true);
    expect(state.identityDoc).toBe(
      "## Intro\nWelcome.\n## Pricing\nRate $100/week.\n## Details\nRate $100 / week."
    );
    expect(deps.reopen).toHaveBeenCalledTimes(2);
  });

  it("lets a retry finish for a pre-heading memory record after a section was inserted before it", async () => {
    // The same missing-path fallback for a pre-round-33 memory
    // record: the insert shifts the stored index, but the retry
    // finishes because the original memory section already says
    // edit.before.
    const doc = "## Notes\nRate $100/week.\n## More\nRate $100 / week.";
    const conflicts = detectConflicts([
      { source: "memory", location: "memory.md", text: doc, ref: { kind: "memory" } },
      {
        source: "flow",
        location: "flow KYP Leads, step send_sms (send_sms)",
        text: "Our weekly rate is $200/week.",
        ref: {
          kind: "flow",
          flowId: FLOW_ID,
          flowName: "KYP Leads",
          stepId: "send_sms",
          field: "body"
        }
      }
    ]);
    expect(conflicts).toHaveLength(1);
    const detected = conflicts[0] as NonNullable<(typeof conflicts)[number]>;
    const twin: KnowledgeConflictRow = { ...kypConflict(), values: detected.values };
    const { state, deps } = makeHarness({ getConflict: vi.fn(async () => twin) });
    state.memoryDoc = doc;
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const resolvedRow: KnowledgeConflictRow = {
      ...twin,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution: stripSectionHeading(resolution, "memory")
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(true);
    expect(state.memoryDoc).toBe(doc);
    state.memoryDoc =
      "## Intro\nWelcome.\n## Notes\nRate $100/week.\n## More\nRate $100 / week.";
    const retried = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(retried.ok).toBe(true);
    expect(state.memoryDoc).toBe(
      "## Intro\nWelcome.\n## Notes\nRate $100/week.\n## More\nRate $100 / week."
    );
    expect(deps.reopen).toHaveBeenCalledTimes(2);
  });

  it("refuses a record with no index when no section still holds the rewritten text", async () => {
    // A record with neither a heading identity nor a section index
    // falls back to a body search. When no section holds the
    // rewritten text, the undo refuses instead of guessing.
    const doc = "## Pricing\nRate $100/week.\n## Details\nRate $100 / week.";
    const conflicts = detectConflicts([
      { source: "identity", location: "identity.md", text: doc, ref: { kind: "identity" } },
      {
        source: "flow",
        location: "flow KYP Leads, step send_sms (send_sms)",
        text: "Our weekly rate is $200/week.",
        ref: {
          kind: "flow",
          flowId: FLOW_ID,
          flowName: "KYP Leads",
          stepId: "send_sms",
          field: "body"
        }
      }
    ]);
    expect(conflicts).toHaveLength(1);
    const detected = conflicts[0] as NonNullable<(typeof conflicts)[number]>;
    const twin: KnowledgeConflictRow = { ...kypConflict(), values: detected.values };
    const { state, deps } = makeHarness({ getConflict: vi.fn(async () => twin) });
    state.identityDoc = doc;
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const oldResolution: ConflictResolution = {
      ...resolution,
      edits: resolution.edits.map((edit) =>
        edit.ref.kind === "identity"
          ? { ...edit, ref: { kind: "identity" as const } }
          : edit
      )
    };
    const resolvedRow: KnowledgeConflictRow = {
      ...twin,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution: oldResolution
    };
    state.identityDoc = "## Pricing\nSomething else.\n## Details\nSomething different.";
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(false);
    expect(undone.message).toContain("stays in place");
    expect(state.identityDoc).toBe("## Pricing\nSomething else.\n## Details\nSomething different.");
    expect(deps.reopen).not.toHaveBeenCalled();
  });

  it("refuses a pre-heading memory record when the recorded section no longer matches and nothing was put back", async () => {
    // The soul/memory side of the pre-round-33 missing path: the
    // recorded section holds neither the rewritten text nor the
    // original, and no other section says edit.before, so the
    // already-put-back check finds nothing and the undo refuses.
    const doc = "## Notes\nRate $100/week.\n## More\nRate $100 / week.";
    const conflicts = detectConflicts([
      { source: "memory", location: "memory.md", text: doc, ref: { kind: "memory" } },
      {
        source: "flow",
        location: "flow KYP Leads, step send_sms (send_sms)",
        text: "Our weekly rate is $200/week.",
        ref: {
          kind: "flow",
          flowId: FLOW_ID,
          flowName: "KYP Leads",
          stepId: "send_sms",
          field: "body"
        }
      }
    ]);
    expect(conflicts).toHaveLength(1);
    const detected = conflicts[0] as NonNullable<(typeof conflicts)[number]>;
    const twin: KnowledgeConflictRow = { ...kypConflict(), values: detected.values };
    const { state, deps } = makeHarness({ getConflict: vi.fn(async () => twin) });
    state.memoryDoc = doc;
    const resolved = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(resolved.ok).toBe(true);
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const resolvedRow: KnowledgeConflictRow = {
      ...twin,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution: stripSectionHeading(resolution, "memory")
    };
    state.memoryDoc = "## Notes\nSomething else.\n## More\nSomething different.";
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(false);
    expect(undone.message).toContain("stays in place");
    expect(state.memoryDoc).toBe("## Notes\nSomething else.\n## More\nSomething different.");
    expect(deps.reopen).not.toHaveBeenCalled();
  });

  it("leaves a spot that already says the confirmed value alone on retry", async () => {
    const { state, deps } = makeHarness();
    // A previous attempt already rewrote identity; memory and the flow
    // still say the old values.
    state.identityDoc = "## Pricing\nOur weekly rate is $200/week.";
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(result.ok).toBe(true);
    expect(result.edits.map((e) => e.status)).toEqual([
      "skipped",
      "rewritten",
      "skipped",
      "skipped"
    ]);
    expect(deps.markResolved).toHaveBeenCalledTimes(1);
    // Undo puts memory back, but never touches identity: the retry
    // never rewrote it, so there is no prior value to restore, and the
    // $200/week there may be the owner's own writing.
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const resolvedRow: KnowledgeConflictRow = {
      ...kypConflict(),
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(true);
    expect(state.identityDoc).toContain("$200/week");
    expect(state.memoryDoc).toContain("$100/week");
  });

  it("rewrites a memory fact whose price sits inside a longer value", async () => {
    const factConflict: KnowledgeConflictRow = {
      ...kypConflict(),
      values: [
        {
          displayValue: "$100/week",
          displayValues: ["$100/week"],
          normalized: (100 * 52) / 12,
          locations: [
            {
              source: "memory_fact",
              location: "memory fact weekly_price",
              excerpt: "$100/week",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "weekly_price",
                subjectEntityId: "entity-1"
              }
            }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => factConflict) });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "weekly fee of $100/week",
        object_entity_id: null
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    // Round 31 (lupe 4738218457): the rewrite replaces the stale
    // excerpt inside the longer value instead of overwriting the
    // whole value with the bare confirmed value.
    expect(factCall[1]).toMatchObject({ objectValue: "weekly fee of $200/week" });
    const factEdit = result.edits.find((edit) => edit.ref.kind === "memory_fact");
    expect(factEdit?.status).toBe("rewritten");
    expect(factEdit?.before).toBe("weekly fee of $100/week");
    expect(factEdit?.after).toBe("weekly fee of $200/week");
  });

  it("rewrites non-money excerpts by their literal text", async () => {
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8am-6pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Open 9am-5pm.";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "9am-5pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.memoryDoc).toBe("Open 9am-5pm.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the weekday sentence when the same hours string names two days", async () => {
    // Round 8 (lk7a): the weekday hours are 9am-5pm and Saturday hours
    // are 9am-5pm too. Confirming 8am-6pm for weekdays must rewrite
    // only the sentence carrying the weekday qualifier; the Saturday
    // sentence states the same hours string for a different day and
    // must survive byte-for-byte. On the parent head the whole-section
    // replace rewrites both.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours:weekday",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8am-6pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Weekdays 9am-5pm. Saturday 9am-5pm";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Weekdays 8am-6pm. Saturday 9am-5pm");
    expect(harness.state.memoryDoc).toBe("Open 8am-6pm.");
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("rewritten");
    expect(identityEdit?.before).toBe("Weekdays 9am-5pm. Saturday 9am-5pm");
    expect(identityEdit?.after).toBe("Weekdays 8am-6pm. Saturday 9am-5pm");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites both spellings in the one weekday sentence and leaves Saturday alone", async () => {
    // Round 8 (lk7a): the weekday sentence states the hours twice, so
    // the excerpt occurs twice in one qualifying sentence. Both are the
    // weekday hours and both are rewritten; the Saturday sentence is
    // still left alone. The duplicate occurrence is one sentence, not
    // two candidates, so the rewrite is not ambiguous.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours:weekday",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8am-6pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Weekdays are 9am-5pm, open 9am-5pm. Saturday 9am-5pm.";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe(
      "Weekdays are 8am-6pm, open 8am-6pm. Saturday 9am-5pm."
    );
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the day segment when one sentence states the same hours for two days", async () => {
    // Follow-up (lk7a, nJEx, nJ9z): the weekday and Saturday hours are
    // the same string in one comma-joined sentence. Confirming 8am-6pm
    // for weekdays must rewrite only the segment naming the weekday;
    // the Saturday segment states the same hours for a different day
    // and must survive byte-for-byte. On the parent head the
    // replaceAll inside the pinned sentence rewrites both.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours:weekday",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8am-6pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Mon-Fri 9am-5pm, Sat 9am-5pm";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Mon-Fri 8am-6pm, Sat 9am-5pm");
    expect(harness.state.memoryDoc).toBe("Open 8am-6pm.");
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("rewritten");
    expect(identityEdit?.before).toBe("Mon-Fri 9am-5pm, Sat 9am-5pm");
    expect(identityEdit?.after).toBe("Mon-Fri 8am-6pm, Sat 9am-5pm");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the weekday occurrence in the brief's Weekdays and Saturday sentence", async () => {
    // Round 30 (item 1): the brief's sentence states the same hours
    // for two days in one sentence, with the day words spelled out
    // ("Weekdays" and "Saturday") rather than abbreviated. Confirming
    // the weekday fact to 8am-6pm must change only the weekday
    // occurrence; Saturday must stay 9am-5pm. This pins the word-form
    // variant of the Mon-Fri and Sat test above.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours:weekday",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8am-6pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Weekdays 9am-5pm, Saturday 9am-5pm.";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Weekdays 8am-6pm, Saturday 9am-5pm.");
    expect(harness.state.memoryDoc).toBe("Open 8am-6pm.");
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("rewritten");
    expect(identityEdit?.before).toBe("Weekdays 9am-5pm, Saturday 9am-5pm.");
    expect(identityEdit?.after).toBe("Weekdays 8am-6pm, Saturday 9am-5pm.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the Saturday segment when one sentence states weekday and Saturday hours joined by and", async () => {
    // Round 15 (item 1, tS1d): detection splits "9am-5pm weekdays
    // and 10am-2pm Saturdays" into two segments, but rewrite still
    // used daySegments, which splits only on comma and semicolon, so
    // both ranges sat in one segment naming both days and a Saturday
    // confirm failed at that spot. With one shared segmenter, a
    // Saturday confirm rewrites only 10am-2pm and leaves 9am-5pm.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours:saturday",
      kind: "hours",
      values: [
        {
          displayValue: "10am-2pm",
          displayValues: ["10am-2pm"],
          normalized: "600-840",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "10am-2pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "9am-3pm",
          displayValues: ["9am-3pm"],
          normalized: "540-900",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "9am-3pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "We are open 9am-5pm weekdays and 10am-2pm Saturdays.";
    harness.state.memoryDoc = "Open 9am-3pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "9am-3pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("We are open 9am-5pm weekdays and 9am-3pm Saturdays.");
    expect(harness.state.memoryDoc).toBe("Open 9am-3pm.");
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("rewritten");
    expect(identityEdit?.before).toBe("We are open 9am-5pm weekdays and 10am-2pm Saturdays.");
    expect(identityEdit?.after).toBe("We are open 9am-5pm weekdays and 9am-3pm Saturdays.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the Saturday sentence when a weekend sentence states the same hours", async () => {
    // Round 17 (item 2): "Weekends 9am-5pm" states weekend hours,
    // not Saturday hours, so it is not a Saturday sentence and a
    // Saturday confirm rewrites only "Saturday 9am-5pm". On the
    // parent head the weekend sentence counts as a Saturday
    // sentence, so the confirm finds two spans and fails.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours:saturday",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "10am-2pm",
          displayValues: ["10am-2pm"],
          normalized: "600-840",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "10am-2pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Weekends 9am-5pm. Saturday 9am-5pm.";
    harness.state.memoryDoc = "Saturday 10am-2pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "10am-2pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Weekends 9am-5pm. Saturday 10am-2pm.");
    expect(harness.state.memoryDoc).toBe("Saturday 10am-2pm.");
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("rewritten");
    expect(identityEdit?.before).toBe("Weekends 9am-5pm. Saturday 9am-5pm.");
    expect(identityEdit?.after).toBe("Weekends 9am-5pm. Saturday 10am-2pm.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the Monday sentence when a weekday sentence states the same hours", async () => {
    // Round 17 (item 2): "Weekdays 9am-5pm" states weekday hours,
    // not Monday hours, so a Monday confirm rewrites only
    // "Monday 9am-5pm".
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours:monday",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "10am-2pm",
          displayValues: ["10am-2pm"],
          normalized: "600-840",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "10am-2pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Weekdays 9am-5pm. Monday 9am-5pm.";
    harness.state.memoryDoc = "Monday 10am-2pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "10am-2pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Weekdays 9am-5pm. Monday 10am-2pm.");
    expect(harness.state.memoryDoc).toBe("Monday 10am-2pm.");
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("rewritten");
    expect(identityEdit?.before).toBe("Weekdays 9am-5pm. Monday 9am-5pm.");
    expect(identityEdit?.after).toBe("Weekdays 9am-5pm. Monday 10am-2pm.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the day segment across a semicolon", async () => {
    // Follow-up (lk7a, nJEx, nJ9z): same two-days-one-sentence shape,
    // joined by a semicolon instead of a comma. Only the weekday
    // segment is rewritten; the Saturday segment is left alone.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours:weekday",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8am-6pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Mon-Fri 9am-5pm; Sat 9am-5pm";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Mon-Fri 8am-6pm; Sat 9am-5pm");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("fails when the one segment naming the day also names another day", async () => {
    // Follow-up (lk7a, nJEx, nJ9z): the stale hours sit in a segment
    // naming both the weekday and Saturday, so no replacement can
    // touch the weekday hours without rewriting Saturday too. The
    // location fails and the conflict stays open instead of guessing.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours:weekday",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8am-6pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Mon-Fri and Sat 9am-5pm.";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(harness.state.identityDoc).toBe("Mon-Fri and Sat 9am-5pm.");
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("failed");
    // Round 10 (item 4): the failure names the real cause, the segment
    // names two days, instead of claiming the source sentence moved.
    expect(identityEdit?.reason).toBe(
      "The hours sit in a segment naming two days, so the spot cannot be rewritten for one day alone and was left unchanged."
    );
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
  });

  it("rewrites only the Tue-Wed segment when a list follows a range with its own day", async () => {
    // Round 23 (item 1, lupe 681Ua0, Bugbot 681Vcc): Monday binds
    // the first range, so Tue and Wed state the second range's
    // hours. Confirming 6am-7am for Tuesday plus Wednesday must
    // rewrite only the segment stating those hours; Monday's
    // 9am-5pm must survive byte-for-byte. On the round 22 head the
    // binder gave hours:wednesday, so the confirm failed the spot
    // instead of rewriting it.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours:tuesday+wednesday",
      kind: "hours",
      values: [
        {
          displayValue: "10am-2pm",
          displayValues: ["10am-2pm"],
          normalized: "600-840",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "10am-2pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "6am-7am",
          displayValues: ["6am-7am"],
          normalized: "360-420",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "6am-7am", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Mon 9am-5pm, Tue, Wed 10am-2pm.";
    harness.state.memoryDoc = "Open 6am-7am.";
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Mon 9am-5pm, Tue, Wed 6am-7am.");
    expect(harness.state.memoryDoc).toBe("Open 6am-7am.");
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("rewritten");
    expect(identityEdit?.before).toBe("Mon 9am-5pm, Tue, Wed 10am-2pm.");
    expect(identityEdit?.after).toBe("Mon 9am-5pm, Tue, Wed 6am-7am.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the weekend segment when Sat and Sun follow the weekday range", async () => {
    // Round 23 (item 1): Mon-Fri binds the first range, so Sat and
    // Sun state the second range's hours. Confirming 6am-7am for
    // the weekend must leave the weekday 9am-5pm byte-identical.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours:weekend",
      kind: "hours",
      values: [
        {
          displayValue: "10am-2pm",
          displayValues: ["10am-2pm"],
          normalized: "600-840",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "10am-2pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "6am-7am",
          displayValues: ["6am-7am"],
          normalized: "360-420",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "6am-7am", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Mon-Fri 9am-5pm, Sat, Sun 10am-2pm.";
    harness.state.memoryDoc = "Open 6am-7am.";
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Mon-Fri 9am-5pm, Sat, Sun 6am-7am.");
    expect(harness.state.memoryDoc).toBe("Open 6am-7am.");
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("rewritten");
    expect(identityEdit?.before).toBe("Mon-Fri 9am-5pm, Sat, Sun 10am-2pm.");
    expect(identityEdit?.after).toBe("Mon-Fri 9am-5pm, Sat, Sun 6am-7am.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the Fri-Sat segment when the list follows a range with its own days", async () => {
    // Round 23 (item 1): Tue, Wed, and Thu bind the first range,
    // so Fri and Sat state the second range's hours. Confirming
    // 6am-7am for Friday plus Saturday must leave the Tue-Thu
    // 9am-5pm byte-identical.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours:friday+saturday",
      kind: "hours",
      values: [
        {
          displayValue: "10am-2pm",
          displayValues: ["10am-2pm"],
          normalized: "600-840",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "10am-2pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "6am-7am",
          displayValues: ["6am-7am"],
          normalized: "360-420",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "6am-7am", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Tue, Wed, Thu 9am-5pm, Fri, Sat 10am-2pm.";
    harness.state.memoryDoc = "Open 6am-7am.";
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Tue, Wed, Thu 9am-5pm, Fri, Sat 6am-7am.");
    expect(harness.state.memoryDoc).toBe("Open 6am-7am.");
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("rewritten");
    expect(identityEdit?.before).toBe("Tue, Wed, Thu 9am-5pm, Fri, Sat 10am-2pm.");
    expect(identityEdit?.after).toBe("Tue, Wed, Thu 9am-5pm, Fri, Sat 6am-7am.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the Saturday segment when the list heads the first range", async () => {
    // Round 23 (item 1): Monday, Wednesday, and Friday are one
    // list headed by the day beside the first range, so they all
    // bind 9am-5pm and Saturday keeps its own 10am-2pm.
    // Confirming 6am-7am for Saturday must leave the
    // Monday-Wednesday-Friday 9am-5pm byte-identical.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours:saturday",
      kind: "hours",
      values: [
        {
          displayValue: "10am-2pm",
          displayValues: ["10am-2pm"],
          normalized: "600-840",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "10am-2pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "6am-7am",
          displayValues: ["6am-7am"],
          normalized: "360-420",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "6am-7am", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Open 9am-5pm Monday, Wednesday, Friday, Sat 10am-2pm.";
    harness.state.memoryDoc = "Open 6am-7am.";
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Open 9am-5pm Monday, Wednesday, Friday, Sat 6am-7am.");
    expect(harness.state.memoryDoc).toBe("Open 6am-7am.");
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("rewritten");
    expect(identityEdit?.before).toBe("Open 9am-5pm Monday, Wednesday, Friday, Sat 10am-2pm.");
    expect(identityEdit?.after).toBe("Open 9am-5pm Monday, Wednesday, Friday, Sat 6am-7am.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the plain hours when the gym hours sit in the next sentence", async () => {
    // Round 25 (item 1, lupe 688N3h): main hours stated in the
    // first sentence make the gym range in the next sentence
    // secondary, so confirming 6am-7am for the plain hours must
    // leave the gym 9am-5pm byte-identical. Round 26 (item 1,
    // Bugbot 6897gN): the row is built from detection on the test
    // documents, and the gym range shares the main hours' excerpt
    // in a second section, so the rewrite must classify it against
    // the whole document, not one section at a time.
    const identityDoc = "## Hours\nOpen 9am-5pm.\n\n## Amenities\nGym 9am-5pm.";
    const memoryDoc = "## Hours\nOpen 6am-7am.";
    const conflict = detectedHoursConflict(identityDoc, memoryDoc, "hours");
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = identityDoc;
    harness.state.memoryDoc = memoryDoc;
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("## Hours\nOpen 6am-7am.\n\n## Amenities\nGym 9am-5pm.");
    expect(harness.state.memoryDoc).toBe(memoryDoc);
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("rewritten");
    expect(identityEdit?.before).toBe("Open 9am-5pm.\n");
    expect(identityEdit?.after).toBe("Open 6am-7am.\n");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the main hours when the gym section leads the document", async () => {
    // Round 26 (item 1, Bugbot 6897gN): the amenity section comes
    // first, so the main hours sit in the later section. Confirming
    // 6am-7am for the plain hours must still leave the gym 9am-5pm
    // byte-identical: the rewrite classifies it against the whole
    // document, not one section at a time.
    const identityDoc = "## Amenities\nGym 9am-5pm.\n\n## Hours\nOpen 9am-5pm.";
    const memoryDoc = "## Hours\nOpen 6am-7am.";
    const conflict = detectedHoursConflict(identityDoc, memoryDoc, "hours");
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = identityDoc;
    harness.state.memoryDoc = memoryDoc;
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("## Amenities\nGym 9am-5pm.\n\n## Hours\nOpen 6am-7am.");
    expect(harness.state.memoryDoc).toBe(memoryDoc);
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("rewritten");
    expect(identityEdit?.before).toBe("Open 9am-5pm.");
    expect(identityEdit?.after).toBe("Open 6am-7am.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the main hours when the stale hours live in memory.md", async () => {
    // Round 26 (item 1, Bugbot 6897gN): the same cross-section
    // shape through the memory.md path, which rebuilds the document
    // from its split sections. Confirming 6am-7am must leave the
    // gym 9am-5pm in memory.md's Amenities section byte-identical.
    const identityDoc = "## Hours\nOpen 6am-7am.";
    const memoryDoc = "## Hours\nOpen 9am-5pm.\n\n## Amenities\nGym 9am-5pm.";
    const conflict = detectedHoursConflict(identityDoc, memoryDoc, "hours");
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = identityDoc;
    harness.state.memoryDoc = memoryDoc;
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe(identityDoc);
    expect(harness.state.memoryDoc).toBe("## Hours\nOpen 6am-7am.\n\n## Amenities\nGym 9am-5pm.");
    const memoryEdit = result.edits.find((edit) => edit.ref.kind === "memory");
    expect(memoryEdit?.status).toBe("rewritten");
    expect(memoryEdit?.before).toBe("Open 9am-5pm.\n");
    expect(memoryEdit?.after).toBe("Open 6am-7am.\n");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the main hours when the stale hours live in soul.md", async () => {
    // Round 26 (item 1, Bugbot 6897gN): the same cross-section
    // shape through the soul.md path. Confirming 6am-7am must leave
    // the gym 9am-5pm in soul.md's Amenities section byte-identical.
    const identityDoc = "## Hours\nOpen 6am-7am.";
    const soulDoc = "## Hours\nOpen 9am-5pm.\n\n## Amenities\nGym 9am-5pm.";
    const conflict = detectedHoursConflict(identityDoc, "", "hours", soulDoc);
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = identityDoc;
    harness.state.memoryDoc = "";
    harness.state.soulDoc = soulDoc;
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe(identityDoc);
    expect(harness.state.memoryDoc).toBe("");
    expect(harness.state.soulDoc).toBe("## Hours\nOpen 6am-7am.\n\n## Amenities\nGym 9am-5pm.");
    const soulEdit = result.edits.find((edit) => edit.ref.kind === "soul");
    expect(soulEdit?.status).toBe("rewritten");
    expect(soulEdit?.before).toBe("Open 9am-5pm.\n");
    expect(soulEdit?.after).toBe("Open 6am-7am.\n");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the weekday range when delivery hours lead the sentence", async () => {
    // Round 25 (item 2): the "open Mon-Fri" segment states main
    // hours, so the delivery range before it is secondary and
    // confirming 6am-7am for the weekday must leave the delivery
    // range byte-identical. Round 26: the row is built from
    // detection on the test documents, and the delivery range shares
    // the main hours' excerpt, so the rewrite must pin the sentence
    // by its day binding instead of replacing every identical
    // hours string.
    const identityDoc = "Delivery 9am-5pm, open Mon-Fri 9am-5pm.";
    const memoryDoc = "Delivery 9am-5pm, open Mon-Fri 6am-7am.";
    const conflict = detectedHoursConflict(identityDoc, memoryDoc, "hours:weekday");
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = identityDoc;
    harness.state.memoryDoc = memoryDoc;
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Delivery 9am-5pm, open Mon-Fri 6am-7am.");
    expect(harness.state.memoryDoc).toBe(memoryDoc);
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("rewritten");
    expect(identityEdit?.before).toBe("Delivery 9am-5pm, open Mon-Fri 9am-5pm.");
    expect(identityEdit?.after).toBe("Delivery 9am-5pm, open Mon-Fri 6am-7am.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the Monday hours when the gym range sits in another section", async () => {
    // Round 27 (item 1, Bugbot 6897gN): the day path must classify
    // against the full document, like the plain-hours path since
    // round 26. The gym range in the Amenities section shares the
    // Monday excerpt, but the full-document binding marks it
    // skipped, so confirming 6am-7am for Monday must leave the gym
    // 9am-5pm byte-identical. The row is built from detection on
    // document A, then the stored document is set to B, which the
    // owner edited between the sweep and the confirm.
    const identityDocA = "## Hours\nMonday 9am-5pm.";
    const identityDocB = "## Hours\nMonday 9am-5pm.\n\n## Amenities\nGym Monday 9am-5pm.";
    const memoryDoc = "## Hours\nMonday 6am-7am.";
    const conflict = detectedHoursConflict(identityDocA, memoryDoc, "hours:monday");
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = identityDocB;
    harness.state.memoryDoc = memoryDoc;
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("## Hours\nMonday 6am-7am.\n\n## Amenities\nGym Monday 9am-5pm.");
    expect(harness.state.memoryDoc).toBe(memoryDoc);
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("rewritten");
    expect(identityEdit?.before).toBe("Monday 9am-5pm.\n");
    expect(identityEdit?.after).toBe("Monday 6am-7am.\n");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the weekday hours when the pool range sits in another section", async () => {
    // Round 27 (item 1, Bugbot 6897gN): the same cross-section
    // shape for a weekday range: the pool Mon-Fri 9am-5pm in the
    // Amenities section is the pool's hours, not the business's, so
    // confirming 6am-7am for the weekday must leave it alone.
    const identityDocA = "## Hours\nMon-Fri 9am-5pm.";
    const identityDocB = "## Hours\nMon-Fri 9am-5pm.\n\n## Amenities\nPool Mon-Fri 9am-5pm.";
    const memoryDoc = "## Hours\nMon-Fri 6am-7am.";
    const conflict = detectedHoursConflict(identityDocA, memoryDoc, "hours:weekday");
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = identityDocB;
    harness.state.memoryDoc = memoryDoc;
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("## Hours\nMon-Fri 6am-7am.\n\n## Amenities\nPool Mon-Fri 9am-5pm.");
    expect(harness.state.memoryDoc).toBe(memoryDoc);
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("rewritten");
    expect(identityEdit?.before).toBe("Mon-Fri 9am-5pm.\n");
    expect(identityEdit?.after).toBe("Mon-Fri 6am-7am.\n");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the Monday hours when the gym section leads the document", async () => {
    // Round 27 (item 1, Bugbot 6897gN): the amenity section comes
    // first, so the main hours sit in the later section. Confirming
    // 6am-7am for Monday must still leave the gym 9am-5pm
    // byte-identical: the rewrite classifies it against the whole
    // document, not one section at a time.
    const identityDocA = "## Hours\nMonday 9am-5pm.";
    const identityDocB = "## Amenities\nGym Monday 9am-5pm.\n\n## Hours\nMonday 9am-5pm.";
    const memoryDoc = "## Hours\nMonday 6am-7am.";
    const conflict = detectedHoursConflict(identityDocA, memoryDoc, "hours:monday");
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = identityDocB;
    harness.state.memoryDoc = memoryDoc;
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("## Amenities\nGym Monday 9am-5pm.\n\n## Hours\nMonday 6am-7am.");
    expect(harness.state.memoryDoc).toBe(memoryDoc);
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("rewritten");
    expect(identityEdit?.before).toBe("Monday 9am-5pm.");
    expect(identityEdit?.after).toBe("Monday 6am-7am.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the weekday hours when the pool section leads the document", async () => {
    // Round 27 (item 1, Bugbot 6897gN): the same Amenities-first
    // shape for a weekday range: the pool Mon-Fri 9am-5pm leads,
    // the weekday hours follow, and confirming 6am-7am must leave
    // the pool range byte-identical.
    const identityDocA = "## Hours\nMon-Fri 9am-5pm.";
    const identityDocB = "## Amenities\nPool Mon-Fri 9am-5pm.\n\n## Hours\nMon-Fri 9am-5pm.";
    const memoryDoc = "## Hours\nMon-Fri 6am-7am.";
    const conflict = detectedHoursConflict(identityDocA, memoryDoc, "hours:weekday");
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = identityDocB;
    harness.state.memoryDoc = memoryDoc;
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("## Amenities\nPool Mon-Fri 9am-5pm.\n\n## Hours\nMon-Fri 6am-7am.");
    expect(harness.state.memoryDoc).toBe(memoryDoc);
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("rewritten");
    expect(identityEdit?.before).toBe("Mon-Fri 9am-5pm.");
    expect(identityEdit?.after).toBe("Mon-Fri 6am-7am.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the Monday hours when the stale hours live in memory.md", async () => {
    // Round 27 (item 1, Bugbot 6897gN): the same cross-section
    // shape through the memory.md path, which rebuilds the document
    // from its split sections. Confirming 6am-7am must leave the
    // gym 9am-5pm in memory.md's Amenities section byte-identical.
    const identityDoc = "## Hours\nMonday 6am-7am.";
    const memoryDocA = "## Hours\nMonday 9am-5pm.";
    const memoryDocB = "## Hours\nMonday 9am-5pm.\n\n## Amenities\nGym Monday 9am-5pm.";
    const conflict = detectedHoursConflict(identityDoc, memoryDocA, "hours:monday");
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = identityDoc;
    harness.state.memoryDoc = memoryDocB;
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe(identityDoc);
    expect(harness.state.memoryDoc).toBe("## Hours\nMonday 6am-7am.\n\n## Amenities\nGym Monday 9am-5pm.");
    const memoryEdit = result.edits.find((edit) => edit.ref.kind === "memory");
    expect(memoryEdit?.status).toBe("rewritten");
    expect(memoryEdit?.before).toBe("Monday 9am-5pm.\n");
    expect(memoryEdit?.after).toBe("Monday 6am-7am.\n");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the weekday hours when the stale hours live in memory.md", async () => {
    // Round 27 (item 1, Bugbot 6897gN): the same cross-section
    // shape through the memory.md path for a weekday range: the
    // pool Mon-Fri 9am-5pm in memory.md's Amenities section must
    // stay byte-identical when the weekday confirms to 6am-7am.
    const identityDoc = "## Hours\nMon-Fri 6am-7am.";
    const memoryDocA = "## Hours\nMon-Fri 9am-5pm.";
    const memoryDocB = "## Hours\nMon-Fri 9am-5pm.\n\n## Amenities\nPool Mon-Fri 9am-5pm.";
    const conflict = detectedHoursConflict(identityDoc, memoryDocA, "hours:weekday");
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = identityDoc;
    harness.state.memoryDoc = memoryDocB;
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe(identityDoc);
    expect(harness.state.memoryDoc).toBe("## Hours\nMon-Fri 6am-7am.\n\n## Amenities\nPool Mon-Fri 9am-5pm.");
    const memoryEdit = result.edits.find((edit) => edit.ref.kind === "memory");
    expect(memoryEdit?.status).toBe("rewritten");
    expect(memoryEdit?.before).toBe("Mon-Fri 9am-5pm.\n");
    expect(memoryEdit?.after).toBe("Mon-Fri 6am-7am.\n");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the Monday hours when the stale hours live in soul.md", async () => {
    // Round 27 (item 1, Bugbot 6897gN): the same cross-section
    // shape through the soul.md path. Confirming 6am-7am must leave
    // the gym 9am-5pm in soul.md's Amenities section byte-identical.
    const identityDoc = "## Hours\nMonday 6am-7am.";
    const soulDocA = "## Hours\nMonday 9am-5pm.";
    const soulDocB = "## Hours\nMonday 9am-5pm.\n\n## Amenities\nGym Monday 9am-5pm.";
    const conflict = detectedHoursConflict(identityDoc, "", "hours:monday", soulDocA);
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = identityDoc;
    harness.state.memoryDoc = "";
    harness.state.soulDoc = soulDocB;
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe(identityDoc);
    expect(harness.state.memoryDoc).toBe("");
    expect(harness.state.soulDoc).toBe("## Hours\nMonday 6am-7am.\n\n## Amenities\nGym Monday 9am-5pm.");
    const soulEdit = result.edits.find((edit) => edit.ref.kind === "soul");
    expect(soulEdit?.status).toBe("rewritten");
    expect(soulEdit?.before).toBe("Monday 9am-5pm.\n");
    expect(soulEdit?.after).toBe("Monday 6am-7am.\n");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the Monday hours when the gym range shares the section", async () => {
    // Round 27 (item 1, Bugbot 6897gN): the same-section form no
    // longer fails closed now that the day path classifies against
    // the full document: the gym range in the second sentence is
    // the amenity's secondary hours, so the rewrite pins the first
    // sentence and leaves the gym 9am-5pm byte-identical. The
    // no-wrong-edit property is preserved; only the fail-closed
    // outcome changes, because the two occurrences are now
    // distinguishable. Detection's one-span guard drops a freshly
    // scanned same-section document, so the row is built from
    // detection on document A, then the stored document is set to
    // B, which the owner edited between the sweep and the confirm.
    const identityDocA = "## Hours\nMonday 9am-5pm.";
    const identityDocB = "## Hours\nMonday 9am-5pm. Gym Monday 9am-5pm.";
    const memoryDoc = "## Hours\nMonday 6am-7am.";
    const conflict = detectedHoursConflict(identityDocA, memoryDoc, "hours:monday");
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = identityDocB;
    harness.state.memoryDoc = memoryDoc;
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("## Hours\nMonday 6am-7am. Gym Monday 9am-5pm.");
    expect(harness.state.memoryDoc).toBe(memoryDoc);
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("rewritten");
    expect(identityEdit?.before).toBe("Monday 9am-5pm. Gym Monday 9am-5pm.");
    expect(identityEdit?.after).toBe("Monday 6am-7am. Gym Monday 9am-5pm.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("fails closed when the excerpt is stated for the day in two sections", async () => {
    // Round 27 (item 1, Bugbot 6897gN): the whole-document one-span
    // rule. The owner added a second Monday 9am-5pm sentence in
    // another section after detection, and neither states the
    // amenity's hours, so the rewrite cannot tell which occurrence
    // the stored location refers to and leaves both untouched.
    const identityDocA = "## Hours\nMonday 9am-5pm.";
    const identityDocB = "## Hours\nMonday 9am-5pm.\n\n## Notes\nMonday 9am-5pm.";
    const memoryDoc = "## Hours\nMonday 6am-7am.";
    const conflict = detectedHoursConflict(identityDocA, memoryDoc, "hours:monday");
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = identityDocB;
    harness.state.memoryDoc = memoryDoc;
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(harness.state.identityDoc).toBe(identityDocB);
    expect(harness.state.memoryDoc).toBe(memoryDoc);
    expect(harness.deps.updateKnowledge).not.toHaveBeenCalled();
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("failed");
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
  });

  it("rewrites the weekday hours from the delivery repro with the Saturday range kept", async () => {
    // Round 27 (item 2, Bugbot 69AKVa): the "open Mon-Fri" segment
    // states main hours, so the delivery range before it is
    // secondary and the weekday range binds weekday. Confirming
    // 6am-7am for the weekday must rewrite the open range and leave
    // the delivery 11am-9pm and the Saturday 10am-2pm byte-identical.
    const identityDoc = "## Hours\nDelivery 11am-9pm, open Mon-Fri 9am-5pm. Sat 10am-2pm.";
    const memoryDoc = "## Hours\nMon-Fri 6am-7am.";
    const conflict = detectedHoursConflict(identityDoc, memoryDoc, "hours:weekday");
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = identityDoc;
    harness.state.memoryDoc = memoryDoc;
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("## Hours\nDelivery 11am-9pm, open Mon-Fri 6am-7am. Sat 10am-2pm.");
    expect(harness.state.memoryDoc).toBe(memoryDoc);
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("rewritten");
    expect(identityEdit?.before).toBe("Delivery 11am-9pm, open Mon-Fri 9am-5pm. Sat 10am-2pm.");
    expect(identityEdit?.after).toBe("Delivery 11am-9pm, open Mon-Fri 6am-7am. Sat 10am-2pm.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites a Monday flow step when the step states the day's hours", async () => {
    // Round 27 (item 1, Bugbot 6897gN): the day path also runs for
    // flow locations, where there is no document context: the step
    // itself is the whole source, so the rewrite pins the one
    // sentence stating the excerpt for Monday. The row is built from
    // detection on the test documents, flow source included.
    const stepBody = "Open Monday 9am-5pm.";
    const identityDoc = "## Hours\nMonday 6am-7am.";
    const memoryDoc = "## Hours\nMonday 6am-7am.";
    const detected = detectConflicts([
      { source: "identity", location: "identity.md", text: identityDoc, ref: { kind: "identity" } },
      { source: "memory", location: "memory.md", text: memoryDoc, ref: { kind: "memory" } },
      {
        source: "flow",
        location: "flow KYP Leads, step send_sms (send_sms)",
        text: stepBody,
        ref: { kind: "flow", flowId: FLOW_ID, flowName: "KYP Leads", stepId: "send_sms", field: "body" }
      }
    ]).find((conflict) => conflict.factKey === "hours:monday");
    if (!detected) throw new Error("No hours:monday conflict detected for the test documents.");
    const conflict = {
      ...kypConflict(),
      fact_key: detected.factKey,
      fact_label: detected.factLabel,
      kind: detected.kind,
      values: detected.values
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = identityDoc;
    harness.state.memoryDoc = memoryDoc;
    (harness.state.flowDef.steps as Array<Record<string, unknown>>)[0]!.body = stepBody;
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect((harness.state.flowDef.steps as Array<Record<string, unknown>>)[0]!.body).toBe(
      "Open Monday 6am-7am."
    );
    const flowEdit = result.edits.find((edit) => edit.ref.kind === "flow");
    expect(flowEdit?.status).toBe("rewritten");
    expect(flowEdit?.before).toBe(stepBody);
    expect(flowEdit?.after).toBe("Open Monday 6am-7am.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("fails a Monday flow step when the hours sit in a segment naming two days", async () => {
    // Round 27 (item 1, Bugbot 6897gN): the both-days guard also runs
    // for flow locations, where there is no document context. The
    // step states Monday's hours in a segment naming Monday and
    // Tuesday, so no replacement can touch Monday alone and the
    // location fails instead of guessing. Detection cannot build
    // this row (the step keys to Monday plus Tuesday), so the row is
    // hand-built like the other both-days tests.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours:monday",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            {
              source: "flow",
              location: "flow KYP Leads, step send_sms (send_sms)",
              excerpt: "9am-5pm",
              ref: { kind: "flow", flowId: FLOW_ID, flowName: "KYP Leads", stepId: "send_sms", field: "body" }
            }
          ]
        },
        {
          displayValue: "6am-7am",
          displayValues: ["6am-7am"],
          normalized: "360-420",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "6am-7am", ref: { kind: "identity" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "## Hours\nMonday 6am-7am.";
    harness.state.memoryDoc = "## Hours\nMonday 6am-7am.";
    (harness.state.flowDef.steps as Array<Record<string, unknown>>)[0]!.body = "Mon-Tue 9am-5pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect((harness.state.flowDef.steps as Array<Record<string, unknown>>)[0]!.body).toBe(
      "Mon-Tue 9am-5pm."
    );
    expect(harness.deps.persistFlow).not.toHaveBeenCalled();
    const flowEdit = result.edits.find((edit) => edit.ref.kind === "flow");
    expect(flowEdit?.status).toBe("failed");
    expect(flowEdit?.reason).toContain("naming two days");
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
  });

  it("fails a Monday flow step when the day-less part cannot be pinned down", async () => {
    // Round 27 (item 1, Bugbot 6897gN): the ambiguous guard also runs
    // for flow locations, where there is no document context. The
    // leading "9am-5pm" borrows its day from a later segment with
    // its own hours, so it is ambiguous for every day and the
    // location fails with the pinned-down reason instead of guessing.
    // Detection cannot build this row (the part binds to no day), so
    // the row is hand-built like the other ambiguous tests.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours:monday",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            {
              source: "flow",
              location: "flow KYP Leads, step send_sms (send_sms)",
              excerpt: "9am-5pm",
              ref: { kind: "flow", flowId: FLOW_ID, flowName: "KYP Leads", stepId: "send_sms", field: "body" }
            }
          ]
        },
        {
          displayValue: "6am-7am",
          displayValues: ["6am-7am"],
          normalized: "360-420",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "6am-7am", ref: { kind: "identity" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "## Hours\nMonday 6am-7am.";
    harness.state.memoryDoc = "## Hours\nMonday 6am-7am.";
    (harness.state.flowDef.steps as Array<Record<string, unknown>>)[0]!.body =
      "Open 9am-5pm, Mondays 10am-2pm";
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect((harness.state.flowDef.steps as Array<Record<string, unknown>>)[0]!.body).toBe(
      "Open 9am-5pm, Mondays 10am-2pm"
    );
    expect(harness.deps.persistFlow).not.toHaveBeenCalled();
    const flowEdit = result.edits.find((edit) => edit.ref.kind === "flow");
    expect(flowEdit?.status).toBe("failed");
    expect(flowEdit?.reason).toContain("cannot be pinned down");
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
  });

  it("rewrites only the Wed-Thu segment when the list splits across two ranges", async () => {
    // Round 25 (item 3): "Wed, Thu" is one list stating the second
    // range's hours, so confirming 6am-7am for Wednesday plus
    // Thursday must leave the Mon-Tue 9am-5pm byte-identical.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours:wednesday+thursday",
      kind: "hours",
      values: [
        {
          displayValue: "10am-2pm",
          displayValues: ["10am-2pm"],
          normalized: "600-840",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "10am-2pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "6am-7am",
          displayValues: ["6am-7am"],
          normalized: "360-420",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "6am-7am", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Mon, Tue 9am-5pm, Wed, Thu, 10am-2pm.";
    harness.state.memoryDoc = "Mon, Tue 9am-5pm, Wed, Thu, 6am-7am.";
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Mon, Tue 9am-5pm, Wed, Thu, 6am-7am.");
    expect(harness.state.memoryDoc).toBe("Mon, Tue 9am-5pm, Wed, Thu, 6am-7am.");
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("rewritten");
    expect(identityEdit?.before).toBe("Mon, Tue 9am-5pm, Wed, Thu, 10am-2pm.");
    expect(identityEdit?.after).toBe("Mon, Tue 9am-5pm, Wed, Thu, 6am-7am.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the weekday segment when a later day-less segment inherits Saturday", async () => {
    // Round 10 (item 1): a segment naming no day takes the day of the
    // nearest earlier segment in the same sentence that names one. The
    // trailing "9am-5pm" inherits Saturday from "and on Saturday", so
    // it is Saturday's hours, not the weekday's. On the parent head a
    // day-less segment always counts as the target day's hours, so
    // both are rewritten.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours:weekday",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8am-6pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Mon-Fri 9am-5pm, and on Saturday, 9am-5pm";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Mon-Fri 8am-6pm, and on Saturday, 9am-5pm");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the weekday segment when a later day-less segment inherits Saturday from a plural", async () => {
    // Round 10 (item 1): "Saturdays too" names Saturday, so the
    // trailing "9am-5pm" inherits Saturday and is left alone. On the
    // parent head the day-less segment counts as weekday hours, so
    // both are rewritten.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours:weekday",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8am-6pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Weekdays 9am-5pm, Saturdays too, 9am-5pm";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Weekdays 8am-6pm, Saturdays too, 9am-5pm");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the weekday segment across a semicolon when the rest inherits Saturday", async () => {
    // Round 10 (item 1): the semicolon segment names Saturday, so the
    // trailing "usually 9am-5pm" inherits Saturday and is left alone.
    // On the parent head the day-less segment counts as weekday hours,
    // so both are rewritten.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours:weekday",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8am-6pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Open weekdays 9am-5pm; Saturday by appointment, usually 9am-5pm";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe(
      "Open weekdays 8am-6pm; Saturday by appointment, usually 9am-5pm"
    );
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the weekday segment when a later day-less segment inherits Saturday past another day", async () => {
    // Round 10 (item 1): "holidays 9am-5pm" names no day, and the
    // nearest earlier segment naming one is "Sat 10am-2pm", so it
    // inherits Saturday and is left alone. On the parent head the
    // day-less segment counts as weekday hours, so both are rewritten.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours:weekday",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8am-6pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Mon-Fri 9am-5pm, Sat 10am-2pm, holidays 9am-5pm";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Mon-Fri 8am-6pm, Sat 10am-2pm, holidays 9am-5pm");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the Saturday segment when a later day-less segment inherits Sunday", async () => {
    // Round 10 (item 1): confirming Saturday on a sentence where the
    // trailing "open 9am-5pm" inherits Sunday from "closed Sunday".
    // Only the Saturday segment is rewritten. On the parent head the
    // day-less segment counts as Saturday hours, so both are rewritten.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours:saturday",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8am-6pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Saturday 9am-5pm, closed Sunday, open 9am-5pm";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Saturday 8am-6pm, closed Sunday, open 9am-5pm");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites a day-less segment that inherits the weekday through another day-less segment", async () => {
    // Round 10 (item 1): "usually 9am-5pm" names no day, and the
    // nearest earlier segment naming one is "Mon-Fri 9am-5pm", past
    // the day-less "and then" segment, so it inherits the weekday and
    // both occurrences are rewritten. This pins the inheritance skip
    // over segments naming no day.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours:weekday",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8am-6pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Mon-Fri 9am-5pm, and then, usually 9am-5pm";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Mon-Fri 8am-6pm, and then, usually 8am-6pm");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  /** An hours conflict with one identity location and one memory location. */
  function hoursConflict(factKey: string): KnowledgeConflictRow {
    return {
      ...kypConflict(),
      fact_key: factKey,
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8am-6pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
  }

  it("rewrites only the Saturday segment when the day-less part takes the weekday from later in the same comma segment", async () => {
    // Round 11 (item 1): the brief's sentence. The leading "Open
    // 9am-5pm" names no day, and the part after it in the same comma
    // run names the weekday ("Mon-Fri"), so it is weekday hours, not
    // Saturday's, and only the Saturday segment is rewritten. On the
    // parent head a day-less part with no earlier day always counts
    // as the target day's hours, so both are rewritten.
    const harness = makeHarness({ getConflict: vi.fn(async () => hoursConflict("hours:saturday")) });
    harness.state.identityDoc = "Open 9am-5pm, Mon-Fri; Saturdays 9am-5pm";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Open 9am-5pm, Mon-Fri; Saturdays 8am-6pm");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("fails when a day-less part sits between days that disagree", async () => {
    // Round 11 (item 1), updated in round 12: the day-less "open
    // 9am-5pm" has the weekday before it and a bare "Sat" after it in
    // the same comma run, so its day cannot be pinned down. The
    // location fails and the conflict stays open instead of guessing
    // which day to rewrite. The later list must be bare: a later
    // segment stating its own hours ("Sat 9am-5pm") binds nothing,
    // so the part would take the earlier weekday instead. On the
    // parent head the part takes the earlier weekday and is left
    // alone, so the Saturday segment rewrites and the resolve succeeds.
    // Round 18: the classifier skips exactly the occurrences
    // detection skips, so the ambiguous part lands in no bucket for
    // Saturday and no span states Saturday hours at all. The location
    // fails because no target section states the excerpt for that day,
    // not with the pinned-down reason, which needs a span to check.
    const harness = makeHarness({ getConflict: vi.fn(async () => hoursConflict("hours:saturday")) });
    harness.state.identityDoc = "Mon-Fri 9am-5pm, open 9am-5pm, Sat";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(harness.state.identityDoc).toBe("Mon-Fri 9am-5pm, open 9am-5pm, Sat");
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("failed");
    expect(identityEdit?.reason).toBe(
      "The source sentence moved since detection, so this edit couldn't apply automatically and the spot was left unchanged."
    );
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
  });

  it("rewrites a day-less part when the days before and after it agree", async () => {
    // Round 11 (item 1): the day-less "open 9am-5pm" has the weekday
    // on both sides, so it is weekday hours and is rewritten with the
    // rest. This pins the agree case: equal days on both sides are
    // not ambiguous. It passes on the parent head too, where the part
    // takes the earlier weekday.
    const harness = makeHarness({ getConflict: vi.fn(async () => hoursConflict("hours:weekday")) });
    harness.state.identityDoc = "Mon-Fri 9am-5pm, open 9am-5pm, weekdays 9am-5pm";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Mon-Fri 8am-6pm, open 8am-6pm, weekdays 8am-6pm");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("does not take a day across a semicolon for a day-less part", async () => {
    // Round 11 (item 1): the brief says a day-less part takes a day
    // named later in the same comma segment. A semicolon ends the
    // comma run, so the leading "Open 9am-5pm" does not take the
    // weekday from across it. Round 19 (blocker 3): with no day on
    // either side it states plain hours, not any day's hours, so a
    // Saturday confirm must never rewrite it. This pins both the
    // semicolon boundary reading of "same comma segment" and the
    // plain-hours reading of a day-less part.
    const harness = makeHarness({ getConflict: vi.fn(async () => hoursConflict("hours:saturday")) });
    harness.state.identityDoc = "Open 9am-5pm; Mon-Fri 9am-5pm, Saturdays 9am-5pm";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Open 9am-5pm; Mon-Fri 9am-5pm, Saturdays 8am-6pm");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the Saturday segment when an ambiguous part is provably another day's hours", async () => {
    // Round 11 (item 1): the day-less "open 9am-5pm" has the weekday
    // before it and Sunday after it, so its day cannot be pinned
    // down, but neither candidate is Saturday. The part is provably
    // not Saturday's hours, so it is left alone and only the Saturday
    // segment is rewritten. This pins the target check on the
    // ambiguous bucket: an ambiguous part fails the location only
    // when the target day is among its candidates.
    const harness = makeHarness({ getConflict: vi.fn(async () => hoursConflict("hours:saturday")) });
    harness.state.identityDoc = "Sat 9am-5pm, Mon-Fri 9am-5pm, open 9am-5pm, Sun 9am-5pm";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Sat 8am-6pm, Mon-Fri 9am-5pm, open 9am-5pm, Sun 9am-5pm");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("fails a Saturday confirm when the day-less part only borrows a day from a later segment with its own hours", async () => {
    // Round 12 (item 1): "Saturdays 10am-2pm" states its own hours,
    // so it is not a bare list of days and the leading "9am-5pm"
    // takes no day from it. The sentence names Saturday but the part
    // is bound to no day, so it is ambiguous for every day and the
    // rewrite fails at that spot instead of rewriting Saturday's
    // hours as the leading part. On the parent head the leading part
    // takes Saturday from the later segment and is rewritten.
    const harness = makeHarness({ getConflict: vi.fn(async () => hoursConflict("hours:saturday")) });
    harness.state.identityDoc = "Open 9am-5pm, Saturdays 10am-2pm";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(harness.state.identityDoc).toBe("Open 9am-5pm, Saturdays 10am-2pm");
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("failed");
    expect(identityEdit?.reason).toContain("cannot be pinned down");
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
  });

  it("fails a weekday confirm when the day-less part only borrows a day from a later segment with its own hours", async () => {
    // Round 12 (item 1): the same sentence for a weekday confirm.
    // The part is ambiguous for every day, so the weekday rewrite
    // fails at that spot too, with the pinned-down reason rather
    // than the generic moved-sentence reason. On the parent head it
    // fails with the moved-sentence reason instead.
    const harness = makeHarness({ getConflict: vi.fn(async () => hoursConflict("hours:weekday")) });
    harness.state.identityDoc = "Open 9am-5pm, Saturdays 10am-2pm";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(harness.state.identityDoc).toBe("Open 9am-5pm, Saturdays 10am-2pm");
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("failed");
    expect(identityEdit?.reason).toContain("cannot be pinned down");
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
  });

  it("fails a Sunday confirm when the later segment closes or excepts Sunday", async () => {
    // Round 12 (item 1): "closed Sundays" and "except Sundays" state
    // something of their own, so neither is a bare list of days and
    // the leading "9am-5pm" takes no day from them. A Sunday confirm
    // fails at that spot. On the parent head the leading part takes
    // Sunday from the later segment and is rewritten.
    for (const doc of ["Hours: 9am-5pm, closed Sundays", "open 9am-5pm, except Sundays"]) {
      const harness = makeHarness({ getConflict: vi.fn(async () => hoursConflict("hours:sunday")) });
      harness.state.identityDoc = doc;
      harness.state.memoryDoc = "Open 8am-6pm.";
      const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
      expect(result.ok).toBe(false);
      expect(harness.state.identityDoc).toBe(doc);
      const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
      expect(identityEdit?.status).toBe("failed");
      expect(identityEdit?.reason).toContain("cannot be pinned down");
      expect(harness.deps.markResolved).not.toHaveBeenCalled();
    }
  });

  it("rewrites plain hours when the later segment closes or excepts Sunday", async () => {
    // Round 12 (item 1): a plain-hours confirm has no day, so the
    // day-less occurrence still rewrites even though the sentence
    // names Sunday in a closing or excepting segment. On the parent
    // head the leading part takes Sunday from the later segment and
    // the plain-hours path refuses to rewrite it.
    for (const [doc, expected] of [
      ["Hours: 9am-5pm, closed Sundays", "Hours: 8am-6pm, closed Sundays"],
      ["open 9am-5pm, except Sundays", "open 8am-6pm, except Sundays"]
    ] as const) {
      const harness = makeHarness({ getConflict: vi.fn(async () => hoursConflict("hours")) });
      harness.state.identityDoc = doc;
      harness.state.memoryDoc = "Open 8am-6pm.";
      const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
      expect(result.ok).toBe(true);
      expect(harness.state.identityDoc).toBe(expected);
      expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
    }
  });

  it("rewrites a day-less part when the days before and after it agree through a bare list", async () => {
    // Round 12 (item 1): the day-less "open 9am-5pm" has the weekday
    // before it and a bare "weekdays" after it, so it is weekday
    // hours and is rewritten with the rest. The later list must be
    // bare: a later segment stating its own hours would bind nothing
    // and the agree case would not apply.
    const harness = makeHarness({ getConflict: vi.fn(async () => hoursConflict("hours:weekday")) });
    harness.state.identityDoc = "Mon-Fri 9am-5pm, open 9am-5pm, weekdays";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Mon-Fri 8am-6pm, open 8am-6pm, weekdays");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rolls back the first location when the second location's save throws a non-Error, and leaves the conflict open", async () => {
    // Round 11 (o1U2): a save can throw a bare string, not an Error,
    // and the catch still turns it into a failed edit with the thrown
    // text as the reason.
    const harness = makeHarness();
    harness.deps.patchConfig.mockRejectedValueOnce("config write failed");
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(harness.state.identityDoc).toBe("## Pricing\nOur weekly rate is $100/week.");
    const memoryEdit = result.edits.find((edit) => edit.ref.kind === "memory");
    expect(memoryEdit?.status).toBe("failed");
    expect(memoryEdit?.reason).toContain("config write failed");
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
    expect(harness.deps.releaseResolution).toHaveBeenCalledWith("conflict-1", ACTOR);
  });

  it("rolls back every rewrite when recording the resolution throws a non-Error, and leaves the conflict open", async () => {
    // Round 11 (o1U2): a bare string thrown while recording the
    // resolution is still a failed record step, and the rollback
    // puts every location back.
    const harness = makeHarness();
    harness.deps.markResolved.mockRejectedValueOnce("resolution write failed");
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(harness.state.identityDoc).toBe("## Pricing\nOur weekly rate is $100/week.");
    const failed = result.edits.filter((edit) => edit.status === "failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.reason).toContain("resolution write failed");
    expect(harness.deps.releaseResolution).toHaveBeenCalledWith("conflict-1", ACTOR);
  });

  it("only the first of two overlapping confirms rewrites; the second is told it is already being resolved", async () => {
    // Round 11 (o0QC): the claim is the atomic guard. Two confirms
    // racing each other share one claim mock that only the first
    // caller wins; the loser returns before rewriting anything, so
    // the locations are rewritten once and recorded once. On the
    // parent head there is no claim, so both confirms succeed and
    // markResolved is called twice.
    let claimed = false;
    const claimResolution = vi.fn(async () => {
      if (claimed) return false;
      claimed = true;
      return true;
    });
    const harness = makeHarness({ claimResolution });
    const results = await Promise.all([
      resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps),
      resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps)
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    const loser = results.find((result) => !result.ok) as (typeof results)[number];
    expect(loser.message).toBe("That conflict is already being resolved.");
    expect(loser.edits).toEqual([]);
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
    expect(harness.deps.releaseResolution).not.toHaveBeenCalled();
  });

  it("tells a losing confirm the conflict was already resolved when it resolved meanwhile", async () => {
    // Round 11 (o0QC): the claim lost, so the row is re-read to tell
    // a resolved conflict apart from one still being resolved. On
    // the parent head there is no claim and no re-read, so the
    // confirm succeeds.
    const open = kypConflict();
    const resolvedRow = { ...kypConflict(), status: "resolved" as const };
    const getConflict = vi
      .fn()
      .mockResolvedValueOnce(open)
      .mockResolvedValue(resolvedRow);
    const harness = makeHarness({
      getConflict,
      claimResolution: vi.fn(async () => false)
    });
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(result.message).toBe("That conflict was already resolved.");
    expect(result.edits).toEqual([]);
    expect(harness.state.identityDoc).toContain("$100/week");
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
    expect(harness.deps.releaseResolution).not.toHaveBeenCalled();
  });

  it("releases the claim when a location fails, so the conflict can be confirmed again", async () => {
    // Round 11 (o0QC): the identity location fails on a both-days
    // segment, so the failed path runs and the claim is released.
    // On the parent head the location still fails, but nothing
    // releases the claim because there is no claim yet.
    const harness = makeHarness({ getConflict: vi.fn(async () => hoursConflict("hours:weekday")) });
    harness.state.identityDoc = "Mon-Fri and Sat 9am-5pm.";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(harness.deps.claimResolution).toHaveBeenCalledWith("conflict-1", ACTOR);
    expect(harness.deps.releaseResolution).toHaveBeenCalledWith("conflict-1", ACTOR);
    expect(harness.deps.releaseResolution).toHaveBeenCalledTimes(1);
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
  });

  it("rolls back the first location when the second location's save throws, and leaves the conflict open", async () => {
    // Round 11 (o1U2): the memory save is the second location's
    // save. Its throw becomes a failed edit, so the existing
    // rollback puts the identity rewrite back and the conflict stays
    // open with the error surfaced. On the parent head the throw
    // escapes resolveConflict instead of returning a failed result.
    const harness = makeHarness();
    harness.deps.patchConfig.mockRejectedValueOnce(new Error("config write failed"));
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("stays open");
    expect(harness.state.identityDoc).toBe("## Pricing\nOur weekly rate is $100/week.");
    expect(harness.state.memoryDoc).toBe("The owner confirmed the price is $100/week.");
    expect((harness.state.flowDef.steps as Array<Record<string, unknown>>)[0]?.body).toBe(
      "Our weekly rate is $200/week."
    );
    const memoryEdit = result.edits.find((edit) => edit.ref.kind === "memory");
    expect(memoryEdit?.status).toBe("failed");
    expect(memoryEdit?.reason).toContain("config write failed");
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
    expect(harness.deps.releaseResolution).toHaveBeenCalledWith("conflict-1", ACTOR);
    expect(harness.deps.scheduleVault).not.toHaveBeenCalled();
  });

  it("records a failed rollback edit when the first spot's revert throws a non-Error, and still releases the claim", async () => {
    // Round 12 (item 2): the same revert-throw path with a bare
    // string instead of an Error: the thrown text still becomes the
    // failed rollback reason. On the parent head the revert throw
    // escapes resolveConflict instead of returning.
    const harness = makeHarness();
    harness.deps.patchConfig.mockRejectedValueOnce(new Error("config write failed"));
    const updateKnowledge = harness.deps.updateKnowledge;
    const original = updateKnowledge.getMockImplementation();
    updateKnowledge
      .mockImplementationOnce(async (biz, args) => original!(biz, args))
      .mockRejectedValueOnce("undo write failed");
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("could not be put back");
    expect(harness.state.identityDoc).toBe("## Pricing\nOur weekly rate is $200/week.");
    expect(harness.deps.scheduleVault).toHaveBeenCalledWith(BIZ);
    expect(harness.deps.releaseResolution).toHaveBeenCalledWith("conflict-1", ACTOR);
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
  });

  it("still returns the failed result when the claim release itself throws a non-Error", async () => {
    // Round 12 (item 2): the release runs in a finally, so a bare
    // string thrown from it is logged instead of escaping, just like
    // an Error. On the parent head the release throw escapes
    // resolveConflict instead of returning.
    const harness = makeHarness({ getConflict: vi.fn(async () => hoursConflict("hours:weekday")) });
    harness.state.identityDoc = "Mon-Fri and Sat 9am-5pm.";
    harness.state.memoryDoc = "Open 8am-6pm.";
    harness.deps.releaseResolution.mockRejectedValueOnce("release write failed");
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("stays open");
    expect(harness.deps.releaseResolution).toHaveBeenCalledTimes(1);
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
  });

  it("records a failed rollback edit when an undo revert throws a non-Error, and leaves the resolution in place", async () => {
    // Round 12 (item 2): the undo path's revert catch takes the same
    // non-Error branch: the thrown text becomes the failed rollback
    // reason. On the parent head the throw escapes
    // revertConflictResolution instead of returning.
    const resolved = {
      ...kypConflict(),
      status: "resolved" as const,
      resolution: {
        confirmedValue: "$200/week",
        confirmedBy: ACTOR,
        edits: [
          {
            location: "identity.md",
            source: "identity",
            before: "Our weekly rate is $100/week.",
            after: "Our weekly rate is $200/week.",
            status: "rewritten" as const,
            reason: "",
            ref: { kind: "identity" as const }
          }
        ],
        resolvedAt: "2026-11-20T16:00:00Z"
      }
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => resolved) });
    harness.state.identityDoc = "## Pricing\nOur weekly rate is $200/week.";
    harness.deps.updateKnowledge.mockRejectedValueOnce("undo write failed");
    const result = await revertConflictResolution(BIZ, "conflict-1", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("could not be put back");
    expect(result.edits).toHaveLength(1);
    expect(result.edits[0]?.status).toBe("failed");
    expect(result.edits[0]?.reason).toContain("undo write failed");
    expect(harness.state.identityDoc).toBe("## Pricing\nOur weekly rate is $200/week.");
    expect(harness.deps.reopen).not.toHaveBeenCalled();
    expect(harness.deps.scheduleVault).not.toHaveBeenCalled();
  });

  it("rolls back the first section when a later section's save throws, and leaves the conflict open", async () => {
    // Round 12 (rvLF, not in the brief: a new lupe finding on the
    // round-12 head): rewriteIdentityLocation writes each target
    // section in turn. A throw from a later section's save discarded
    // the records of the sections already written, so the rollback
    // never reverted them and identity.md was left partly rewritten.
    // On the parent head the first section stays rewritten.
    const harness = makeHarness();
    harness.state.identityDoc = "## Pricing\nOur weekly rate is $100/week.\n## Notes\nOur weekly rate is $100/week.";
    const updateKnowledge = harness.deps.updateKnowledge;
    const original = updateKnowledge.getMockImplementation();
    updateKnowledge
      .mockImplementationOnce(async (biz, args) => original!(biz, args))
      .mockRejectedValueOnce(new Error("knowledge write failed"));
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(harness.state.identityDoc).toBe(
      "## Pricing\nOur weekly rate is $100/week.\n## Notes\nOur weekly rate is $100/week."
    );
    const identityEdits = result.edits.filter((edit) => edit.ref.kind === "identity");
    expect(identityEdits.some((edit) => edit.status === "rewritten")).toBe(true);
    const failed = identityEdits.find((edit) => edit.status === "failed");
    expect(failed?.reason).toContain("knowledge write failed");
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
    expect(harness.deps.releaseResolution).toHaveBeenCalledWith("conflict-1", ACTOR);
  });

  it("rolls back the first section when a later section's save throws a non-Error, and leaves the conflict open", async () => {
    // Round 12 (rvLF): the same section-throw path with a bare
    // string instead of an Error: the thrown text still becomes the
    // failed record's reason. On the parent head the first section
    // stays rewritten.
    const harness = makeHarness();
    harness.state.identityDoc = "## Pricing\nOur weekly rate is $100/week.\n## Notes\nOur weekly rate is $100/week.";
    const updateKnowledge = harness.deps.updateKnowledge;
    const original = updateKnowledge.getMockImplementation();
    updateKnowledge
      .mockImplementationOnce(async (biz, args) => original!(biz, args))
      .mockRejectedValueOnce("knowledge write failed");
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(harness.state.identityDoc).toBe(
      "## Pricing\nOur weekly rate is $100/week.\n## Notes\nOur weekly rate is $100/week."
    );
    const failed = result.edits.find(
      (edit) => edit.ref.kind === "identity" && edit.status === "failed"
    );
    expect(failed?.reason).toContain("knowledge write failed");
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
    expect(harness.deps.releaseResolution).toHaveBeenCalledWith("conflict-1", ACTOR);
  });

  it("records a failed rollback edit when the first spot's revert throws, and still releases the claim", async () => {
    // Round 12 (item 2): the second location's save throws, so the
    // first location's rewrite rolls back; the revert itself throws,
    // so the rollback is recorded as a failed edit, the vault is
    // scheduled, and the claim is still released. On the parent head
    // the revert throw escapes resolveConflict instead of returning.
    const harness = makeHarness();
    harness.deps.patchConfig.mockRejectedValueOnce(new Error("config write failed"));
    const updateKnowledge = harness.deps.updateKnowledge;
    const original = updateKnowledge.getMockImplementation();
    updateKnowledge
      .mockImplementationOnce(async (biz, args) => original!(biz, args))
      .mockRejectedValueOnce(new Error("undo write failed"));
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("stays open");
    expect(result.message).toContain("could not be put back");
    expect(harness.state.identityDoc).toBe("## Pricing\nOur weekly rate is $200/week.");
    expect(harness.state.memoryDoc).toBe("The owner confirmed the price is $100/week.");
    expect(harness.deps.scheduleVault).toHaveBeenCalledWith(BIZ);
    expect(harness.deps.releaseResolution).toHaveBeenCalledWith("conflict-1", ACTOR);
    expect(harness.deps.releaseResolution).toHaveBeenCalledTimes(1);
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
  });

  it("still returns the failed result when the claim release itself throws", async () => {
    // Round 12 (item 2): the release runs in a finally, so a throw
    // from it is logged instead of escaping: the confirm still
    // returns its failed result. On the parent head the release throw
    // escapes resolveConflict instead of returning.
    const harness = makeHarness({ getConflict: vi.fn(async () => hoursConflict("hours:weekday")) });
    harness.state.identityDoc = "Mon-Fri and Sat 9am-5pm.";
    harness.state.memoryDoc = "Open 8am-6pm.";
    harness.deps.releaseResolution.mockRejectedValueOnce(new Error("release write failed"));
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("stays open");
    expect(harness.deps.releaseResolution).toHaveBeenCalledTimes(1);
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
  });

  it("records a failed rollback edit when an undo revert throws, and leaves the resolution in place", async () => {
    // Round 12 (item 2): the undo path calls the same revertEdit, so
    // a throw there is a failed rollback edit too, and the resolution
    // stays in place. On the parent head the throw escapes
    // revertConflictResolution instead of returning.
    const resolved = {
      ...kypConflict(),
      status: "resolved" as const,
      resolution: {
        confirmedValue: "$200/week",
        confirmedBy: ACTOR,
        edits: [
          {
            location: "identity.md",
            source: "identity",
            before: "Our weekly rate is $100/week.",
            after: "Our weekly rate is $200/week.",
            status: "rewritten" as const,
            reason: "",
            ref: { kind: "identity" as const }
          }
        ],
        resolvedAt: "2026-11-20T16:00:00Z"
      }
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => resolved) });
    harness.state.identityDoc = "## Pricing\nOur weekly rate is $200/week.";
    harness.deps.updateKnowledge.mockRejectedValueOnce(new Error("undo write failed"));
    const result = await revertConflictResolution(BIZ, "conflict-1", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("could not be put back");
    expect(result.edits).toHaveLength(1);
    expect(result.edits[0]?.status).toBe("failed");
    expect(result.edits[0]?.reason).toContain("undo write failed");
    expect(harness.state.identityDoc).toBe("## Pricing\nOur weekly rate is $200/week.");
    expect(harness.deps.reopen).not.toHaveBeenCalled();
    expect(harness.deps.scheduleVault).not.toHaveBeenCalled();
  });

  it("rolls back every rewrite when recording the resolution throws, and leaves the conflict open", async () => {
    // Round 11 (o1U2): markResolved is the last step, so a throw
    // there must not leave rewrites recorded nowhere. The failed
    // edit names the recording failure, the rollback puts every
    // location back, and the conflict stays open. On the parent head
    // the throw escapes resolveConflict instead of returning a
    // failed result.
    const harness = makeHarness();
    harness.deps.markResolved.mockRejectedValueOnce(new Error("resolution write failed"));
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("stays open");
    expect(harness.state.identityDoc).toBe("## Pricing\nOur weekly rate is $100/week.");
    expect(harness.state.memoryDoc).toBe("The owner confirmed the price is $100/week.");
    expect((harness.state.flowDef.steps as Array<Record<string, unknown>>)[0]?.body).toBe(
      "Our weekly rate is $200/week."
    );
    const failed = result.edits.filter((edit) => edit.status === "failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.location).toBe("identity.md");
    expect(failed[0]?.reason).toContain("resolution write failed");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
    expect(harness.deps.releaseResolution).toHaveBeenCalledWith("conflict-1", ACTOR);
    expect(harness.deps.scheduleVault).not.toHaveBeenCalled();
  });

  it("leaves a conflict with no locations open when recording the resolution throws", async () => {
    // Round 11 (o1U2): with no locations there is no first location
    // to blame for the recording failure, so no failed edit is
    // pushed, but the resolve still fails and the claim is released.
    // On the parent head the throw escapes resolveConflict instead
    // of returning a failed result.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      values: [
        {
          displayValue: "$100/week",
          displayValues: ["$100/week"],
          normalized: (100 * 52) / 12,
          locations: []
        },
        {
          displayValue: "$200/week",
          displayValues: ["$200/week"],
          normalized: (200 * 52) / 12,
          locations: []
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.deps.markResolved.mockRejectedValueOnce(new Error("resolution write failed"));
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("stays open");
    expect(result.edits).toEqual([]);
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
    expect(harness.deps.releaseResolution).toHaveBeenCalledWith("conflict-1", ACTOR);
    expect(harness.deps.scheduleVault).not.toHaveBeenCalled();
  });

  it("fails a plain hours location when another occurrence names a day", async () => {
    // Round 10 (n80x): a plain hours conflict names no day, so only
    // occurrences in segments naming no day may be rewritten. The
    // Saturday sentence states the same hours for a day, so the
    // location fails and the conflict stays open instead of rewriting
    // Saturday's hours as plain hours. On the parent head the plain
    // replace rewrites every occurrence.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8am-6pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Hours 9am-5pm. Sat 9am-5pm.";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(harness.state.identityDoc).toBe("Hours 9am-5pm. Sat 9am-5pm.");
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("failed");
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
  });

  it("rewrites plain hours when no occurrence names a day", async () => {
    // Round 10 (n80x): a plain hours conflict whose every occurrence
    // sits in a segment naming no day rewrites as before; the
    // segment-aware plain path only changes behavior when a day is
    // named.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8am-6pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Hours 9am-5pm.";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Hours 8am-6pm.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("fails a plain hours location whose excerpt only names a day", async () => {
    // Round 10 (n80x): a plain hours conflict has no day-less
    // occurrence in the section, so there is no plain-hours sentence
    // to rewrite. The location fails and the conflict stays open
    // instead of rewriting Saturday's hours as plain hours.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8am-6pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Sat 9am-5pm.";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(harness.state.identityDoc).toBe("Sat 9am-5pm.");
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("failed");
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
  });

  it("fails when two sentences carry the excerpt for the same day", async () => {
    // Round 8 (lk7a): two sentences both name the weekday and both
    // state the stale hours, so the sentence to rewrite cannot be
    // pinned down. The location fails and the conflict stays open
    // instead of guessing which sentence to rewrite.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours:weekday",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8am-6pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Weekdays 9am-5pm. Monday-Friday 9am-5pm.";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(harness.state.identityDoc).toBe("Weekdays 9am-5pm. Monday-Friday 9am-5pm.");
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("failed");
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
  });

  it("fails when no sentence carries the excerpt for the day in question", async () => {
    // Round 8 (lk7a): the section states the hours only for Saturday,
    // so there is no weekday sentence to rewrite. The location fails
    // and the conflict stays open instead of rewriting the Saturday
    // sentence by mistake.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours:weekday",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8am-6pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Saturday 9am-5pm.";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(harness.state.identityDoc).toBe("Saturday 9am-5pm.");
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("failed");
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
  });

  it("fails a non-money location whose excerpt moved", async () => {
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8am-6pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Open 10am-4pm.";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "9am-5pm", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(result.edits[0]?.status).toBe("failed");
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
  });

  it("rewrites excerpts that do not parse as facts by literal text", async () => {
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "address",
      kind: "address",
      values: [
        {
          displayValue: "downtown",
          displayValues: ["downtown"],
          normalized: "downtown",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "downtown", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "uptown",
          displayValues: ["uptown"],
          normalized: "uptown",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "uptown", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "We are downtown.";
    harness.state.memoryDoc = "We are uptown.";
    const result = await resolveConflict(BIZ, "conflict-1", "downtown", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    // Identity already says the confirmed value, so it is skipped, not
    // rewritten; memory is the location rewritten by literal text.
    expect(result.edits[0]?.status).toBe("skipped");
    expect(result.edits[1]?.status).toBe("rewritten");
    expect(harness.state.memoryDoc).toBe("We are downtown.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("fails an unparseable excerpt that is nowhere in the text", async () => {
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "address",
      kind: "address",
      values: [
        {
          displayValue: "downtown",
          displayValues: ["downtown"],
          normalized: "downtown",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "downtown", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "uptown",
          displayValues: ["uptown"],
          normalized: "uptown",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "uptown", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "We are midtown.";
    harness.state.memoryDoc = "We are uptown.";
    const result = await resolveConflict(BIZ, "conflict-1", "downtown", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(result.edits[0]?.status).toBe("failed");
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
  });

  it("counts two skipped locations in the plural in the summary", async () => {
    const conflict = kypConflict();
    conflict.values[1]?.locations.push({
      source: "flow",
      location: "flow flow-2 step 0 body",
      excerpt: "$200/week",
      ref: { kind: "flow", flowId: "flow-2", flowName: "KYP Leads 2", stepId: "send_sms", field: "body" }
    });
    const harness = makeHarness({
      getConflict: vi.fn(async () => conflict),
      fetchFlow: vi.fn(async () => null)
    });
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(result.message).toBe(
      "Confirmed $200/week. 2 locations updated, 1 already-sent message left as history, 2 locations had nothing left to rewrite."
    );
  });

  it("rewrites a memory fact whose price lives only in source_text", async () => {
    const factConflict: KnowledgeConflictRow = {
      ...kypConflict(),
      values: [
        {
          displayValue: "$100/week",
          displayValues: ["$100/week"],
          normalized: (100 * 52) / 12,
          locations: [
            {
              source: "memory_fact",
              location: "memory fact weekly_price",
              excerpt: "$100/week",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "weekly_price",
                subjectEntityId: "entity-1"
              }
            }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => factConflict) });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: null,
        object_entity_id: null,
        source_text: "The owner said the weekly fee is $100/week."
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    const factCall = harness.deps.replaceFact.mock.calls[0] as unknown[];
    expect(factCall[1]).toMatchObject({ objectValue: "$200/week" });
  });

  it("rewrites every spelling of the stale value in one section", async () => {
    const { state, deps } = makeHarness();
    state.identityDoc = "## Pricing\nOur weekly rate is $100/week ($100 per week).";
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(result.ok).toBe(true);
    expect(state.identityDoc).toBe("## Pricing\nOur weekly rate is $200/week ($200/week).");
    expect(state.identityDoc).not.toContain("$100");
  });

  it("rewrites a stale value repeated in a second Pricing section", async () => {
    const { state, deps } = makeHarness();
    state.identityDoc =
      "## Pricing\nOur weekly rate is $100/week.\n\n## Pricing\nAlso $100/week here.";
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(result.ok).toBe(true);
    expect(state.identityDoc).not.toContain("$100/week");
    expect(state.identityDoc).toBe(
      "## Pricing\nOur weekly rate is $200/week.\n\n## Pricing\nAlso $200/week here."
    );
    // Two identity records, one per rewritten section.
    expect(result.edits.filter((e) => e.source === "identity")).toHaveLength(2);
  });

  it("rewrites a double-spaced spelling of the stale value in a document", async () => {
    const { state, deps } = makeHarness();
    // The whole-match money walk reads "$100  /  week" as one mention,
    // so the loose spacing no longer strands a stale copy.
    state.memoryDoc = "The price is $100  /  week.";
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(result.ok).toBe(true);
    expect(state.memoryDoc).toBe("The price is $200/week.");
    expect(deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites a double-spaced spelling of the stale value in a flow step", async () => {
    const { state, deps } = makeHarness();
    (state.flowDef.steps as Array<Record<string, unknown>>)[0]!.body =
      "Our weekly rate is $200  /  week.";
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(result.ok).toBe(true);
    const step = (state.flowDef.steps as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    expect(step.body).toBe("Our weekly rate is $200/week.");
    expect(deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("treats a memory fact that already says the confirmed value as done", async () => {
    const factConflict: KnowledgeConflictRow = {
      ...kypConflict(),
      values: [
        {
          displayValue: "$100/week",
          displayValues: ["$100/week"],
          normalized: (100 * 52) / 12,
          locations: [
            {
              source: "memory_fact",
              location: "memory fact weekly_price",
              excerpt: "$100/week",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "weekly_price",
                subjectEntityId: "entity-1"
              }
            }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => factConflict) });
    harness.state.facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "$200/week",
        object_entity_id: null
      }
    ];
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).not.toHaveBeenCalled();
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("reports the rollback as incomplete when a revert fails", async () => {
    const { state, deps } = makeHarness({
      fetchFlow: vi.fn(async () => ({
        id: FLOW_ID,
        business_id: BIZ,
        name: "KYP Leads",
        enabled: true,
        definition: { version: 1, trigger: { type: "manual" }, steps: [] },
        created_by: null,
        created_at: "2026-11-01T00:00:00Z",
        updated_at: "2026-11-01T00:00:00Z"
      }))
    });
    let knowledgeWrites = 0;
    vi.mocked(deps.updateKnowledge).mockImplementation(
      async (_biz: string, args: Record<string, unknown>) => {
        knowledgeWrites += 1;
        if (knowledgeWrites > 1) return { ok: false, message: "save refused" };
        const spliced = replaceIdentitySection(
          state.identityDoc,
          { index: args.sectionIndex as number },
          args.content as string
        );
        if (!spliced.ok) return spliced;
        state.identityDoc = spliced.next;
        return {
          ok: true as const,
          sections: splitIdentitySections(state.identityDoc).map((s) => ({
            ...s,
            content: sectionBody(s)
          })),
          total_chars: state.identityDoc.length
        };
      }
    );
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("stays open");
    // The identity revert failed, so the confirmed value is still there
    // and the vault re-syncs to reflect the half-applied state.
    expect(state.identityDoc).toContain("$200/week");
    expect(deps.scheduleVault).toHaveBeenCalledWith(BIZ);
  });

  it("rewrites a double-spaced spelling of the stale value", async () => {
    const { state, deps } = makeHarness();
    // The whole-match money walk reads "$100  /  week" as one mention,
    // so the loose spacing no longer strands a stale copy.
    state.identityDoc = "## Pricing\nOur weekly rate is $100  /  week.";
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(result.ok).toBe(true);
    expect(state.identityDoc).toBe("## Pricing\nOur weekly rate is $200/week.");
    expect(deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("leaves a range containing the stale value untouched on confirm", async () => {
    const { state, deps } = makeHarness();
    state.identityDoc =
      "## Pricing\nOur weekly rate is $100/week, and the range plan is $50-$100/week.";
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(result.ok).toBe(true);
    expect(state.identityDoc).toBe(
      "## Pricing\nOur weekly rate is $200/week, and the range plan is $50-$100/week."
    );
  });

  it("leaves decimal and thousands-separated amounts untouched on confirm", async () => {
    // The stale value is the bare $100 fee, so the old substring replace
    // would have corrupted the $100.50 setup and the $100,000 budget
    // sitting next to it.
    const amountConflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "price:amount",
      values: [
        {
          displayValue: "$100",
          displayValues: ["$100"],
          normalized: 100,
          locations: [
            { source: "identity", location: "identity.md", excerpt: "$100", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "$200",
          displayValues: ["$200"],
          normalized: 200,
          locations: [
            { source: "memory", location: "memory.md", excerpt: "$200", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const { state, deps } = makeHarness({
      getConflict: vi.fn(async () => amountConflict)
    });
    state.identityDoc = "## Pricing\nSetup is $100.50, budget is $100,000, fee is $100.";
    state.memoryDoc = "Fee is $200.";
    const result = await resolveConflict(BIZ, "conflict-1", "$200", ACTOR, deps);
    expect(result.ok).toBe(true);
    expect(state.identityDoc).toBe(
      "## Pricing\nSetup is $100.50, budget is $100,000, fee is $200."
    );
  });

  it("fails every location when the confirmed value restates the stale value", async () => {
    // The owner confirmed "$200/week (was $100/week)": rewriting the
    // identity and memory spots would leave "(was $100/week)" behind,
    // and rewriting the flow step would leave "$200/week" behind, so
    // each location fails the stale-copy guard before anything is
    // written and the conflict stays open.
    const { state, deps } = makeHarness();
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week (was $100/week)", ACTOR, deps);
    expect(result.ok).toBe(false);
    expect(result.edits.map((edit) => edit.status)).toEqual([
      "failed",
      "failed",
      "failed",
      "skipped"
    ]);
    expect(result.edits.slice(0, 3).map((edit) => edit.reason)).toEqual([
      "A stale copy of the old value remains, so this spot was left unchanged.",
      "A stale copy of the old value remains, so this spot was left unchanged.",
      "A stale copy of the old value remains, so this spot was left unchanged."
    ]);
    expect(result.message).toContain("3 locations could not be updated");
    expect(deps.markResolved).not.toHaveBeenCalled();
    expect(state.identityDoc).toBe("## Pricing\nOur weekly rate is $100/week.");
    expect(state.memoryDoc).toBe("The owner confirmed the price is $100/week.");
    expect(
      (state.flowDef.steps as Array<Record<string, unknown>>)[0]?.body
    ).toBe("Our weekly rate is $200/week.");
  });

  it("rewrites each shared memory-fact predicate once, so undo succeeds", async () => {
    const factConflict: KnowledgeConflictRow = {
      ...kypConflict(),
      values: [
        {
          displayValue: "$100/week",
          displayValues: ["$100/week"],
          normalized: (100 * 52) / 12,
          locations: [
            {
              source: "memory_fact",
              location: "memory fact weekly_price",
              excerpt: "$100/week",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "weekly_price",
                subjectEntityId: "entity-1"
              }
            },
            {
              source: "memory_fact",
              location: "memory fact weekly_price",
              excerpt: "$100/week",
              ref: {
                kind: "memory_fact",
                factId: "fact-2",
                predicate: "weekly_price",
                subjectEntityId: "entity-1"
              }
            }
          ]
        }
      ]
    };
    // The graph replace retires every fact for the predicate, so the
    // mock has to move like the real graph: after the first rewrite the
    // only fact left says the confirmed value.
    const facts: Array<Record<string, unknown>> = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "$100/week",
        object_entity_id: null
      },
      {
        id: "fact-2",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "weekly_price",
        object_value: "$100/week",
        object_entity_id: null
      }
    ];
    const harness = makeHarness({
      getConflict: vi.fn(async () => factConflict),
      listFacts: vi.fn(async () => facts as unknown as MemoryFactRow[]),
      replaceFact: vi.fn(async (_biz: string, input: Record<string, unknown>) => {
        facts.length = 0;
        facts.push({
          id: "fact-1",
          business_id: BIZ,
          subject_entity_id: "entity-1",
          predicate: "weekly_price",
          object_value: input.objectValue as string,
          object_entity_id: null,
          // Round 31: the undo matches on the source text too, so
          // the mock must move the source text like the live graph
          // replace does.
          source_text: input.sourceText as string
        });
        return { factId: "fact-1", retired: 2, inserted: true };
      })
    });
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(1);
    expect(result.edits.map((e) => e.status)).toEqual(["rewritten", "skipped"]);
    expect(result.message).toBe(
      "Confirmed $200/week. 1 location updated, 1 location had nothing left to rewrite."
    );
    // Undo reverts the one real rewrite; the skipped second location
    // recorded nothing to undo, so the whole undo succeeds.
    const resolution = harness.deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const resolvedRow: KnowledgeConflictRow = {
      ...factConflict,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...harness.deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(true);
    expect(harness.deps.replaceFact).toHaveBeenCalledTimes(2);
    expect(harness.deps.reopen).toHaveBeenCalledWith("conflict-1");
  });

  it("never invents a before for a spot that already says the confirmed value", async () => {
    const { state, deps } = makeHarness();
    // The owner already wrote the confirmed value in identity, twice in
    // one section: the rate itself and an independent premium line.
    state.identityDoc = "## Pricing\nOur weekly rate is $200/week, premium is $200/week.";
    const result = await resolveConflict(BIZ, "conflict-1", "$200/week", ACTOR, deps);
    expect(result.ok).toBe(true);
    expect(result.edits[0]?.status).toBe("skipped");
    expect(result.edits[0]?.reason).toContain("already says the confirmed value");
    // Undo puts memory back but never touches the owner's own $200/week
    // occurrences in identity.
    const resolution = deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const resolvedRow: KnowledgeConflictRow = {
      ...kypConflict(),
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(true);
    expect(state.identityDoc).toBe(
      "## Pricing\nOur weekly rate is $200/week, premium is $200/week."
    );
    expect(state.memoryDoc).toContain("$100/week");
  });

  it("rewrites $500 and up without corrupting the next word", async () => {
    const amountConflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "price:amount",
      values: [
        {
          displayValue: "$500",
          displayValues: ["$500"],
          normalized: 500,
          locations: [
            { source: "identity", location: "identity.md", excerpt: "$500", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "$600",
          displayValues: ["$600"],
          normalized: 600,
          locations: [
            { source: "memory", location: "memory.md", excerpt: "$600", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const { state, deps } = makeHarness({
      getConflict: vi.fn(async () => amountConflict)
    });
    state.identityDoc = "## Pricing\nSetup is $500 and up.";
    state.memoryDoc = "Setup is $600 and up.";
    const result = await resolveConflict(BIZ, "conflict-1", "$600", ACTOR, deps);
    expect(result.ok).toBe(true);
    expect(state.identityDoc).toBe("## Pricing\nSetup is $600 and up.");
    expect(state.identityDoc).not.toContain("$600nd");
  });

  it("leaves an already-sent message as history on undo", async () => {
    const resolution: ConflictResolution = {
      confirmedValue: "$200/week",
      confirmedBy: ACTOR,
      resolvedAt: "2026-11-20T16:00:00Z",
      edits: [
        {
          location: "sent email 2026-11-18",
          source: "email_outbound",
          before: "$800/month",
          after: "$800/month",
          status: "rewritten",
          ref: { kind: "outbound", table: "email_log", rowId: "email-1" }
        }
      ]
    };
    const resolvedRow: KnowledgeConflictRow = {
      ...kypConflict(),
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const { deps } = makeHarness({ getConflict: vi.fn(async () => resolvedRow) });
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, deps);
    expect(undone.ok).toBe(true);
    expect(undone.edits).toHaveLength(1);
    expect(undone.edits[0]?.status).toBe("skipped");
    expect(deps.reopen).toHaveBeenCalledWith("conflict-1");
  });

  it("raises no hours conflict for a pipe sentence that must not rewrite weekday hours", () => {
    // Round 21 (blocker 2): identity "Open 9am-5pm | Mon-Fri |
    // Sat 10am-2pm." against memory "Open 10am-2pm. Mon-Fri
    // 9am-5pm." used to raise a false hours conflict, and
    // confirming 10am-2pm rewrote the identity to "Open 10am-2pm
    // | Mon-Fri | Sat 10am-2pm.", destroying the weekday hours.
    // The pipe sentence is dropped in detection now, so no hours
    // conflict is raised at all and the weekday hours survive.
    const identitySource = {
      source: "identity" as const,
      location: "identity.md",
      text: "## Hours\nOpen 9am-5pm | Mon-Fri | Sat 10am-2pm.",
      ref: { kind: "identity" } as const
    };
    const memorySource = {
      source: "memory" as const,
      location: "memory.md",
      text: "Open 10am-2pm. Mon-Fri 9am-5pm.",
      ref: { kind: "memory" } as const
    };
    const conflicts = detectConflicts([identitySource, memorySource]);
    expect(conflicts.filter((c) => c.factKey === "hours")).toHaveLength(0);
    expect(conflicts).toHaveLength(0);
    // The memory side still states its own hours: the weekday
    // fact is real, it just has nothing to conflict with now.
    expect(
      extractFacts(memorySource).map((f) => `${f.factKey}=${f.displayValue}`)
    ).toEqual(["hours=10am-2pm", "hours:weekday=9am-5pm"]);
  });

  it("raises no hours:friday conflict for a gym continuation led by a loose open", () => {
    // Round 28 (item 1, Bugbot 69BtYH): identity "Open 9am-5pm.
    // Gym 5am-11pm, open late Fri 5am-1am." against memory "Friday
    // 9am-5pm." used to raise a false hours:friday conflict: the
    // loose "open" lead made the late-Friday range business hours,
    // and a 9am-5pm confirm rewrote the gym to "open late Fri
    // 9am-5pm". The range is the gym's continuation, so no Friday
    // fact is emitted and no conflict is raised at all.
    const identitySource = {
      source: "identity" as const,
      location: "identity.md",
      text: "## Hours\nOpen 9am-5pm. Gym 5am-11pm, open late Fri 5am-1am.",
      ref: { kind: "identity" } as const
    };
    const memorySource = {
      source: "memory" as const,
      location: "memory.md",
      text: "## Hours\nFriday 9am-5pm.",
      ref: { kind: "memory" } as const
    };
    const conflicts = detectConflicts([identitySource, memorySource]);
    expect(conflicts.filter((c) => c.factKey === "hours:friday")).toHaveLength(0);
    expect(conflicts).toHaveLength(0);
    // The memory side still states its own hours: the Friday fact
    // is real, it just has nothing to conflict with now.
    expect(
      extractFacts(memorySource).map((f) => `${f.factKey}=${f.displayValue}`)
    ).toEqual(["hours:friday=9am-5pm"]);
    expect(
      extractFacts(identitySource).map((f) => `${f.factKey}=${f.displayValue}`)
    ).toEqual(["hours=9am-5pm"]);
  });

  it("rewrites the weekday hours when the lead uses connector words", async () => {
    // Round 29 (item 1, Bugbot 69CI73): identity "## Hours\nPool
    // 8am-8pm, hours are Mon-Fri 9am-5pm. Sat 10am-2pm." against
    // memory "## Hours\nMon-Fri 6am-7am." used to raise no weekday
    // conflict at all: the "hours are" lead failed the follow test,
    // so the Saturday sentence armed the amenity-led walk and the
    // weekday range was skipped as the pool's. Confirming 6am-7am
    // must rewrite the weekday range and leave the pool and
    // Saturday ranges byte-identical.
    const identityDoc = "## Hours\nPool 8am-8pm, hours are Mon-Fri 9am-5pm. Sat 10am-2pm.";
    const memoryDoc = "## Hours\nMon-Fri 6am-7am.";
    const conflict = detectedHoursConflict(identityDoc, memoryDoc, "hours:weekday");
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = identityDoc;
    harness.state.memoryDoc = memoryDoc;
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe(
      "## Hours\nPool 8am-8pm, hours are Mon-Fri 6am-7am. Sat 10am-2pm."
    );
    expect(harness.state.memoryDoc).toBe(memoryDoc);
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("rewritten");
    expect(identityEdit?.before).toBe("Pool 8am-8pm, hours are Mon-Fri 9am-5pm. Sat 10am-2pm.");
    expect(identityEdit?.after).toBe("Pool 8am-8pm, hours are Mon-Fri 6am-7am. Sat 10am-2pm.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites only the plain hours occurrence when a skipped range shares the excerpt", async () => {
    // Round 22 (part 1, test a): identity "Open 9am-5pm,
    // holidays 9am-5pm." against memory "Open 6am-7am.": the
    // confirm rewrites only the first 9am-5pm and leaves the
    // holidays range exactly as written. On the parent head the
    // plain replace rewrites every occurrence, including the
    // skipped one.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "6am-7am",
          displayValues: ["6am-7am"],
          normalized: "360-420",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "6am-7am", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Open 9am-5pm, holidays 9am-5pm.";
    harness.state.memoryDoc = "Open 6am-7am.";
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Open 6am-7am, holidays 9am-5pm.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("leaves a skipped lunch range alone on a weekday confirm", async () => {
    // Round 22 (part 1, test b): identity "Mon-Fri 9am-5pm,
    // closed for lunch 12pm-1pm.": no lunch range changes on the
    // weekday confirm, or on any confirm: the lunch hours are
    // skipped in detection, so they are never a rewrite target.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours:weekday",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "6am-7am",
          displayValues: ["6am-7am"],
          normalized: "360-420",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "6am-7am", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Mon-Fri 9am-5pm, closed for lunch 12pm-1pm.";
    harness.state.memoryDoc = "Mon-Fri 6am-7am.";
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Mon-Fri 6am-7am, closed for lunch 12pm-1pm.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("fails a plain hours location whose excerpt only sits in a skipped range", async () => {
    // Round 22 (part 1, fail closed): the excerpt "9am-5pm"
    // occurs only as holidays hours, so there is no plain-hours
    // occurrence to rewrite. The location fails and the conflict
    // stays open instead of editing the skipped range. On the
    // parent head the plain replace rewrites the holidays range.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "6am-7am",
          displayValues: ["6am-7am"],
          normalized: "360-420",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "6am-7am", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "holidays 9am-5pm.";
    harness.state.memoryDoc = "Open 6am-7am.";
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(harness.state.identityDoc).toBe("holidays 9am-5pm.");
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("failed");
    // Issue #2348: the source did not move, so the failure says the
    // hours cannot be edited automatically instead.
    expect(identityEdit?.reason).toBe(
      "The hours sit in a range that can't be edited automatically, so this spot was left unchanged."
    );
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
  });

  it("names the uneditable range when a document excerpt only sits in a skipped range", async () => {
    // Issue #2348, document path: the stale hours in memory.md occur
    // only as a lunch range, so nothing is rewritten and the failure
    // does not claim the text moved.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "9am-5pm", ref: { kind: "memory" } }
          ]
        },
        {
          displayValue: "6am-7am",
          displayValues: ["6am-7am"],
          normalized: "360-420",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "6am-7am", ref: { kind: "identity" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Open 6am-7am.";
    harness.state.memoryDoc = "Closed for lunch 9am-5pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(harness.state.memoryDoc).toBe("Closed for lunch 9am-5pm.");
    const memoryEdit = result.edits.find((edit) => edit.ref.kind === "memory");
    expect(memoryEdit?.status).toBe("failed");
    expect(memoryEdit?.reason).toBe(
      "The hours sit in a range that can't be edited automatically, so this spot was left unchanged."
    );
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
  });

  it("names the uneditable range when a flow excerpt only sits in a skipped range", async () => {
    // Issue #2348, flow path: the stale hours in the step occur only
    // as by-appointment hours, so the step is left alone and the
    // failure does not claim the text moved.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            {
              source: "flow",
              location: "flow KYP Leads, step send_sms (send_sms)",
              excerpt: "9am-5pm",
              ref: {
                kind: "flow",
                flowId: FLOW_ID,
                flowName: "KYP Leads",
                stepId: "send_sms",
                field: "body"
              }
            }
          ]
        },
        {
          displayValue: "6am-7am",
          displayValues: ["6am-7am"],
          normalized: "360-420",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "6am-7am", ref: { kind: "identity" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Open 6am-7am.";
    harness.state.memoryDoc = "Open 6am-7am.";
    (harness.state.flowDef.steps as Array<Record<string, unknown>>)[0]!.body =
      "Visits by appointment 9am-5pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "6am-7am", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    const step = (harness.state.flowDef.steps as Array<Record<string, unknown>>)[0] as Record<
      string,
      unknown
    >;
    expect(step.body).toBe("Visits by appointment 9am-5pm.");
    expect(harness.deps.persistFlow).not.toHaveBeenCalled();
    const flowEdit = result.edits.find((edit) => edit.ref.kind === "flow");
    expect(flowEdit?.status).toBe("failed");
    expect(flowEdit?.reason).toBe(
      "The hours sit in a range that can't be edited automatically, so this spot was left unchanged."
    );
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
  });

  it("keeps the moved message when the stale hours are really gone", async () => {
    // Issue #2348 guard: an excerpt that no longer appears anywhere
    // really did move, so it keeps the moved message instead of the
    // uneditable-range one.
    const harness = makeHarness({ getConflict: vi.fn(async () => hoursConflict("hours")) });
    harness.state.identityDoc = "Open 10am-4pm.";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(harness.state.identityDoc).toBe("Open 10am-4pm.");
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("failed");
    expect(identityEdit?.reason).toBe(
      "The source sentence moved since detection, so this edit couldn't apply automatically and the spot was left unchanged."
    );
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
  });

  it("resolves every hours fact in the corpus end to end", async () => {
    // Round 18: the property that stops the round-by-round churn.
    // Round 19: it holds unconditionally, with no exemption list.
    // For every hours fact detection emits from a corpus sentence,
    // build a memory source that states the fact's hours as 6am-7am
    // and drive the pair through the real resolveConflict harness:
    // exactly one conflict is detected for the key, the confirm
    // returns ok, and identity ends up exactly equal to memory.
    // Redaction must cover every occurrence whose bound days overlap
    // the key, and neither source may conflict with itself. The
    // memory changes exactly the occurrences that state the fact:
    // the ones whose bound day set equals the key (for a day key),
    // or that bind to no day (for bare hours), read off the
    // hand-written corpus row, not off the binder under test, so
    // the test catches a binder that binds the wrong days. The
    // confirm must change only those occurrences: every
    // other occurrence of the excerpt stays exactly as written.
    // A suppressed row emits no hours fact, so it takes no case.
    const CONFIRMED = "6am-7am";
    const replaceAt = (text: string, offsets: number[], excerpt: string): string => {
      let next = text;
      for (const offset of [...offsets].sort((a, b) => b - a)) {
        next = next.slice(0, offset) + CONFIRMED + next.slice(offset + excerpt.length);
      }
      return next;
    };
    for (const { sentence, ranges, suppressed } of DAY_BINDING_CORPUS) {
      if (suppressed) continue;
      const groups = new Map<string, { key: string; excerpt: string }>();
      for (const range of ranges) {
        if (range.skipped) continue;
        groups.set(`${range.key}|${range.excerpt}`, { key: range.key, excerpt: range.excerpt });
      }
      for (const { key, excerpt } of groups.values()) {
        const qualifier = key === "hours" ? null : key.slice("hours:".length);
        const targetDays = qualifier === null ? new Set<string>() : daysForKey(key);
        // Round 23: the occurrences stating this fact come from
        // the hand-written corpus row, not from the binder under
        // test: a day key is stated by the ranges the row keys to
        // it, bare hours by the ranges the row keys to "hours".
        // The binder used to choose the target too, so a
        // mis-binding passed by agreeing with itself (round 21
        // bound "Wed 10am-2pm" to Wednesday alone, and the test
        // built a memory that agreed). A skipped occurrence states
        // no fact at all, so it is never targeted: the memory
        // keeps it as written, and the tail check below asserts
        // the confirm leaves every skipped range byte-identical.
        // A day-less occurrence never states a day's hours.
        const targeted: number[] = [];
        {
          let cursor = 0;
          for (const range of ranges) {
            const offset = sentence.indexOf(range.excerpt, cursor);
            expect(offset, `${sentence} / ${range.excerpt}`).toBeGreaterThanOrEqual(0);
            cursor = offset + range.excerpt.length;
            if (!range.skipped && range.key === key && range.excerpt === excerpt) {
              targeted.push(offset);
            }
          }
        }
        expect(targeted.length, `${sentence} / ${key} targeted`).toBeGreaterThan(0);
        const memorySentence = replaceAt(sentence, targeted, excerpt);
        const identityDoc = `## Hours\n${sentence}.`;
        const memoryDoc = `## Hours\n${memorySentence}.`;
        const identitySource = {
          source: "identity" as const,
          location: "identity.md",
          text: identityDoc,
          ref: { kind: "identity" } as const
        };
        const memorySource = {
          source: "memory" as const,
          location: "memory.md",
          text: memoryDoc,
          ref: { kind: "memory" } as const
        };
        const conflicts = detectConflicts([identitySource, memorySource]);
        const matching = conflicts.filter((c) => c.factKey === key);
        expect(matching, `${sentence} / ${key}`).toHaveLength(1);
        // Neither source conflicts with itself, unconditionally:
        // a sentence stating two values for one key emits no fact
        // for that key at all, so a single source never disagrees
        // with itself.
        expect(detectConflicts([memorySource]), `${sentence} / ${key} memory`).toHaveLength(0);
        expect(detectConflicts([identitySource]), `${sentence} / ${key} identity`).toHaveLength(0);
        // Redaction covers every occurrence whose bound days overlap
        // the key. Bare hours names no day, so there is no qualifier
        // to redact for.
        if (qualifier !== null) {
          const offsets = dayQualifiedExcerptSpans(sentence, excerpt, qualifier).map((span) => span.start);
          for (const found of plainHoursOccurrences(sentence, excerpt)) {
            if ([...found.days].some((day) => targetDays.has(day))) {
              expect(offsets, `${sentence} / ${key} offset ${found.index}`).toContain(found.index);
            }
          }
        }
        const detected = matching[0] as NonNullable<(typeof matching)[number]>;
        const conflictRow = {
          ...kypConflict(),
          fact_key: detected.factKey,
          fact_label: detected.factLabel,
          kind: detected.kind,
          values: detected.values
        };
        const harness = makeHarness({ getConflict: vi.fn(async () => conflictRow) });
        harness.state.identityDoc = identityDoc;
        harness.state.memoryDoc = memoryDoc;
        const result = await resolveConflict(BIZ, "conflict-1", CONFIRMED, ACTOR, harness.deps);
        expect(result.ok, `${sentence} / ${key}: ${result.message}`).toBe(true);
        expect(harness.state.identityDoc, `${sentence} / ${key}`).toBe(harness.state.memoryDoc);
        // The confirm changes only the targeted occurrences: every
        // other occurrence of the excerpt stays exactly as written.
        // The docs share the "## Hours\n" prefix, so sentence
        // offsets shift by its length; replacements before an
        // occurrence shift it by the length difference.
        const prefix = "## Hours\n".length;
        const targetedDoc = targeted.map((offset) => offset + prefix);
        const shiftAt = (offset: number): number =>
          targetedDoc
            .filter((target) => target < offset)
            .reduce((shift, target) => shift + (CONFIRMED.length - excerpt.length), 0);
        for (const found of plainHoursOccurrences(sentence, excerpt)) {
          const docOffset = found.index + prefix;
          const at = docOffset + shiftAt(docOffset);
          if (targetedDoc.includes(docOffset)) {
            expect(
              harness.state.identityDoc.slice(at, at + CONFIRMED.length),
              `${sentence} / ${key} targeted ${found.index}`
            ).toBe(CONFIRMED);
          } else {
            expect(
              harness.state.identityDoc.slice(at, at + excerpt.length),
              `${sentence} / ${key} untargeted ${found.index}`
            ).toBe(excerpt);
          }
        }
      }
    }
  });

  it("rewrites a phone split by a line break when another section already holds the confirmed value", async () => {
    // Round 37 (Bugbot PRRT_kwDOOKLE_c691lX7): the stored phone excerpt
    // is collapsed ("480 555-0199") but the raw source breaks the
    // number across a line, so the exact includes in resolve never
    // finds it as a rewrite target. The Footer section already holds
    // the confirmed value, so the old head takes the
    // alreadyConfirmedEdit branch, resolves, and leaves the stale
    // spelling live and quotable. The rewrite must replace the raw
    // spelling and only then resolve.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "phone",
      fact_label: "phone number",
      kind: "phone",
      values: [
        {
          displayValue: "480 555-0199",
          displayValues: ["480 555-0199"],
          normalized: "4805550199",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "480 555-0199", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "602-555-0100",
          displayValues: ["602-555-0100"],
          normalized: "6025550100",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "602-555-0100", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "## Contact\nCall us at 480\n555-0199.\n\n## Footer\nPhone 602-555-0100.";
    harness.state.memoryDoc = "Phone is 602-555-0100.";
    const result = await resolveConflict(BIZ, "conflict-1", "602-555-0100", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe(
      "## Contact\nCall us at 602-555-0100.\n\n## Footer\nPhone 602-555-0100."
    );
    expect(harness.state.identityDoc).not.toContain("480\n555-0199");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites a phone split by a line break when it is the only section", async () => {
    // Round 37 (Bugbot PRRT_kwDOOKLE_c691lX7): the alone case. On the
    // old head the confirm fails safe and the conflict stays open,
    // which is also wrong for the owner: it should rewrite.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "phone",
      fact_label: "phone number",
      kind: "phone",
      values: [
        {
          displayValue: "480 555-0199",
          displayValues: ["480 555-0199"],
          normalized: "4805550199",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "480 555-0199", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "602-555-0100",
          displayValues: ["602-555-0100"],
          normalized: "6025550100",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "602-555-0100", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "## Contact\nCall us at 480\n555-0199.";
    harness.state.memoryDoc = "Phone is 602-555-0100.";
    const result = await resolveConflict(BIZ, "conflict-1", "602-555-0100", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("## Contact\nCall us at 602-555-0100.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites a phone with a double space when another section already holds the confirmed value", async () => {
    // Round 37 (Bugbot PRRT_kwDOOKLE_c691lX7): same miss as the line
    // break, with two spaces instead of a newline inside the number.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "phone",
      fact_label: "phone number",
      kind: "phone",
      values: [
        {
          displayValue: "480 555-0199",
          displayValues: ["480 555-0199"],
          normalized: "4805550199",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "480 555-0199", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "602-555-0100",
          displayValues: ["602-555-0100"],
          normalized: "6025550100",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "602-555-0100", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "## Contact\nCall us at 480  555-0199.\n\n## Footer\nPhone 602-555-0100.";
    harness.state.memoryDoc = "Phone is 602-555-0100.";
    const result = await resolveConflict(BIZ, "conflict-1", "602-555-0100", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe(
      "## Contact\nCall us at 602-555-0100.\n\n## Footer\nPhone 602-555-0100."
    );
    expect(harness.state.identityDoc).not.toContain("480  555-0199");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites a phone with a double space when it is the only section", async () => {
    // Round 37 (Bugbot PRRT_kwDOOKLE_c691lX7): the alone case for the
    // double-space spelling.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "phone",
      fact_label: "phone number",
      kind: "phone",
      values: [
        {
          displayValue: "480 555-0199",
          displayValues: ["480 555-0199"],
          normalized: "4805550199",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "480 555-0199", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "602-555-0100",
          displayValues: ["602-555-0100"],
          normalized: "6025550100",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "602-555-0100", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "## Contact\nCall us at 480  555-0199.";
    harness.state.memoryDoc = "Phone is 602-555-0100.";
    const result = await resolveConflict(BIZ, "conflict-1", "602-555-0100", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("## Contact\nCall us at 602-555-0100.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites weekday hours with a double space when another section already holds the confirmed value", async () => {
    // Round 37 (Bugbot PRRT_kwDOOKLE_c691lX7): the day-qualified path.
    // The stored hours excerpt is collapsed ("9 AM to 5 PM") but the
    // raw weekday sentence has two spaces, so the exact day-sentence
    // lookup misses it and the old head takes the alreadyConfirmedEdit
    // branch (the Contact section already states the confirmed hours)
    // and resolves with the stale hours live. The rewrite must use
    // the day-qualified raw spans and replace only the weekday
    // sentence.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours:weekday",
      fact_label: "weekday hours",
      kind: "hours",
      values: [
        {
          displayValue: "9 AM to 5 PM",
          displayValues: ["9 AM to 5 PM"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9 AM to 5 PM", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8 AM to 6 PM",
          displayValues: ["8 AM to 6 PM"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8 AM to 6 PM", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "## Hours\nWeekdays 9  AM to 5 PM.\n\n## Contact\nWe answer 8 AM to 6 PM.";
    harness.state.memoryDoc = "Open 8 AM to 6 PM.";
    const result = await resolveConflict(BIZ, "conflict-1", "8 AM to 6 PM", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe(
      "## Hours\nWeekdays 8 AM to 6 PM.\n\n## Contact\nWe answer 8 AM to 6 PM."
    );
    expect(harness.state.identityDoc).not.toContain("9  AM to 5 PM");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites weekday hours with a double space when it is the only section", async () => {
    // Round 37 (Bugbot PRRT_kwDOOKLE_c691lX7): the alone case for the
    // day-qualified path. On the old head the confirm fails safe and
    // the conflict stays open.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours:weekday",
      fact_label: "weekday hours",
      kind: "hours",
      values: [
        {
          displayValue: "9 AM to 5 PM",
          displayValues: ["9 AM to 5 PM"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9 AM to 5 PM", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8 AM to 6 PM",
          displayValues: ["8 AM to 6 PM"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8 AM to 6 PM", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "## Hours\nWeekdays 9  AM to 5 PM.";
    harness.state.memoryDoc = "Open 8 AM to 6 PM.";
    const result = await resolveConflict(BIZ, "conflict-1", "8 AM to 6 PM", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("## Hours\nWeekdays 8 AM to 6 PM.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites an address split by a line break when another section already holds the confirmed value", async () => {
    // Round 37 (Bugbot PRRT_kwDOOKLE_c691lX7): same collapsed-excerpt
    // miss for an address, with the confirmed address already in the
    // Footer section.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "address",
      fact_label: "street address",
      kind: "address",
      values: [
        {
          displayValue: "123 Main St",
          displayValues: ["123 Main St"],
          normalized: "123 main st",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "123 Main St", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "456 Oak Ave",
          displayValues: ["456 Oak Ave"],
          normalized: "456 oak ave",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "456 Oak Ave", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "## Contact\nOur office is at 123\nMain St, Tempe.\n\n## Footer\nVisit us at 456 Oak Ave.";
    harness.state.memoryDoc = "The office moved to 456 Oak Ave.";
    const result = await resolveConflict(BIZ, "conflict-1", "456 Oak Ave", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe(
      "## Contact\nOur office is at 456 Oak Ave, Tempe.\n\n## Footer\nVisit us at 456 Oak Ave."
    );
    expect(harness.state.identityDoc).not.toContain("123\nMain St");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites an address split by a line break when it is the only section", async () => {
    // Round 37 (Bugbot PRRT_kwDOOKLE_c691lX7): the alone case for the
    // line-broken address.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "address",
      fact_label: "street address",
      kind: "address",
      values: [
        {
          displayValue: "123 Main St",
          displayValues: ["123 Main St"],
          normalized: "123 main st",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "123 Main St", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "456 Oak Ave",
          displayValues: ["456 Oak Ave"],
          normalized: "456 oak ave",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "456 Oak Ave", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "## Contact\nOur office is at 123\nMain St, Tempe.";
    harness.state.memoryDoc = "The office moved to 456 Oak Ave.";
    const result = await resolveConflict(BIZ, "conflict-1", "456 Oak Ave", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("## Contact\nOur office is at 456 Oak Ave, Tempe.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("undoes a whitespace-split phone rewrite and restores the raw spelling", async () => {
    // Round 37 (Bugbot PRRT_kwDOOKLE_c691lX7): the undo of the
    // line-broken phone rewrite. The resolution stores the raw
    // before text, so the undo puts the line-broken spelling back
    // and re-opens the conflict.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "phone",
      fact_label: "phone number",
      kind: "phone",
      values: [
        {
          displayValue: "480 555-0199",
          displayValues: ["480 555-0199"],
          normalized: "4805550199",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "480 555-0199", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "602-555-0100",
          displayValues: ["602-555-0100"],
          normalized: "6025550100",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "602-555-0100", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    const original = "## Contact\nCall us at 480\n555-0199.\n\n## Footer\nPhone 602-555-0100.";
    harness.state.identityDoc = original;
    harness.state.memoryDoc = "Phone is 602-555-0100.";
    const result = await resolveConflict(BIZ, "conflict-1", "602-555-0100", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe(
      "## Contact\nCall us at 602-555-0100.\n\n## Footer\nPhone 602-555-0100."
    );
    const resolution = harness.deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    expect(resolution.edits.filter((edit) => edit.status === "rewritten")).toHaveLength(1);
    const resolvedRow: KnowledgeConflictRow = {
      ...conflict,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...harness.deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(true);
    expect(harness.state.identityDoc).toBe(original);
    expect(harness.deps.reopen).toHaveBeenCalledWith("conflict-1");
  });

  it("rewrites plain hours with a double space when it is the only section", async () => {
    // Round 38 (Bugbot PRRT_kwDOOKLE_c6_CIT5, case 1): the stored
    // plain-hours excerpt is collapsed ("9am- 5pm") but the raw
    // source has two spaces, so plainHoursOccurrences never finds
    // it with exact indexOf and the old head fails the confirm
    // safe: the conflict stays open and the hold-off stays up. The
    // rewrite must find the raw spelling and replace it.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours",
      fact_label: "hours",
      kind: "hours",
      values: [
        {
          displayValue: "9am- 5pm",
          displayValues: ["9am- 5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am- 5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8am-6pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Hours 9am-  5pm.";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Hours 8am-6pm.");
    expect(harness.state.identityDoc).not.toContain("9am-  5pm");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites plain hours split by a line break when another section already holds the confirmed value", async () => {
    // Round 38 (Bugbot PRRT_kwDOOKLE_c6_CIT5, case 2): the stored
    // plain-hours excerpt is collapsed ("9am- 5pm") but the raw
    // source breaks the range across a line, so the exact indexOf
    // in plainHoursOccurrences never finds it as a rewrite target.
    // The Contact section already holds the confirmed value, so the
    // old head takes the alreadyConfirmedEdit branch, resolves, and
    // leaves the stale spelling live and quotable. The rewrite must
    // replace the raw spelling and only then resolve.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours",
      fact_label: "hours",
      kind: "hours",
      values: [
        {
          displayValue: "9am- 5pm",
          displayValues: ["9am- 5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am- 5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8am-6pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "## Hours\nHours 9am-\n5pm.\n\n## Contact\nOpen 8am-6pm.";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("## Hours\nHours 8am-6pm.\n\n## Contact\nOpen 8am-6pm.");
    expect(harness.state.identityDoc).not.toContain("9am-\n5pm");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("rewrites plain hours with a double space after 'to' when it is the only section", async () => {
    // Round 38 (Bugbot PRRT_kwDOOKLE_c6_CIT5, case 3): the stored
    // excerpt is "9 AM to 5 PM" but the raw source has two spaces
    // after "9", so confirming alone fails safe on the old head the
    // same way as case 1.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours",
      fact_label: "hours",
      kind: "hours",
      values: [
        {
          displayValue: "9 AM to 5 PM",
          displayValues: ["9 AM to 5 PM"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9 AM to 5 PM", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8 AM to 6 PM",
          displayValues: ["8 AM to 6 PM"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8 AM to 6 PM", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Open 9  AM to 5 PM.";
    harness.state.memoryDoc = "Open 8 AM to 6 PM.";
    const result = await resolveConflict(BIZ, "conflict-1", "8 AM to 6 PM", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Open 8 AM to 6 PM.");
    expect(harness.state.identityDoc).not.toContain("9  AM to 5 PM");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("still rewrites exact plain hours and resolves", async () => {
    // Round 38 (Bugbot PRRT_kwDOOKLE_c6_CIT5, case 4, control):
    // with single spaces the raw spelling is the excerpt, so
    // exact-match behavior is unchanged.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours",
      fact_label: "hours",
      kind: "hours",
      values: [
        {
          displayValue: "9am-5pm",
          displayValues: ["9am-5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am-5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8am-6pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Hours 9am-5pm.";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Hours 8am-6pm.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("undoes a collapsed-spelling plain hours rewrite and restores the raw spelling", async () => {
    // Round 38 (Bugbot PRRT_kwDOOKLE_c6_CIT5): the undo of the
    // line-broken plain hours rewrite. The resolution stores the raw
    // before text, so the undo puts the line-broken spelling back
    // and re-opens the conflict.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours",
      fact_label: "hours",
      kind: "hours",
      values: [
        {
          displayValue: "9am- 5pm",
          displayValues: ["9am- 5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am- 5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8am-6pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    const original = "## Hours\nHours 9am-\n5pm.\n\n## Contact\nOpen 8am-6pm.";
    harness.state.identityDoc = original;
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("## Hours\nHours 8am-6pm.\n\n## Contact\nOpen 8am-6pm.");
    const resolution = harness.deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    expect(resolution.edits.filter((edit) => edit.status === "rewritten")).toHaveLength(1);
    const resolvedRow: KnowledgeConflictRow = {
      ...conflict,
      status: "resolved",
      resolved_at: "2026-11-20T16:00:00Z",
      resolved_by: ACTOR,
      resolution
    };
    const undoDeps = { ...harness.deps, getConflict: vi.fn(async () => resolvedRow) };
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, undoDeps);
    expect(undone.ok).toBe(true);
    expect(harness.state.identityDoc).toBe(original);
    expect(harness.deps.reopen).toHaveBeenCalledWith("conflict-1");
  });

  it("rewrites only the collapsed plain hours occurrence when a skipped range shares the excerpt", async () => {
    // Round 38 (Bugbot PRRT_kwDOOKLE_c6_CIT5): the round-22
    // skipped-range rule through the raw spans. The plain
    // occurrence is collapsed ("9am-  5pm") and the holidays
    // occurrence is exact ("9am-5pm"); the confirm rewrites only
    // the plain one and leaves the holidays range exactly as
    // written.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours",
      fact_label: "hours",
      kind: "hours",
      values: [
        {
          displayValue: "9am- 5pm",
          displayValues: ["9am- 5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am- 5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8am-6pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Open 9am-  5pm, holidays 9am-5pm.";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(true);
    expect(harness.state.identityDoc).toBe("Open 8am-6pm, holidays 9am-5pm.");
    expect(harness.deps.markResolved).toHaveBeenCalledTimes(1);
  });

  it("still fails a collapsed plain hours location when another occurrence names a day", async () => {
    // Round 38 (Bugbot PRRT_kwDOOKLE_c6_CIT5): the round-10
    // day-named rule through the raw spans. The plain occurrence
    // is collapsed ("9am-  5pm") and the Saturday sentence states
    // the same hours for a day, so the location fails and the
    // conflict stays open instead of rewriting Saturday's hours
    // as plain hours.
    const conflict: KnowledgeConflictRow = {
      ...kypConflict(),
      fact_key: "hours",
      fact_label: "hours",
      kind: "hours",
      values: [
        {
          displayValue: "9am- 5pm",
          displayValues: ["9am- 5pm"],
          normalized: "540-1020",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "9am- 5pm", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "8am-6pm",
          displayValues: ["8am-6pm"],
          normalized: "480-1080",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "8am-6pm", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const harness = makeHarness({ getConflict: vi.fn(async () => conflict) });
    harness.state.identityDoc = "Hours 9am-  5pm. Sat 9am-  5pm.";
    harness.state.memoryDoc = "Open 8am-6pm.";
    const result = await resolveConflict(BIZ, "conflict-1", "8am-6pm", ACTOR, harness.deps);
    expect(result.ok).toBe(false);
    expect(harness.state.identityDoc).toBe("Hours 9am-  5pm. Sat 9am-  5pm.");
    const identityEdit = result.edits.find((edit) => edit.ref.kind === "identity");
    expect(identityEdit?.status).toBe("failed");
    expect(harness.deps.markResolved).not.toHaveBeenCalled();
  });
});

describe("businesses.phone confirmation", () => {
  const COLUMN = "(602) 555-0100";
  const OTHER = "(480) 555-0199";

  function phoneConflictRow(): KnowledgeConflictRow {
    return {
      id: "conflict-phone",
      business_id: BIZ,
      fact_key: "phone",
      fact_label: "phone number",
      kind: "phone",
      status: "open",
      detected_at: "2026-11-20T15:00:00Z",
      resolved_at: null,
      resolved_by: null,
      resolution: null,
      alerted_at: null,
      created_at: "2026-11-20T15:00:00Z",
      updated_at: "2026-11-20T15:00:00Z",
      values: [
        {
          displayValue: COLUMN,
          displayValues: [COLUMN],
          normalized: "6025550100",
          locations: [
            {
              source: "identity",
              location: "businesses.phone",
              excerpt: COLUMN,
              subject: "self",
              ref: { kind: "business_phone" }
            }
          ]
        },
        {
          displayValue: OTHER,
          displayValues: [OTHER],
          normalized: "4805550199",
          locations: [
            {
              source: "sms_outbound",
              location: "sent SMS",
              excerpt: `Call us at ${OTHER}.`,
              subject: "self",
              ref: { kind: "outbound", table: "sms_outbound_log", rowId: "sms-1" }
            }
          ]
        }
      ]
    };
  }

  it("updates the column when the owner picks the other number, and undo restores it", async () => {
    let phone: string | null = COLUMN;
    const row = phoneConflictRow();
    const deps = {
      getConflict: vi.fn(async () => row),
      claimResolution: vi.fn(async () => true), // pragma: allowlist secret
      releaseResolution: vi.fn(async () => undefined),
      readBusinessPhone: vi.fn(async () => phone),
      updateBusinessPhone: vi.fn(async (_id: string, next: string) => {
        phone = next;
      }),
      markResolved: vi.fn(async (_id: string, resolution: ConflictResolution) => {
        row.status = "resolved";
        row.resolution = resolution;
        return row;
      }),
      reopen: vi.fn(async () => {
        row.status = "open";
        return row;
      }),
      scheduleVault: vi.fn(async () => undefined)
    };
    const confirmed = await resolveConflict(BIZ, row.id, OTHER, ACTOR, deps);
    expect(confirmed.ok).toBe(true); // pragma: allowlist secret
    expect(phone).toBe("+14805550199");
    const columnEdit = confirmed.edits.find((edit) => edit.ref.kind === "business_phone");
    expect(columnEdit?.status).toBe("rewritten");
    expect(columnEdit?.before).toBe(COLUMN);
    expect(columnEdit?.after).toBe("+14805550199");

    const undone = await revertConflictResolution(BIZ, row.id, ACTOR, deps);
    expect(undone.ok).toBe(true); // pragma: allowlist secret
    expect(phone).toBe(COLUMN);
  });

  it("leaves the column alone when the owner confirms the number already stored", async () => {
    let phone: string | null = COLUMN;
    const row = phoneConflictRow();
    const updateBusinessPhone = vi.fn(async (_id: string, next: string) => {
      phone = next;
    });
    const confirmed = await resolveConflict(BIZ, row.id, COLUMN, ACTOR, {
      getConflict: vi.fn(async () => row),
      claimResolution: vi.fn(async () => true), // pragma: allowlist secret
      releaseResolution: vi.fn(async () => undefined),
      readBusinessPhone: vi.fn(async () => phone),
      updateBusinessPhone,
      markResolved: vi.fn(async () => row),
      scheduleVault: vi.fn(async () => undefined)
    });
    expect(confirmed.ok).toBe(true); // pragma: allowlist secret
    expect(updateBusinessPhone).not.toHaveBeenCalled();
    expect(confirmed.edits.find((edit) => edit.ref.kind === "business_phone")?.status).toBe("unchanged");
  });

  it("refuses a confirmed answer that is not a phone number and leaves the column alone", async () => {
    let phone: string | null = COLUMN;
    const row = phoneConflictRow();
    const updateBusinessPhone = vi.fn(async (_id: string, next: string) => {
      phone = next;
    });
    const confirmed = await resolveConflict(BIZ, row.id, "call the office", ACTOR, {
      getConflict: vi.fn(async () => row),
      claimResolution: vi.fn(async () => true), // pragma: allowlist secret
      releaseResolution: vi.fn(async () => undefined),
      readBusinessPhone: vi.fn(async () => phone),
      updateBusinessPhone,
      markResolved: vi.fn(async () => row),
      scheduleVault: vi.fn(async () => undefined)
    });
    expect(confirmed.ok).toBe(false);
    expect(confirmed.message).toContain("full number");
    expect(confirmed.edits).toEqual([]);
    expect(updateBusinessPhone).not.toHaveBeenCalled();
    expect(phone).toBe(COLUMN);
  });

  it("restores the column on undo even when the read comes back empty, and refuses a phone that changed", async () => {
    const row = phoneConflictRow();
    row.status = "resolved";
    row.resolution = {
      confirmedValue: OTHER,
      confirmedBy: ACTOR,
      resolvedAt: "2026-11-21T00:00:00Z",
      edits: [
        {
          location: "businesses.phone",
          source: "identity",
          before: COLUMN,
          after: OTHER,
          status: "rewritten",
          ref: { kind: "business_phone" }
        }
      ]
    };
    let phone: string | null = null;
    const updateBusinessPhone = vi.fn(async (_id: string, next: string) => {
      phone = next;
    });
    const deps = {
      getConflict: vi.fn(async () => row),
      readBusinessPhone: vi.fn(async () => phone),
      updateBusinessPhone,
      reopen: vi.fn(async () => row),
      scheduleVault: vi.fn(async () => undefined)
    };
    const restored = await revertConflictResolution(BIZ, row.id, ACTOR, deps);
    expect(restored.ok).toBe(true); // pragma: allowlist secret
    expect(phone).toBe(COLUMN);

    phone = "(520) 555-0133";
    row.status = "resolved";
    const refused = await revertConflictResolution(BIZ, row.id, ACTOR, deps);
    expect(refused.ok).toBe(false);
    expect(phone).toBe("(520) 555-0133");
    expect(refused.edits[0]?.status).toBe("failed");
  });

  it("does not write the column again when undo finds the prior number already there", async () => {
    const row = phoneConflictRow();
    row.status = "resolved";
    row.resolution = {
      confirmedValue: OTHER,
      confirmedBy: ACTOR,
      resolvedAt: "2026-11-21T00:00:00Z",
      edits: [
        {
          location: "businesses.phone",
          source: "identity",
          before: COLUMN,
          after: OTHER,
          status: "rewritten",
          ref: { kind: "business_phone" }
        }
      ]
    };
    const updateBusinessPhone = vi.fn(async () => undefined);
    const restored = await revertConflictResolution(BIZ, row.id, ACTOR, {
      getConflict: vi.fn(async () => row),
      readBusinessPhone: vi.fn(async () => COLUMN),
      updateBusinessPhone,
      reopen: vi.fn(async () => row),
      scheduleVault: vi.fn(async () => undefined)
    });
    expect(restored.ok).toBe(true); // pragma: allowlist secret
    expect(updateBusinessPhone).not.toHaveBeenCalled();
    expect(restored.edits[0]?.reason).toContain("already put back");
  });

  it("uses the card excerpt when the column read is empty", async () => {
    const row = phoneConflictRow();
    const updateBusinessPhone = vi.fn(async () => undefined);
    const confirmed = await resolveConflict(BIZ, row.id, OTHER, ACTOR, {
      getConflict: vi.fn(async () => row),
      claimResolution: vi.fn(async () => true), // pragma: allowlist secret
      releaseResolution: vi.fn(async () => undefined),
      readBusinessPhone: vi.fn(async () => null),
      updateBusinessPhone,
      markResolved: vi.fn(async () => row),
      scheduleVault: vi.fn(async () => undefined)
    });
    expect(confirmed.ok).toBe(true); // pragma: allowlist secret
    const edit = confirmed.edits.find((item) => item.ref.kind === "business_phone");
    expect(edit?.before).toBe(COLUMN);
    expect(updateBusinessPhone).toHaveBeenCalledWith(BIZ, "+14805550199");
  });

  it("puts a free-form prior number back unchanged on undo", async () => {
    const prior = "5188192";
    let phone: string | null = prior;
    const row = phoneConflictRow();
    const write = vi.spyOn(businesses, "updateBusinessProfileFields").mockImplementation(async (_id, patch) => {
      phone = (patch.phone as string | null | undefined) ?? null;
    });
    try {
      const deps = {
        getConflict: vi.fn(async () => row),
        claimResolution: vi.fn(async () => true), // pragma: allowlist secret
        releaseResolution: vi.fn(async () => undefined),
        readBusinessPhone: vi.fn(async () => phone),
        markResolved: vi.fn(async (_id: string, resolution: ConflictResolution) => {
          row.status = "resolved";
          row.resolution = resolution;
          return row;
        }),
        reopen: vi.fn(async () => row),
        scheduleVault: vi.fn(async () => undefined)
      };
      const confirmed = await resolveConflict(BIZ, row.id, OTHER, ACTOR, deps);
      expect(confirmed.ok).toBe(true); // pragma: allowlist secret
      expect(phone).toBe("+14805550199");
      const undone = await revertConflictResolution(BIZ, row.id, ACTOR, deps);
      expect(undone.ok).toBe(true); // pragma: allowlist secret
      expect(phone).toBe(prior);
      expect(write).toHaveBeenLastCalledWith(BIZ, { phone: prior });
    } finally {
      write.mockRestore();
    }
  });
});
