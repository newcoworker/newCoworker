/**
 * The hold-off: while a fact is in dispute, the AI does not quote it.
 *
 * One line per open conflict, appended to the owner-path context block
 * (dashboard chat, owner SMS, email, Slack) and to the vault agent
 * instructions the customer-facing coworker reads. The line names the
 * fact and where the disagreement lives, and tells the model what to
 * say instead: that it will confirm with the owner. It never picks a
 * side, so a stale price cannot outvote the confirmed one by frequency.
 *
 * It also never prints a contested value verbatim. The values are
 * unconfirmed, so repeating them in the prompt would hand the model
 * the very number it must not quote. The same rule applies to the
 * identity, soul, and memory text around the note: redactContestedValues
 * marks every disputed spelling [unconfirmed] before the text reaches
 * the model, so the hold-off note is the only thing the model sees
 * about the fact, and it overrides the "quote from it freely" line
 * that heads the owner context block when no conflict is open.
 */

import { extractFacts, replaceExactMoneySpellings } from "./extract";
import type { ExtractedFact } from "./extract";
import type { KnowledgeConflictRow } from "./store";

/**
 * Marker written over a contested value inside knowledge text. The
 * identity splice core refuses to persist it: it is a redaction, not
 * a value, and saving it would overwrite the real price with the
 * placeholder.
 */
export const UNCONFIRMED_MARKER = "[unconfirmed]";

/**
 * Every spelling of every disputed value in the open conflicts,
 * longest first so a longer spelling is never partially redacted by a
 * shorter one it contains. Resolved conflicts are excluded: their
 * values are settled and quotable again.
 */
function contestedSpellings(conflicts: KnowledgeConflictRow[]): string[] {
  const spellings = new Set<string>();
  for (const conflict of conflicts) {
    if (conflict.status !== "open") continue;
    for (const value of conflict.values) {
      for (const spelling of value.displayValues) {
        if (spelling.trim() !== "") spellings.add(spelling);
      }
    }
  }
  return [...spellings].sort((a, b) => b.length - a.length);
}

/**
 * Mark every contested value in a knowledge doc unconfirmed: each
 * disputed spelling is replaced with [unconfirmed], so the model never
 * sees the number it must not quote. Money spellings redact only
 * whole money mentions that are exact spellings of the disputed
 * value, so a range, decimal, or thousands-separated amount that
 * merely contains the disputed digits stays readable. Anything else
 * keeps the literal split/join. Text with no open conflict passes
 * through untouched.
 */
export function redactContestedValues(text: string, conflicts: KnowledgeConflictRow[]): string {
  let redacted = text;
  for (const spelling of contestedSpellings(conflicts)) {
    const money = extractFacts({
      source: "identity",
      location: "contested spelling",
      ref: { kind: "identity" },
      text: spelling
    }).find(
      (fact): fact is ExtractedFact & { normalized: number } =>
        fact.kind === "price" && typeof fact.normalized === "number"
    );
    if (money) {
      redacted = replaceExactMoneySpellings(
        redacted,
        money.factKey,
        {
          normalized: money.normalized,
          rangeHigh: money.rangeHigh,
          unit: money.unit
        },
        UNCONFIRMED_MARKER
      );
    } else {
      redacted = redacted.split(spelling).join(UNCONFIRMED_MARKER);
    }
  }
  return redacted;
}

/**
 * The prompt line for one open conflict. Names the fact and where the
 * disagreement lives, never the values themselves.
 */
export function holdOffLineForConflict(conflict: KnowledgeConflictRow): string {
  const places = [
    ...new Set(conflict.values.flatMap((value) => value.locations.map((loc) => loc.location)))
  ].join(", ");
  return (
    `Do not quote the business's ${conflict.fact_label} until the owner confirms it: ` +
    `the records disagree (found in ${places}). ` +
    `The values are unconfirmed, do not repeat them. ` +
    `If asked, say you will confirm it with the owner.`
  );
}

/** The hold-off block for every open conflict, or null when none are open. */
export function formatHoldOffNote(conflicts: KnowledgeConflictRow[]): string | null {
  if (conflicts.length === 0) return null;
  const lines = conflicts.map(holdOffLineForConflict);
  return `UNCONFIRMED FACTS (this overrides the business configuration below; do not quote these facts, the owner has not settled them):\n${lines.join("\n")}`;
}

/** Fact keys with an open conflict, for callers that only need the keys. */
export function openConflictFactKeys(conflicts: KnowledgeConflictRow[]): string[] {
  return conflicts.filter((row) => row.status === "open").map((row) => row.fact_key);
}

/** Whether this fact key has an open conflict. */
export function isFactHeldOff(factKey: string, conflicts: KnowledgeConflictRow[]): boolean {
  return conflicts.some((row) => row.status === "open" && row.fact_key === factKey);
}
