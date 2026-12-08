/**
 * Memory-graph write path: deterministic entity resolution + fact
 * supersedence.
 *
 * Takes a parsed GraphExtraction (graph-extract.ts) and lands it in the
 * memory_entities / memory_facts tables:
 *
 *   Resolution, an extracted entity collapses onto an existing node when
 *   there is identity evidence: the model's own existing_id claim (verified
 *   against the index), a shared normalized phone number, a shared email, or
 *   an exact canonical-name/alias match within the same kind. Anything less
 *   creates a NEW node (upstream rule: same name ≠ same entity).
 *
 *   Supersedence, a new fact for the same (subject, predicate) with a
 *   different object marks the old active facts inactive (superseded_by →
 *   the new fact) instead of accumulating contradictions. An identical
 *   object is a touch, not a second insert, but a changed source text
 *   is still written: a source-text-only rewrite (the owner-confirmed
 *   sentence moved) must persist, or the confirm records "rewritten"
 *   while the stale sentence stays live. Except multi-valued predicates
 *   (owner_of, owner):
 *   a second value adds to the set instead of retiring the first; only an
 *   explicit ownership-end statement retires one, through the explicit
 *   removal path.
 *
 * All IO goes through injectable deps (graph-db.ts defaults) so the logic is
 * fully unit-testable.
 */

import { removalConfirmationMessage } from "@/lib/knowledge-tools/removal-confirm";
import type { ExtractedEntity, GraphExtraction } from "./graph-extract";
import type { KgSource, KgTrust } from "./kg-sources";
import { isPlausibleEmail } from "../../../supabase/functions/_shared/email_shape";
import {
  insertMemoryEntity,
  insertMemoryFact,
  listActiveFacts,
  listMemoryEntities,
  supersedeMemoryFacts,
  touchMemoryFactStatedAt,
  updateMemoryEntity,
  updateMemoryFactSourceText,
  type MemoryEntityRow,
  type MemoryFactRow
} from "./graph-db";

/** Digits-only, last 10 (US-normalized), matches how numbers are compared. */
export function normalizePhone(raw: string): string | null {
  const digits = raw.replace(/\D+/g, "");
  if (digits.length < 7) return null;
  return digits.slice(-10);
}

export function normalizeEmail(raw: string): string | null {
  const cleaned = raw.trim().toLowerCase();
  return isPlausibleEmail(cleaned) ? cleaned : null;
}

function normalizedName(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, " ");
}

function entityPhones(row: MemoryEntityRow): Set<string> {
  const out = new Set<string>();
  for (const p of row.phones) {
    const n = normalizePhone(p);
    if (n) out.add(n);
  }
  return out;
}

function entityEmails(row: MemoryEntityRow): Set<string> {
  const out = new Set<string>();
  for (const e of row.emails) {
    const n = normalizeEmail(e);
    if (n) out.add(n);
  }
  return out;
}

function entityNames(row: MemoryEntityRow): Set<string> {
  const out = new Set<string>([normalizedName(row.canonical_name)]);
  for (const a of row.aliases) {
    const n = normalizedName(a);
    if (n) out.add(n);
  }
  return out;
}

/**
 * Resolve an extracted entity onto an existing node, identity evidence only:
 *   1. the model's existing_id claim, verified to be a real node,
 *   2. a shared normalized phone number,
 *   3. a shared normalized email,
 *   4. an exact canonical-name/alias match within the same kind.
 * Returns null when nothing qualifies (→ create a new node).
 */
export function resolveEntity(
  extracted: ExtractedEntity,
  index: MemoryEntityRow[]
): MemoryEntityRow | null {
  // Every evidence class is KIND-SCOPED: a person and an organization can
  // legitimately share a main-line phone number or inbox, and the model's
  // existing_id claim can misfire, cross-kind merges attach facts to the
  // wrong node forever.
  if (extracted.existingId) {
    const claimed = index.find(
      (row) => row.id === extracted.existingId && row.kind === extracted.kind
    );
    if (claimed) return claimed;
  }

  const phones = new Set(
    extracted.phones.map(normalizePhone).filter((p): p is string => p !== null)
  );
  const emails = new Set(
    extracted.emails.map(normalizeEmail).filter((e): e is string => e !== null)
  );
  for (const row of index) {
    if (row.kind !== extracted.kind) continue;
    if (phones.size > 0) {
      const rowPhones = entityPhones(row);
      for (const p of phones) if (rowPhones.has(p)) return row;
    }
    if (emails.size > 0) {
      const rowEmails = entityEmails(row);
      for (const e of emails) if (rowEmails.has(e)) return row;
    }
  }

  // Name/alias evidence is weaker than a shared phone/email: a bare name
  // resolves ONLY when exactly one same-kind entity carries it (upstream
  // rule, same name is not the same entity). Two "Amy"s → no match, a new
  // node is created rather than merging two people.
  const names = new Set([normalizedName(extracted.name), ...extracted.aliases.map(normalizedName)]);
  const nameMatches: MemoryEntityRow[] = [];
  for (const row of index) {
    if (row.kind !== extracted.kind) continue;
    const rowNames = entityNames(row);
    let hit = false;
    for (const n of names) {
      if (n && rowNames.has(n)) hit = true;
    }
    if (hit) nameMatches.push(row);
  }
  if (nameMatches.length === 1) return nameMatches[0];

  return null;
}

/**
 * New aliases/phones/emails the extraction adds to an existing node, plus
 * a trust bump when a higher-trust source touches it.
 *
 * TRUST GATE: contact points and aliases merge onto the CANONICAL node only
 * from trust ≥ 2 sources. A customer or anonymous visitor (trust ≤ 1)
 * stating "my other number is …" must not rewrite who the entity IS, their
 * statements land as attributed facts instead, and resolution keeps working
 * off owner-established identity evidence.
 */
export function mergePatch(
  extracted: ExtractedEntity,
  row: MemoryEntityRow,
  sourceTrust: KgTrust = 3
): { aliases?: string[]; phones?: string[]; emails?: string[]; trust?: number } {
  const patch: { aliases?: string[]; phones?: string[]; emails?: string[]; trust?: number } = {};

  if (sourceTrust > row.trust) patch.trust = sourceTrust;

  if (sourceTrust <= 1) return patch;

  const knownNames = entityNames(row);
  const newAliases = [extracted.name, ...extracted.aliases].filter(
    (a) => !knownNames.has(normalizedName(a))
  );
  if (newAliases.length > 0) patch.aliases = [...row.aliases, ...newAliases];

  const knownPhones = entityPhones(row);
  const newPhones = extracted.phones.filter((p) => {
    const n = normalizePhone(p);
    return n !== null && !knownPhones.has(n);
  });
  if (newPhones.length > 0) patch.phones = [...row.phones, ...newPhones];

  const knownEmails = entityEmails(row);
  const newEmails = extracted.emails.filter((e) => {
    const n = normalizeEmail(e);
    return n !== null && !knownEmails.has(n);
  });
  if (newEmails.length > 0) patch.emails = [...row.emails, ...newEmails];

  return patch;
}

export type GraphWriteDeps = {
  listEntities?: typeof listMemoryEntities;
  insertEntity?: typeof insertMemoryEntity;
  updateEntity?: typeof updateMemoryEntity;
  listFacts?: typeof listActiveFacts;
  insertFact?: typeof insertMemoryFact;
  supersedeFacts?: typeof supersedeMemoryFacts;
  touchFact?: typeof touchMemoryFactStatedAt;
  updateFactSourceText?: typeof updateMemoryFactSourceText;
};

export type GraphWriteResult = {
  entitiesCreated: number;
  entitiesMerged: number;
  factsInserted: number;
  factsSuperseded: number;
  factsSkipped: number;
};

/** Where an extraction came from and how much to trust it. */
export type GraphProvenance = {
  source: KgSource;
  trust: KgTrust;
  /** Who stated it (caller E.164, email, platform id); null = owner-canonical. */
  attributedTo?: string | null;
};

export const OWNER_PROVENANCE: GraphProvenance = {
  source: "owner_chat",
  trust: 3,
  attributedTo: null
};

/**
 * Predicates that hold MULTIPLE live values per subject: a new fact adds
 * to the set instead of replacing it. owner_of is multi-valued because one
 * owner can own more than one business; treating it as single-valued made
 * the KYP Ads / Vantage Flow Media facts flip back and forth on every
 * identity sync (Nov 26 incident). owner is multi-valued for the same
 * reason: the extractor emits both spellings, and a later "Alex owner
 * Business B" must not retire "Alex owner Business A" (Dec 2 live
 * re-sync, both facts came out as owner). Only an explicit statement that
 * ownership ended retires an owner_of or owner fact, through the explicit
 * removal path (replaceActiveLiteralFact with an owner confirmation),
 * never a fresh ownership statement about another business.
 */
const MULTI_VALUED_PREDICATES: ReadonlySet<string> = new Set(["owner_of", "owner"]);

/**
 * Land one extraction in the graph. Sequential by design, captures are
 * rare (owner chat) and ordering keeps supersedence deterministic.
 *
 * TRUST-AWARE SUPERSEDENCE: a new fact deactivates only same-or-LOWER-trust
 * active facts for its (subject, predicate). A customer claim never
 * supersedes an owner statement, it lands as an additional attributed
 * fact while the owner's stays active (the KYP lesson as a model, not a
 * wall).
 */
export async function applyGraphExtraction(
  businessId: string,
  extraction: GraphExtraction,
  bullets: string[],
  deps: GraphWriteDeps = {},
  provenance: GraphProvenance = OWNER_PROVENANCE
): Promise<GraphWriteResult> {
  /* c8 ignore start -- production defaults; tests inject */
  const listEntities = deps.listEntities ?? listMemoryEntities;
  const insertEntity = deps.insertEntity ?? insertMemoryEntity;
  const updateEntity = deps.updateEntity ?? updateMemoryEntity;
  const listFacts = deps.listFacts ?? listActiveFacts;
  const insertFact = deps.insertFact ?? insertMemoryFact;
  const supersedeFacts = deps.supersedeFacts ?? supersedeMemoryFacts;
  const touchFact = deps.touchFact ?? touchMemoryFactStatedAt;
  /* c8 ignore stop */

  const result: GraphWriteResult = {
    entitiesCreated: 0,
    entitiesMerged: 0,
    factsInserted: 0,
    factsSuperseded: 0,
    factsSkipped: 0
  };
  if (extraction.entities.length === 0) return result;

  const index = await listEntities(businessId);
  const refToId = new Map<string, string>();

  for (const extracted of extraction.entities) {
    const resolved = resolveEntity(extracted, index);
    if (resolved) {
      refToId.set(extracted.ref, resolved.id);
      const patch = mergePatch(extracted, resolved, provenance.trust);
      if (Object.keys(patch).length > 0) {
        await updateEntity(resolved.id, patch);
        // Keep the in-memory index current so later refs in this batch see
        // the merged aliases/phones/emails and the bumped trust.
        if (patch.aliases) resolved.aliases = patch.aliases;
        if (patch.phones) resolved.phones = patch.phones;
        if (patch.emails) resolved.emails = patch.emails;
        if (patch.trust !== undefined) resolved.trust = patch.trust;
        result.entitiesMerged += 1;
      }
      continue;
    }
    const inserted = await insertEntity({
      business_id: businessId,
      kind: extracted.kind,
      canonical_name: extracted.name,
      aliases: extracted.aliases,
      phones: extracted.phones,
      emails: extracted.emails,
      source: provenance.source,
      trust: provenance.trust,
      attributed_to: provenance.attributedTo ?? null
    });
    index.push(inserted);
    refToId.set(extracted.ref, inserted.id);
    result.entitiesCreated += 1;
  }

  // Kinds are known once entities resolve; the ownership-spelling
  // rewrite below reads them, not the fact rows.
  const kindByRef = new Map(extraction.entities.map((e) => [e.ref, e.kind]));

  for (const fact of extraction.facts) {
    const subjectId = refToId.get(fact.subjectRef);
    /* c8 ignore next -- parse guarantees refs resolve; defensive backstop */
    if (!subjectId) continue;
    const objectId = fact.objectRef ? refToId.get(fact.objectRef) : null;
    /* c8 ignore next -- parse guarantees refs resolve; defensive backstop */
    if (fact.objectRef && !objectId) continue;
    const objectValue = fact.objectValue ?? "";
    // Exactly one of edge/literal (parse enforces; DB check backstops).
    if (!objectId && !objectValue) continue;
    const sourceText = bullets[fact.sourceIndex] ?? "";

    // The extractor emits both spellings of the ownership predicate. A
    // person owning an organization is owner_of no matter which spelling
    // arrived, so a restated fact lands on the same predicate row and
    // touches instead of landing as a second predicate for the same pair.
    // Business-to-person owner stays owner (a business being owned).
    const predicate =
      fact.predicate === "owner" &&
      kindByRef.get(fact.subjectRef) === "person" &&
      (fact.objectRef ? kindByRef.get(fact.objectRef) : undefined) === "organization"
        ? "owner_of"
        : fact.predicate;

    const existing = await listFacts(businessId, subjectId, predicate);
    const matchesObject = (row: MemoryFactRow) =>
      objectId
        ? row.object_entity_id === objectId
        : (row.object_value ?? "").trim().toLowerCase() === objectValue.trim().toLowerCase();
    const sameObject = existing.find(matchesObject);
    // Legacy spelling: a person-to-organization fact stored as `owner`
    // before the rewrite is the same fact as an `owner_of` write, but
    // listFacts above only sees the rewritten predicate. When the write
    // lands on owner_of (including a rewritten owner), look up the owner
    // spelling too, so a restated sync consolidates onto owner_of instead
    // of leaving both active (Bugbot thread on PR #2409). This is a
    // spelling consolidation, not trust-based supersedence: the legacy row
    // states the same pair, so it retires no matter which trust tier the
    // restatement arrives with.
    const legacyOwner =
      predicate === "owner_of" ? await listFacts(businessId, subjectId, "owner") : [];
    const sameObjectLegacy = legacyOwner.filter(matchesObject);
    if (sameObject) {
      // Re-stated, not new: bump stated_at so recency reflects the latest
      // re-confirmation (repeat bookings, owners repeating rules), the
      // projection notes and any recency-aware packing read it.
      await touchFact(sameObject.id);
      result.factsSkipped += 1;
      if (sameObjectLegacy.length > 0) {
        await supersedeFacts(
          sameObjectLegacy.map((row) => row.id),
          sameObject.id
        );
        result.factsSuperseded += sameObjectLegacy.length;
      }
      continue;
    }

    const inserted = await insertFact({
      business_id: businessId,
      subject_entity_id: subjectId,
      predicate,
      object_entity_id: objectId,
      object_value: objectId ? null : objectValue,
      source_text: sourceText,
      source: provenance.source,
      trust: provenance.trust,
      attributed_to: provenance.attributedTo ?? null
    });
    result.factsInserted += 1;

    if (sameObjectLegacy.length > 0) {
      await supersedeFacts(
        sameObjectLegacy.map((row) => row.id),
        inserted.id
      );
      result.factsSuperseded += sameObjectLegacy.length;
    }

    // Supersedence respects trust: only same-or-lower-trust facts retire.
    // Higher-trust facts stay active; the new lower-trust fact coexists as
    // an attributed claim retrieval renders as such. Multi-valued
    // predicates never supersede: a second owner_of fact adds to the set
    // instead of retiring the first (one owner, many businesses).
    if (!MULTI_VALUED_PREDICATES.has(predicate)) {
      const stale = existing.filter((row) => row.trust <= provenance.trust).map((row) => row.id);
      if (stale.length > 0) {
        await supersedeFacts(stale, inserted.id);
        result.factsSuperseded += stale.length;
      }
    }
  }

  return result;
}

export type ReplaceActiveLiteralFactResult =
  | { factId: string; retired: number; inserted: boolean }
  | {
      factId: null;
      retired: 0;
      inserted: false;
      needsConfirmation: true;
      removedLines: string[];
      message: string;
    };

/** One retired fact as the owner-facing removed line: its source text when stored, else predicate and value. */
export function factRemovedLine(row: {
  predicate: string;
  object_value: string | null;
  source_text: string;
}): string {
  const source = row.source_text.trim();
  if (source) return source;
  return `${row.predicate}: ${row.object_value ?? ""}`.trim();
}

/**
 * Replace one literal fact, including a fact stored under a different
 * predicate. `applyGraphExtraction` only supersedes the same predicate, so
 * `minimum_ad_spend` would stay active beside a new `recommended_ad_spend`.
 * Same object on the new predicate is a touch, not a second insert.
 * Higher-trust facts stay active.
 *
 * Retiring facts is a removal, so it takes an explicit yes: without
 * confirmRemoval true, a replacement that would retire facts writes
 * nothing (no insert, no touch, no supersede) and returns the removed
 * lines for the owner to confirm. A replacement that retires nothing
 * applies immediately.
 */
export async function replaceActiveLiteralFact(
  businessId: string,
  input: {
    subjectEntityId: string;
    retirePredicate: string;
    predicate: string;
    objectValue: string;
    sourceText: string;
    /** Explicit owner yes for retiring the facts this replacement displaces. */
    confirmRemoval?: boolean;
  },
  deps: GraphWriteDeps = {},
  provenance: GraphProvenance = OWNER_PROVENANCE
): Promise<ReplaceActiveLiteralFactResult> {
  /* c8 ignore start -- production defaults; tests inject */
  const listFacts = deps.listFacts ?? listActiveFacts;
  const insertFact = deps.insertFact ?? insertMemoryFact;
  const supersedeFacts = deps.supersedeFacts ?? supersedeMemoryFacts;
  const touchFact = deps.touchFact ?? touchMemoryFactStatedAt;
  const updateFactSourceText = deps.updateFactSourceText ?? updateMemoryFactSourceText;
  /* c8 ignore stop */

  const wanted = input.objectValue.trim().toLowerCase();
  const current = await listFacts(businessId, input.subjectEntityId, input.predicate);
  const same = current.find(
    (row) =>
      !row.object_entity_id && (row.object_value ?? "").trim().toLowerCase() === wanted
  );
  const retireRows =
    input.retirePredicate === input.predicate
      ? current
      : await listFacts(businessId, input.subjectEntityId, input.retirePredicate);
  const staleRows = [...new Map(
    [...current, ...retireRows]
      .filter((row) => row.id !== same?.id && row.trust <= provenance.trust)
      .map((row) => [row.id, row] as const)
  ).values()];
  if (staleRows.length > 0 && input.confirmRemoval !== true) {
    const removedLines = staleRows.map(factRemovedLine);
    return {
      factId: null,
      retired: 0,
      inserted: false,
      needsConfirmation: true,
      removedLines,
      message: removalConfirmationMessage(removedLines)
    };
  }
  let factId: string;
  let inserted: boolean;
  if (same) {
    // Bugbot (round 32): a touch is not a no-op when only the source
    // text changed. The confirm and the undo both pass the rewritten
    // sentence here with the same object value; without the write the
    // fact keeps its stale sentence while the caller records
    // "rewritten" and resolves the conflict. The stored fact must
    // carry the sentence the owner confirmed.
    // Round 34: the `?? ""` is gone. source_text is `text not null`
    // in 20260820100100_memory_graph.sql and `string` in
    // MemoryFactRow, so a nullish source text is unreachable; the
    // fallback was the one uncovered branch in the full suite
    // (branches 99.99% vs 100%).
    if (same.source_text !== input.sourceText) {
      await updateFactSourceText(same.id, input.sourceText);
    }
    await touchFact(same.id);
    factId = same.id;
    inserted = false;
  } else {
    const row = await insertFact({
      business_id: businessId,
      subject_entity_id: input.subjectEntityId,
      predicate: input.predicate,
      object_value: input.objectValue,
      source_text: input.sourceText,
      source: provenance.source,
      trust: provenance.trust,
      attributed_to: provenance.attributedTo ?? null
    });
    factId = row.id;
    inserted = true;
  }

  const staleIds = [...new Set(
    staleRows.filter((row) => row.id !== factId).map((row) => row.id)
  )];
  if (staleIds.length === 0) {
    return { factId, retired: 0, inserted };
  }
  await supersedeFacts(staleIds, factId);
  return { factId, retired: staleIds.length, inserted };
}
