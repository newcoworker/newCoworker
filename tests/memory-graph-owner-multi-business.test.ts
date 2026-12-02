/**
 * Owner-of-multiple-businesses end to end: the identity sync runs twice
 * (James Lee owns KYP Ads, then James Lee owns Vantage Flow Media) and the
 * AI's lookup context answers "who owns KYP Ads" and "who owns Vantage
 * Flow Media" with James Lee for both.
 *
 * The Nov 26 incident: the second sync set the first owner_of fact
 * inactive, and the two facts have flipped back and forth since Sep 21
 * because owner_of was treated as single-valued. The sync path is
 * exercised for real (ingestBulletsIntoGraph -> applyGraphExtraction ->
 * retrieveGraphContext) against an in-memory store carrying the same
 * active/superseded_by transitions as the memory_facts rows; only the
 * Gemini model call is stubbed, since no live model key exists in this
 * environment.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/billing/ai-spend-meter", () => ({ meterGeminiSpendForBusiness: vi.fn() }));

import type { GraphExtraction } from "@/lib/memory/graph-extract";
import type { MemoryEntityRow, MemoryFactRow } from "@/lib/memory/graph-db";
import { ingestBulletsIntoGraph } from "@/lib/memory/graph-ingest";
import { retrieveGraphContext } from "@/lib/memory/graph-retrieval";
import { applyGraphExtraction, type GraphWriteDeps } from "@/lib/memory/graph-write";

const BIZ = "22222222-2222-4222-8222-222222222222";

function makeGraphStore() {
  const entities: MemoryEntityRow[] = [];
  const facts: MemoryFactRow[] = [];
  let next = 1;
  const newId = (prefix: string) => `${prefix}-${String(next++).padStart(4, "0")}`;
  const insertEntity = async (e: {
    business_id: string;
    kind: string;
    canonical_name: string;
    aliases: string[];
    phones: string[];
    emails: string[];
    source?: string;
    trust?: number;
    attributed_to?: string | null;
  }) => {
    // Do NOT push into entities here: applyGraphExtraction owns the index
    // and pushes the inserted row itself. Pushing here too would duplicate
    // the node, and name resolution would then see two same-name rows and
    // refuse to match either.
    const row: MemoryEntityRow = {
      id: newId("ent"),
      business_id: e.business_id,
      kind: e.kind,
      canonical_name: e.canonical_name,
      aliases: [...e.aliases],
      phones: [...e.phones],
      emails: [...e.emails],
      customer_e164: null,
      source: e.source ?? "owner_chat",
      trust: e.trust ?? 3,
      attributed_to: e.attributed_to ?? null,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z"
    };
    return row;
  };
  const updateEntity = async (
    id: string,
    patch: { aliases?: string[]; phones?: string[]; emails?: string[]; trust?: number }
  ) => {
    const row = entities.find((r) => r.id === id);
    if (!row) return;
    if (patch.aliases) row.aliases = patch.aliases;
    if (patch.phones) row.phones = patch.phones;
    if (patch.emails) row.emails = patch.emails;
    if (patch.trust !== undefined) row.trust = patch.trust;
  };
  const insertFact = async (f: {
    business_id: string;
    subject_entity_id: string;
    predicate: string;
    object_entity_id?: string | null;
    object_value?: string | null;
    source_text: string;
    source?: string;
    trust?: number;
    attributed_to?: string | null;
  }) => {
    const row: MemoryFactRow = {
      id: newId("fact"),
      business_id: f.business_id,
      subject_entity_id: f.subject_entity_id,
      predicate: f.predicate,
      object_entity_id: f.object_entity_id ?? null,
      object_value: f.object_value ?? null,
      source_text: f.source_text,
      stated_at: "2026-12-01T00:00:00Z",
      active: true,
      superseded_by: null,
      source: f.source ?? "owner_chat",
      trust: f.trust ?? 3,
      attributed_to: f.attributed_to ?? null,
      created_at: "2026-12-01T00:00:00Z"
    };
    facts.push(row);
    return row;
  };
  const writeDeps: GraphWriteDeps = {
    listEntities: async () => entities,
    insertEntity: insertEntity as never,
    updateEntity: updateEntity as never,
    listFacts: async (_businessId: string, subjectId: string, predicate: string) =>
      facts.filter(
        (f) => f.subject_entity_id === subjectId && f.predicate === predicate && f.active
      ),
    insertFact: insertFact as never,
    supersedeFacts: async (ids: string[], by: string) => {
      for (const f of facts) {
        if (ids.includes(f.id)) {
          f.active = false;
          f.superseded_by = by;
        }
      }
    },
    touchFact: async () => undefined
  };
  return {
    entities,
    facts,
    writeDeps,
    listEntities: async () => entities,
    listActiveFactsForBusiness: async () => facts.filter((f) => f.active)
  };
}

function ownerExtractionJson(businessName: string): string {
  return JSON.stringify({
    entities: [
      { ref: "e1", kind: "person", name: "James Lee", aliases: [], phones: [], emails: [] },
      { ref: "e2", kind: "organization", name: businessName, aliases: [], phones: [], emails: [] }
    ],
    facts: [{ subject_ref: "e1", predicate: "owner_of", object_ref: "e2", source_index: 0 }]
  });
}

const savedApiKey = process.env.GOOGLE_API_KEY;

beforeEach(() => {
  process.env.GOOGLE_API_KEY = "test-key";
});

afterEach(() => {
  if (savedApiKey === undefined) delete process.env.GOOGLE_API_KEY;
  else process.env.GOOGLE_API_KEY = savedApiKey;
});

describe("identity sync keeps both owner_of facts (KYP Ads + Vantage Flow Media)", () => {
  it("syncs twice and answers both ownership questions with James Lee", async () => {
    const store = makeGraphStore();
    let nextExtraction = ownerExtractionJson("KYP Ads");
    const generate = vi.fn(async () => ({
      text: nextExtraction,
      usage: { promptTokens: 10, outputTokens: 10 }
    }));
    const ingestDeps = {
      generate,
      getMode: async () => "active" as const,
      listEntities: store.listEntities,
      apply: (async (...args: Parameters<typeof applyGraphExtraction>) =>
        applyGraphExtraction(args[0], args[1], args[2], store.writeDeps, args[4])) as never
    };

    const first = await ingestBulletsIntoGraph(BIZ, ["James Lee owns KYP Ads"], ingestDeps);
    expect(first.ran).toBe(true);
    expect(first.result?.factsInserted).toBe(1);
    expect(first.result?.factsSuperseded).toBe(0);

    nextExtraction = ownerExtractionJson("Vantage Flow Media");
    const second = await ingestBulletsIntoGraph(
      BIZ,
      ["James Lee owns Vantage Flow Media"],
      ingestDeps
    );
    expect(second.ran).toBe(true);
    expect(second.result?.factsInserted).toBe(1);
    expect(second.result?.factsSuperseded).toBe(0);

    // Both facts stay active in the store.
    const activeOwner = store.facts.filter((f) => f.predicate === "owner_of" && f.active);
    expect(activeOwner).toHaveLength(2);
    expect(store.facts.filter((f) => f.predicate === "owner_of" && !f.active)).toHaveLength(0);

    // Both ownership questions retrieve James Lee.
    const kypAnswer = await retrieveGraphContext(BIZ, "who owns KYP Ads", {
      listEntities: store.listEntities,
      listFacts: store.listActiveFactsForBusiness
    });
    expect(kypAnswer.context).toContain("James Lee");
    expect(kypAnswer.context).toContain("KYP Ads");
    expect(kypAnswer.context).toContain("owner_of");

    const vfmAnswer = await retrieveGraphContext(BIZ, "who owns Vantage Flow Media", {
      listEntities: store.listEntities,
      listFacts: store.listActiveFactsForBusiness
    });
    expect(vfmAnswer.context).toContain("James Lee");
    expect(vfmAnswer.context).toContain("Vantage Flow Media");
    expect(vfmAnswer.context).toContain("owner_of");

    // Repeating both syncs changes nothing: no flip-flop on re-sync.
    nextExtraction = ownerExtractionJson("KYP Ads");
    await ingestBulletsIntoGraph(BIZ, ["James Lee owns KYP Ads"], ingestDeps);
    nextExtraction = ownerExtractionJson("Vantage Flow Media");
    await ingestBulletsIntoGraph(BIZ, ["James Lee owns Vantage Flow Media"], ingestDeps);
    expect(store.facts.filter((f) => f.predicate === "owner_of" && f.active)).toHaveLength(2);

    const kypAgain = await retrieveGraphContext(BIZ, "who owns KYP Ads", {
      listEntities: store.listEntities,
      listFacts: store.listActiveFactsForBusiness
    });
    expect(kypAgain.context).toContain("James Lee");
    const vfmAgain = await retrieveGraphContext(BIZ, "who owns Vantage Flow Media", {
      listEntities: store.listEntities,
      listFacts: store.listActiveFactsForBusiness
    });
    expect(vfmAgain.context).toContain("James Lee");
  });
});
