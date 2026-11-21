/**
 * The hold-off: while a fact is in dispute, the AI does not quote it.
 *
 * One line per open conflict, appended to the owner-path context block
 * (dashboard chat, owner SMS, email, Slack) and to the vault agent
 * instructions the customer-facing coworker reads. The line names the
 * disagreeing values and where each lives, and tells the model what to
 * say instead: that it will confirm with the owner. It never picks a
 * side, so a stale price cannot outvote the confirmed one by frequency.
 */

import type { KnowledgeConflictRow } from "./store";

/**
 * The prompt line for one open conflict. Values are joined with " or "
 * so the model sees the disagreement, not a single value to quote.
 */
export function holdOffLineForConflict(conflict: KnowledgeConflictRow): string {
  const values = conflict.values
    .map((value) => {
      const places = value.locations.map((loc) => loc.location).join(", ");
      return `${value.displayValue} (${places})`;
    })
    .join(" or ");
  return (
    `Do not quote the business's ${conflict.fact_label} until the owner confirms it: ` +
    `the records disagree (${values}). ` +
    `If asked, say you will confirm it with the owner.`
  );
}

/** The hold-off block for every open conflict, or null when none are open. */
export function formatHoldOffNote(conflicts: KnowledgeConflictRow[]): string | null {
  if (conflicts.length === 0) return null;
  const lines = conflicts.map(holdOffLineForConflict);
  return `UNCONFIRMED FACTS (do not quote these; the owner has not settled them):\n${lines.join("\n")}`;
}

/** Fact keys with an open conflict, for callers that only need the keys. */
export function openConflictFactKeys(conflicts: KnowledgeConflictRow[]): string[] {
  return conflicts.filter((row) => row.status === "open").map((row) => row.fact_key);
}

/** Whether this fact key has an open conflict. */
export function isFactHeldOff(factKey: string, conflicts: KnowledgeConflictRow[]): boolean {
  return conflicts.some((row) => row.status === "open" && row.fact_key === factKey);
}
