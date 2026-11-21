/**
 * Conflict detection over extracted facts.
 *
 * Facts group by fact key; within a group, values cluster by agreement
 * (prices by exact match within a unit, or within 1% across week/month/
 * year conversions; everything else by exact normalized equality). More
 * than one cluster means the tenant's own records disagree about one
 * fact, which is the conflict the owner is asked to settle. One cluster,
 * however many spellings it holds ("$200/week" and "$800/month" are one
 * price, not two), is agreement, not a conflict.
 *
 * Pure: no database, no model. The KYP fixture pins the behavior in
 * tests/knowledge-contradiction-detect.test.ts.
 */

import {
  extractFacts,
  moneyValuesAgree,
  type ConflictLocation,
  type ExtractedFact,
  type ExtractInput,
  type FactKind,
  type MoneyUnit
} from "./extract";

/** One disagreeing value cluster inside a conflict. */
export type ConflictValue = {
  /** Representative spelling, the first seen in document order. */
  displayValue: string;
  /** Every distinct spelling in this cluster, e.g. ["$200/week", "$800/month"]. */
  displayValues: string[];
  /** Comparable form of the representative value. */
  normalized: number | string;
  /** High end of the anchor's range, when the anchor is a range. */
  rangeHigh?: number;
  /** The unit the anchor's amount was written in, for price values. */
  unit?: MoneyUnit;
  locations: ConflictLocation[];
};

/**
 * Do two extracted values agree: prices by the range-aware money
 * comparison (a range agrees with any amount inside it), everything
 * else by exact normalized equality.
 */
export function factValuesAgree(
  a: Pick<ExtractedFact, "kind" | "normalized" | "rangeHigh" | "unit">,
  b: Pick<ExtractedFact, "kind" | "normalized" | "rangeHigh" | "unit">
): boolean {
  if (a.kind === "price" && typeof a.normalized === "number" && typeof b.normalized === "number") {
    return moneyValuesAgree(
      { normalized: a.normalized, rangeHigh: a.rangeHigh, unit: a.unit },
      { normalized: b.normalized, rangeHigh: b.rangeHigh, unit: b.unit }
    );
  }
  return a.normalized === b.normalized;
}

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
  return factValuesAgree(a, b);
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
 * they agree with. Agreement is exact within a unit (or within 1%
 * across week/month/year conversions), so nearby prices stay separate
 * clusters instead of bridging through the middle.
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
    /** The first member in normalized order; later values join by agreeing with it. */
    anchor: ExtractedFact;
  };
  const clusters: Cluster[] = [];
  for (const fact of ordered) {
    const anchor = clusters.find((cluster) => valuesAgree(fact, cluster.anchor));
    if (anchor) {
      anchor.members.push(fact);
      continue;
    }
    clusters.push({ members: [fact], anchor: fact });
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
      normalized: cluster.anchor.normalized,
      ...(cluster.anchor.rangeHigh === undefined ? {} : { rangeHigh: cluster.anchor.rangeHigh }),
      ...(cluster.anchor.unit === undefined ? {} : { unit: cluster.anchor.unit }),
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
 *
 * Bare amounts ("price:amount") never conflict in v1: a $500 setup fee
 * next to a $200 deposit shares the key but the two figures are
 * unrelated facts, not two spellings of one price.
 */
export function detectConflicts(sources: ConflictSource[]): DetectedConflict[] {
  const byKey = new Map<string, ExtractedFact[]>();
  const meta = new Map<string, { factLabel: string; kind: FactKind }>();
  for (const source of sources) {
    for (const fact of extractFacts(source)) {
      if (fact.factKey === "price:amount") continue;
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
