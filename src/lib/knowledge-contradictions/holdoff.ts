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

import {
  collapsedExcerptSpans,
  dayQualifiedExcerptSpans,
  dayQualifierForConflict,
  extractFacts,
  replaceExactMoneySpellings
} from "./extract";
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
 * hides the whole thing. Each excerpt carries the day its conflict
 * names, if any, so a day-qualified hours spelling redacts only the
 * occurrence stating the hours for that day.
 */
function contestedSentences(conflicts: KnowledgeConflictRow[]): Array<{
  excerpt: string;
  dayQualifier: string | null;
}> {
  const seen = new Set<string>();
  const excerpts: Array<{ excerpt: string; dayQualifier: string | null }> = [];
  for (const conflict of conflicts) {
    if (conflict.status !== "open") continue;
    const dayQualifier = dayQualifierForConflict(conflict.fact_key);
    for (const value of conflict.values) {
      for (const location of value.locations) {
        if (location.excerpt.trim() === "") continue;
        const key = `${dayQualifier ?? ""}\0${location.excerpt}`;
        if (seen.has(key)) continue;
        seen.add(key);
        excerpts.push({ excerpt: location.excerpt, dayQualifier });
      }
    }
  }
  return excerpts.sort((a, b) => b.excerpt.length - a.excerpt.length);
}

/**
 * Replace only the occurrences of `excerpt` in `text` that state the
 * hours for `dayQualifier` with the unconfirmed marker, leaving an
 * identical hours string for another day quotable. The spans are the
 * raw spellings: the stored excerpt is whitespace-collapsed, so a raw
 * occurrence can be longer than it (extra spaces, line breaks) and
 * the splice runs to the span end, not the excerpt length.
 */
function redactDayQualifiedExcerpt(text: string, excerpt: string, dayQualifier: string): string {
  const spans = dayQualifiedExcerptSpans(text, excerpt, dayQualifier);
  if (spans.length === 0) return text;
  let redacted = "";
  let cursor = 0;
  for (const span of spans) {
    redacted += text.slice(cursor, span.start) + UNCONFIRMED_MARKER;
    cursor = span.end;
  }
  return redacted + text.slice(cursor);
}

/**
 * Replace every raw spelling of the collapsed `excerpt` with the
 * unconfirmed marker: the stored excerpt is whitespace-collapsed,
 * so the raw source can hold it with extra spaces or a line break
 * inside it, and an exact split misses those spellings.
 */
function redactCollapsedExcerpt(text: string, excerpt: string): string {
  const spans = collapsedExcerptSpans(text, excerpt);
  if (spans.length === 0) return text;
  let redacted = "";
  let cursor = 0;
  for (const span of spans) {
    redacted += text.slice(cursor, span.start) + UNCONFIRMED_MARKER;
    cursor = span.end;
  }
  return redacted + text.slice(cursor);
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
  for (const { excerpt: sentence, dayQualifier } of contestedSentences(conflicts)) {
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
    } else if (dayQualifier) {
      redacted = redactDayQualifiedExcerpt(redacted, sentence, dayQualifier);
    } else {
      redacted = redactCollapsedExcerpt(redacted, sentence);
    }
  }
  return redacted;
}

/**
 * The prompt line for one open conflict. Names the fact and where the
 * disagreement lives, never the values themselves.
 */
function holdOffLineForConflict(conflict: KnowledgeConflictRow): string {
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
