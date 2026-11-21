/**
 * Conflict detection over extracted facts.
 *
 * Facts group by fact key; within a group, values cluster by agreement
 * (prices within 10% of each other, everything else by exact normalized
 * equality). More than one cluster means the tenant's own records
 * disagree about one fact, which is the conflict the owner is asked to
 * settle. One cluster, however many spellings it holds ("$200/week" and
 * "$800/month" are one price, not two), is agreement, not a conflict.
 *
 * Pure: no database, no model. The KYP fixture pins the behavior in
 * tests/knowledge-contradiction-detect.test.ts.
 */

import {
  extractFacts,
  priceValuesAgree,
  type ConflictLocation,
  type ExtractedFact,
  type ExtractInput,
  type FactKind
} from "./extract";

/** One disagreeing value cluster inside a conflict. */
export type ConflictValue = {
  /** Representative spelling, the first seen in document order. */
  displayValue: string;
  /** Every distinct spelling in this cluster, e.g. ["$200/week", "$800/month"]. */
  displayValues: string[];
  /** Comparable form of the representative value. */
  normalized: number | string;
  locations: ConflictLocation[];
};

export type DetectedConflict = {
  factKey: string;
  factLabel: string;
  kind: FactKind;
  values: ConflictValue[];
};

/** One text source for the scan, e.g. identity.md or one flow step. */
export type ConflictSource = Omit<ExtractInput, "text"> & { text: string };

function valuesAgree(a: ExtractedFact, b: ExtractedFact): boolean {
  // No kind check here: clusterFacts only compares facts that share a
  // fact key, and the key derives from the kind, so mixed kinds never
  // reach this. A number and a string normalized never compare equal,
  // so cross-kind values cannot agree by accident either.
  if (a.kind === "price" && typeof a.normalized === "number" && typeof b.normalized === "number") {
    return priceValuesAgree(a.normalized, b.normalized);
  }
  return a.normalized === b.normalized;
}

function toLocation(fact: ExtractedFact): ConflictLocation {
  return {
    source: fact.source,
    location: fact.location,
    excerpt: fact.excerpt,
    ref: fact.ref
  };
}

/**
 * Cluster one fact key's values by agreement. Greedy in normalized
 * order: prices sort by monthly equivalent and join the first cluster
 * they agree with, so a chain like $100, $109, $118 never bridges two
 * genuinely different prices through the middle.
 */
export function clusterFacts(facts: ExtractedFact[]): ConflictValue[] {
  const ordered = [...facts].sort((a, b) => {
    if (typeof a.normalized === "number" && typeof b.normalized === "number") {
      return a.normalized - b.normalized;
    }
    return String(a.normalized).localeCompare(String(b.normalized));
  });
  type Cluster = {
    members: ExtractedFact[];
    normalized: number | string;
  };
  const clusters: Cluster[] = [];
  for (const fact of ordered) {
    const anchor = clusters.find((cluster) =>
      valuesAgree(fact, { ...fact, normalized: cluster.normalized })
    );
    if (anchor) {
      anchor.members.push(fact);
      continue;
    }
    clusters.push({ members: [fact], normalized: fact.normalized });
  }
  // The representative spelling is the value seen FIRST in document
  // order, so the question and the choices read the way the tenant wrote
  // them ("$200/week" first, not "$800/month" because it sorts lower).
  // Clusters present in the order their representative was found.
  const values = clusters.map((cluster) => {
    const members = [...cluster.members].sort(
      (a, b) => facts.indexOf(a) - facts.indexOf(b)
    );
    const representative = members[0] as ExtractedFact;
    const displayValues: string[] = [];
    for (const member of members) {
      if (!displayValues.includes(member.displayValue)) displayValues.push(member.displayValue);
    }
    return {
      displayValue: representative.displayValue,
      displayValues,
      normalized: cluster.normalized,
      locations: members.map(toLocation),
      firstSeen: facts.indexOf(representative)
    };
  });
  return values
    .sort((a, b) => a.firstSeen - b.firstSeen)
    .map(({ firstSeen: _firstSeen, ...value }) => value);
}

/**
 * Detect every conflicting fact across the given sources. A source with
 * no extractable facts contributes nothing; a fact key with one cluster
 * is agreement even when spelled several ways.
 */
export function detectConflicts(sources: ConflictSource[]): DetectedConflict[] {
  const byKey = new Map<string, ExtractedFact[]>();
  const meta = new Map<string, { factLabel: string; kind: FactKind }>();
  for (const source of sources) {
    for (const fact of extractFacts(source)) {
      const list = byKey.get(fact.factKey) ?? [];
      list.push(fact);
      byKey.set(fact.factKey, list);
      if (!meta.has(fact.factKey)) {
        meta.set(fact.factKey, { factLabel: fact.factLabel, kind: fact.kind });
      }
    }
  }
  const conflicts: DetectedConflict[] = [];
  for (const [factKey, facts] of [...byKey.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const values = clusterFacts(facts);
    if (values.length < 2) continue;
    const info = meta.get(factKey) as { factLabel: string; kind: FactKind };
    conflicts.push({ factKey, factLabel: info.factLabel, kind: info.kind, values });
  }
  return conflicts;
}

/**
 * The owner-facing question for one conflict, e.g. "Your AI says
 * $100/week in one place and $200/week in another. Which is current?"
 */
export function conflictQuestion(conflict: DetectedConflict): string {
  const shown = conflict.values.map((v) => v.displayValue).join(" and ");
  return `Your AI says ${shown} in different places. Which is current?`;
}
