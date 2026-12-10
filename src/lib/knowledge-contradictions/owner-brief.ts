/**
 * Owner-only open-conflict brief.
 *
 * The hold-off note (formatHoldOffNote) is the customer-facing line, and
 * it stays empty while KNOWLEDGE_CONTRADICTION_HOLDOFF_ENABLED is off.
 * Owner chat and owner SMS still need the disagreement in front of them,
 * because the SMS digest masks phone numbers to the last four digits and
 * the owner answers in words ("keep the 8192 number"). This block names
 * each open conflict's id, fact, and the full unmasked values, and tells
 * the model to settle it with resolve_knowledge_conflict.
 *
 * It does not look at the hold-off flag. A row that is already open is
 * the owner's to settle whether or not new alerts are being sent. Callers
 * are the owner surfaces only: dashboard chat and runOwnerSurfaceTurn.
 * Customer prompts (vault instructions, webchat, messenger, the email
 * coworker) must not call this.
 */

import type { FactKind } from "./extract";
import type { ConflictValue } from "./detect";
import type { KnowledgeConflictRow } from "./store";

function digitCount(value: string): number {
  return value.replace(/\D/g, "").length;
}

/**
 * The spelling the owner should see for one side. Phone clusters keep
 * the longest digit form, so a short spelling does not hide the number
 * the alert masked.
 */
function sideDisplay(value: ConflictValue, kind: FactKind): string {
  if (kind !== "phone") return value.displayValue;
  let best = value.displayValue;
  let bestDigits = digitCount(best);
  for (const candidate of value.displayValues) {
    const count = digitCount(candidate);
    if (count > bestDigits) {
      best = candidate;
      bestDigits = count;
    }
  }
  return best;
}

/** The owner-chat block for every open conflict, or null when none are open. */
export function formatOwnerOpenConflictsNote(
  conflicts: KnowledgeConflictRow[]
): string | null {
  const open = conflicts.filter(
    (conflict) => conflict.status === "open" && conflict.values.length > 0
  );
  if (open.length === 0) return null;
  const lines = open.map((conflict) => {
    const sides = conflict.values
      .map((value, index) => `side ${index + 1}: ${sideDisplay(value, conflict.kind)}`)
      .join("; ");
    return `- id ${conflict.id}: ${conflict.fact_label}. ${sides}.`;
  });
  return (
    "OPEN KNOWLEDGE CONFLICTS (owner only. These are the full values, including phone numbers the text alert masked. " +
    "Neither side is confirmed until the owner settles it):\n" +
    `${lines.join("\n")}\n` +
    'The owner can confirm one side, or say "both are right" to dismiss it. ' +
    "Settle it with resolve_knowledge_conflict: pass this conflict id and the confirmed value, " +
    "or dismiss when both are right. Use the full value from the side they pick, not a fragment of it."
  );
}
