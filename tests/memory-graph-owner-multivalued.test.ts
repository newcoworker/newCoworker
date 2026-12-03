/**
 * owner (not just owner_of) is multi-valued: the identity extractor emits
 * free-form snake_case predicates and sometimes says "owner" instead of
 * "owner_of". owner was still single-valued, so a later "Alex owner
 * Business B" retired "Alex owner Business A" on a live identity re-sync
 * after #2384 was already in production (both new facts came out as
 * owner, the first was inserted, then the second retired it about a fifth
 * of a second later). Same bug, different predicate spelling.
 *
 * Made-up data only: Alex Rivera, Northwind Outreach, Blue Harbor Media.
 * No real customer or business names.
 */
import { describe, expect, it } from "vitest";

import type { ExtractedEntity, GraphExtraction } from "@/lib/memory/graph-extract";
import type { MemoryEntityRow, MemoryFactRow } from "@/lib/memory/graph-db";
import { applyGraphExtraction, type GraphWriteDeps } from "@/lib/memory/graph-write";

const BIZ = "22222222-2222-4222-8222-222222222222";

function makeOwnerStore() {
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
    // and pushes the inserted row itself.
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
  const deps: GraphWriteDeps = {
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
  return { entities, facts, deps };
}

const alex: ExtractedEntity = {
  ref: "e1",
  kind: "person",
  name: "Alex Rivera",
  aliases: [],
  phones: [],
  emails: []
};
const northwind: ExtractedEntity = {
  ref: "e2",
  kind: "organization",
  name: "Northwind Outreach",
  aliases: [],
  phones: [],
  emails: []
};
const blueHarbor: ExtractedEntity = {
  ref: "e3",
  kind: "organization",
  name: "Blue Harbor Media",
  aliases: [],
  phones: [],
  emails: []
};

function ownershipExtraction(
  business: ExtractedEntity,
  predicate: "owner" | "owner_of"
): GraphExtraction {
  return {
    entities: [alex, business],
    facts: [{ subjectRef: "e1", predicate, objectRef: business.ref, sourceIndex: 0 }]
  };
}

function activeFacts(facts: MemoryFactRow[], predicate: string): MemoryFactRow[] {
  return facts.filter((f) => f.predicate === predicate && f.active);
}

describe("owner is multi-valued (Alex Rivera owns two businesses)", () => {
  it("keeps both owner facts active across repeated syncs", async () => {
    const store = makeOwnerStore();
    const first = await applyGraphExtraction(
      BIZ,
      ownershipExtraction(northwind, "owner"),
      ["Alex Rivera owns Northwind Outreach"],
      store.deps
    );
    expect(first.factsInserted).toBe(1);
    expect(first.factsSuperseded).toBe(0);

    const second = await applyGraphExtraction(
      BIZ,
      ownershipExtraction(blueHarbor, "owner"),
      ["Alex Rivera owns Blue Harbor Media"],
      store.deps
    );
    expect(second.factsInserted).toBe(1);
    expect(second.factsSuperseded).toBe(0);

    // Person-to-org owner is rewritten to owner_of, so both land there.
    expect(activeFacts(store.facts, "owner_of")).toHaveLength(2);
    expect(activeFacts(store.facts, "owner")).toHaveLength(0);

    // Repeating both syncs re-states, never supersedes.
    await applyGraphExtraction(
      BIZ,
      ownershipExtraction(northwind, "owner"),
      ["Alex Rivera owns Northwind Outreach"],
      store.deps
    );
    await applyGraphExtraction(
      BIZ,
      ownershipExtraction(blueHarbor, "owner"),
      ["Alex Rivera owns Blue Harbor Media"],
      store.deps
    );
    expect(activeFacts(store.facts, "owner_of")).toHaveLength(2);
    expect(store.facts.filter((f) => f.predicate === "owner_of" && !f.active)).toHaveLength(0);
  });

  it("keeps both active when the second business syncs first", async () => {
    const store = makeOwnerStore();
    await applyGraphExtraction(
      BIZ,
      ownershipExtraction(blueHarbor, "owner"),
      ["Alex Rivera owns Blue Harbor Media"],
      store.deps
    );
    await applyGraphExtraction(
      BIZ,
      ownershipExtraction(northwind, "owner"),
      ["Alex Rivera owns Northwind Outreach"],
      store.deps
    );
    const active = activeFacts(store.facts, "owner_of");
    expect(active).toHaveLength(2);
    const owned = new Set(
      active.map((f) => store.entities.find((e) => e.id === f.object_entity_id)?.canonical_name)
    );
    expect(owned).toEqual(new Set(["Northwind Outreach", "Blue Harbor Media"]));
  });
});

describe("owner_of still multi-valued (made-up names)", () => {
  it("keeps both owner_of facts active across repeated syncs", async () => {
    const store = makeOwnerStore();
    const first = await applyGraphExtraction(
      BIZ,
      ownershipExtraction(northwind, "owner_of"),
      ["Alex Rivera owns Northwind Outreach"],
      store.deps
    );
    expect(first.factsInserted).toBe(1);
    expect(first.factsSuperseded).toBe(0);

    const second = await applyGraphExtraction(
      BIZ,
      ownershipExtraction(blueHarbor, "owner_of"),
      ["Alex Rivera owns Blue Harbor Media"],
      store.deps
    );
    expect(second.factsInserted).toBe(1);
    expect(second.factsSuperseded).toBe(0);
    expect(activeFacts(store.facts, "owner_of")).toHaveLength(2);

    await applyGraphExtraction(
      BIZ,
      ownershipExtraction(northwind, "owner_of"),
      ["Alex Rivera owns Northwind Outreach"],
      store.deps
    );
    await applyGraphExtraction(
      BIZ,
      ownershipExtraction(blueHarbor, "owner_of"),
      ["Alex Rivera owns Blue Harbor Media"],
      store.deps
    );
    expect(activeFacts(store.facts, "owner_of")).toHaveLength(2);
    expect(store.facts.filter((f) => f.predicate === "owner_of" && !f.active)).toHaveLength(0);
  });
});

describe("mixed owner / owner_of spellings", () => {
  it("keeps both active when owner_of syncs first, then owner", async () => {
    const store = makeOwnerStore();
    await applyGraphExtraction(
      BIZ,
      ownershipExtraction(northwind, "owner_of"),
      ["Alex Rivera owns Northwind Outreach"],
      store.deps
    );
    const second = await applyGraphExtraction(
      BIZ,
      ownershipExtraction(blueHarbor, "owner"),
      ["Alex Rivera owns Blue Harbor Media"],
      store.deps
    );
    expect(second.factsInserted).toBe(1);
    expect(second.factsSuperseded).toBe(0);
    expect(activeFacts(store.facts, "owner_of")).toHaveLength(2);
    expect(activeFacts(store.facts, "owner")).toHaveLength(0);
  });

  it("keeps both active when owner syncs first, then owner_of", async () => {
    const store = makeOwnerStore();
    await applyGraphExtraction(
      BIZ,
      ownershipExtraction(blueHarbor, "owner"),
      ["Alex Rivera owns Blue Harbor Media"],
      store.deps
    );
    const second = await applyGraphExtraction(
      BIZ,
      ownershipExtraction(northwind, "owner_of"),
      ["Alex Rivera owns Northwind Outreach"],
      store.deps
    );
    expect(second.factsInserted).toBe(1);
    expect(second.factsSuperseded).toBe(0);
    expect(activeFacts(store.facts, "owner_of")).toHaveLength(2);
    expect(activeFacts(store.facts, "owner")).toHaveLength(0);
  });

  it("keeps both active when one extraction emits both spellings", async () => {
    const store = makeOwnerStore();
    const result = await applyGraphExtraction(
      BIZ,
      {
        entities: [alex, northwind, blueHarbor],
        facts: [
          { subjectRef: "e1", predicate: "owner_of", objectRef: "e2", sourceIndex: 0 },
          { subjectRef: "e1", predicate: "owner", objectRef: "e3", sourceIndex: 1 }
        ]
      },
      ["Alex Rivera owns Northwind Outreach", "Alex Rivera owns Blue Harbor Media"],
      store.deps
    );
    expect(result.factsInserted).toBe(2);
    expect(result.factsSuperseded).toBe(0);
    expect(activeFacts(store.facts, "owner_of")).toHaveLength(2);
    expect(activeFacts(store.facts, "owner")).toHaveLength(0);
  });

  it("a restated fact via the other spelling touches, not a duplicate predicate", async () => {
    const store = makeOwnerStore();
    await applyGraphExtraction(
      BIZ,
      ownershipExtraction(northwind, "owner_of"),
      ["Alex Rivera owns Northwind Outreach"],
      store.deps
    );
    const restated = await applyGraphExtraction(
      BIZ,
      ownershipExtraction(northwind, "owner"),
      ["Alex Rivera owns Northwind Outreach"],
      store.deps
    );
    expect(restated.factsInserted).toBe(0);
    expect(restated.factsSkipped).toBe(1);
    expect(activeFacts(store.facts, "owner_of")).toHaveLength(1);
    expect(store.facts).toHaveLength(1);

    // And the reverse order: owner first, then owner_of for the same pair.
    const store2 = makeOwnerStore();
    await applyGraphExtraction(
      BIZ,
      ownershipExtraction(blueHarbor, "owner"),
      ["Alex Rivera owns Blue Harbor Media"],
      store2.deps
    );
    const restated2 = await applyGraphExtraction(
      BIZ,
      ownershipExtraction(blueHarbor, "owner_of"),
      ["Alex Rivera owns Blue Harbor Media"],
      store2.deps
    );
    expect(restated2.factsInserted).toBe(0);
    expect(restated2.factsSkipped).toBe(1);
    expect(activeFacts(store2.facts, "owner_of")).toHaveLength(1);
    expect(store2.facts).toHaveLength(1);
  });

  it("person-to-person owner stays owner (not an organization object)", async () => {
    const store = makeOwnerStore();
    const bob: ExtractedEntity = {
      ref: "e4",
      kind: "person",
      name: "Bob Chen",
      aliases: [],
      phones: [],
      emails: []
    };
    const carol: ExtractedEntity = {
      ref: "e5",
      kind: "person",
      name: "Carol Diaz",
      aliases: [],
      phones: [],
      emails: []
    };
    const personOwnsPerson = (person: ExtractedEntity): GraphExtraction => ({
      entities: [alex, person],
      facts: [{ subjectRef: "e1", predicate: "owner", objectRef: person.ref, sourceIndex: 0 }]
    });
    await applyGraphExtraction(
      BIZ,
      personOwnsPerson(bob),
      ["Alex Rivera owns Bob Chen"],
      store.deps
    );
    await applyGraphExtraction(
      BIZ,
      personOwnsPerson(carol),
      ["Alex Rivera owns Carol Diaz"],
      store.deps
    );
    // No rewrite: the object is a person, not an organization. owner is
    // multi-valued, so both stay active under owner.
    const active = activeFacts(store.facts, "owner");
    expect(active).toHaveLength(2);
    expect(activeFacts(store.facts, "owner_of")).toHaveLength(0);
  });

  it("owner with a literal object value stays owner (no organization object)", async () => {
    const store = makeOwnerStore();
    const literalOwner = (value: string): GraphExtraction => ({
      entities: [alex],
      facts: [{ subjectRef: "e1", predicate: "owner", objectValue: value, sourceIndex: 0 }]
    });
    await applyGraphExtraction(
      BIZ,
      literalOwner("the corner shop"),
      ["Alex Rivera owns the corner shop"],
      store.deps
    );
    await applyGraphExtraction(
      BIZ,
      literalOwner("the food truck"),
      ["Alex Rivera owns the food truck"],
      store.deps
    );
    // No rewrite: there is no organization object to rewrite onto. owner
    // is multi-valued, so both stay active under owner.
    const active = activeFacts(store.facts, "owner");
    expect(active).toHaveLength(2);
    expect(activeFacts(store.facts, "owner_of")).toHaveLength(0);
  });

  it("business-to-person owner stays owner (a business being owned by someone)", async () => {
    const store = makeOwnerStore();
    const businessOwnsPerson = (business: ExtractedEntity): GraphExtraction => ({
      entities: [business, alex],
      facts: [{ subjectRef: business.ref, predicate: "owner", objectRef: "e1", sourceIndex: 0 }]
    });
    await applyGraphExtraction(
      BIZ,
      businessOwnsPerson(northwind),
      ["Northwind Outreach is owned by Alex Rivera"],
      store.deps
    );
    await applyGraphExtraction(
      BIZ,
      businessOwnsPerson(blueHarbor),
      ["Blue Harbor Media is owned by Alex Rivera"],
      store.deps
    );
    const active = activeFacts(store.facts, "owner");
    expect(active).toHaveLength(2);
    expect(activeFacts(store.facts, "owner_of")).toHaveLength(0);
  });


  it("still supersedes a single-valued predicate (works_at boundary)", async () => {
    const store = makeOwnerStore();
    const worksAt = (business: ExtractedEntity): GraphExtraction => ({
      entities: [alex, business],
      facts: [{ subjectRef: "e1", predicate: "works_at", objectRef: business.ref, sourceIndex: 0 }]
    });
    await applyGraphExtraction(
      BIZ,
      worksAt(northwind),
      ["Alex Rivera works at Northwind Outreach"],
      store.deps
    );
    const moved = await applyGraphExtraction(
      BIZ,
      worksAt(blueHarbor),
      ["Alex Rivera works at Blue Harbor Media"],
      store.deps
    );
    expect(moved.factsSuperseded).toBe(1);
    expect(activeFacts(store.facts, "works_at")).toHaveLength(1);
  });
});

describe("legacy owner rows consolidate onto owner_of (PR #2409 follow-up)", () => {
  // Seed the store with the Dec 2 spelling: an active "owner Northwind"
  // fact for Alex, as if it landed before the rewrite existed. Entities
  // resolve by exact canonical-name match, so the seeded ids are what the
  // extraction lands on.
  function seedLegacyOwnerStore(withOwnerOf = false) {
    const store = makeOwnerStore();
    const alexRow: MemoryEntityRow = {
      id: "seed-alex",
      business_id: BIZ,
      kind: "person",
      canonical_name: "Alex Rivera",
      aliases: [],
      phones: [],
      emails: [],
      customer_e164: null,
      source: "owner_chat",
      trust: 3,
      attributed_to: null,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z"
    };
    const northwindRow: MemoryEntityRow = {
      ...alexRow,
      id: "seed-northwind",
      kind: "organization",
      canonical_name: "Northwind Outreach"
    };
    store.entities.push(alexRow, northwindRow);
    store.facts.push({
      id: "seed-fact-owner",
      business_id: BIZ,
      subject_entity_id: "seed-alex",
      predicate: "owner",
      object_entity_id: "seed-northwind",
      object_value: null,
      source_text: "Alex Rivera owns Northwind Outreach",
      stated_at: "2026-12-01T00:00:00Z",
      active: true,
      superseded_by: null,
      source: "owner_chat",
      trust: 3,
      attributed_to: null,
      created_at: "2026-12-01T00:00:00Z"
    });
    if (withOwnerOf) {
      store.facts.push({
        id: "seed-fact-owner-of",
        business_id: BIZ,
        subject_entity_id: "seed-alex",
        predicate: "owner_of",
        object_entity_id: "seed-northwind",
        object_value: null,
        source_text: "Alex Rivera owns Northwind Outreach",
        stated_at: "2026-12-01T00:00:00Z",
        active: true,
        superseded_by: null,
        source: "owner_chat",
        trust: 3,
        attributed_to: null,
        created_at: "2026-12-01T00:00:00Z"
      });
    }
    return store;
  }

  it("a restated owner sync supersedes the legacy owner row, one active fact on owner_of", async () => {
    const store = seedLegacyOwnerStore();
    const restated = await applyGraphExtraction(
      BIZ,
      ownershipExtraction(northwind, "owner"),
      ["Alex Rivera owns Northwind Outreach"],
      store.deps
    );
    expect(restated.factsInserted).toBe(1);
    expect(restated.factsSuperseded).toBe(1);
    expect(restated.factsSkipped).toBe(0);
    const activeOwnerOf = activeFacts(store.facts, "owner_of");
    expect(activeOwnerOf).toHaveLength(1);
    expect(activeOwnerOf[0].object_entity_id).toBe("seed-northwind");
    expect(activeFacts(store.facts, "owner")).toHaveLength(0);
    expect(store.facts.filter((f) => f.predicate === "owner" && !f.active)).toHaveLength(1);
  });

  it("a restated sync does not leave both active when owner and owner_of already coexist", async () => {
    const store = seedLegacyOwnerStore(true);
    const restated = await applyGraphExtraction(
      BIZ,
      ownershipExtraction(northwind, "owner"),
      ["Alex Rivera owns Northwind Outreach"],
      store.deps
    );
    expect(restated.factsInserted).toBe(0);
    expect(restated.factsSkipped).toBe(1);
    expect(restated.factsSuperseded).toBe(1);
    expect(activeFacts(store.facts, "owner_of")).toHaveLength(1);
    expect(activeFacts(store.facts, "owner")).toHaveLength(0);
    expect(store.facts).toHaveLength(2);
  });

  it("a direct owner_of sync also supersedes the legacy owner row", async () => {
    const store = seedLegacyOwnerStore();
    const restated = await applyGraphExtraction(
      BIZ,
      ownershipExtraction(northwind, "owner_of"),
      ["Alex Rivera owns Northwind Outreach"],
      store.deps
    );
    expect(restated.factsInserted).toBe(1);
    expect(restated.factsSuperseded).toBe(1);
    expect(activeFacts(store.facts, "owner_of")).toHaveLength(1);
    expect(activeFacts(store.facts, "owner")).toHaveLength(0);
  });
});
