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
 * marks every disputed source sentence [unconfirmed] before the text
 * reaches the model, so the hold-off note is the only thing the model
 * sees about the fact, and it overrides the "quote from it freely" line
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
 * Every stored source sentence behind the open conflicts, longest
 * first so a longer sentence is never partially redacted by a shorter
 * one it contains. Resolved conflicts are excluded: their values are
 * settled and quotable again. The location excerpt is the verbatim
 * sentence the claim was grounded in, not the model's canonical claim:
 * redacting the claim mangles the sentence that states it ("We offer
 * a full refund within 30 days of purchase." becomes "We offer a
 * [unconfirmed] of purchase.") and never hides a sentence the claim
 * only paraphrases ("Refunds are not offered." states "no refunds"
 * without containing those words). Redacting the stored sentence
 * hides the whole thing.
 */
function contestedSentences(conflicts: KnowledgeConflictRow[]): string[] {
  const sentences = new Set<string>();
  for (const conflict of conflicts) {
    if (conflict.status !== "open") continue;
    for (const value of conflict.values) {
      for (const location of value.locations) {
        if (location.excerpt.trim() !== "") sentences.add(location.excerpt);
      }
    }
  }
  return [...sentences].sort((a, b) => b.length - a.length);
}

/**
 * Mark every contested source sentence in a knowledge doc
 * unconfirmed: each stored sentence is replaced with [unconfirmed],
 * so the model never sees the claim it must not quote. A stored
 * sentence that is itself one money mention redacts only whole money
 * mentions, so a range, decimal, or thousands-separated amount that
 * merely contains the disputed digits stays readable. Any longer
 * sentence redacts whole, even when it contains a money mention: the
 * sentence is the contested claim, not the amount. Text with no open
 * conflict passes through untouched.
 */
export function redactContestedValues(text: string, conflicts: KnowledgeConflictRow[]): string {
  let redacted = text;
  for (const sentence of contestedSentences(conflicts)) {
    const money = extractFacts({
      source: "identity",
      location: "contested sentence",
      ref: { kind: "identity" },
      text: sentence
    }).find(
      (fact): fact is ExtractedFact & { normalized: number } =>
        fact.kind === "price" && typeof fact.normalized === "number"
    );
    if (money && money.displayValue === sentence.trim()) {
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
      redacted = redacted.split(sentence).join(UNCONFIRMED_MARKER);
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
