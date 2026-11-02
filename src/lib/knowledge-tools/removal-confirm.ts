/**
 * Removal confirmation for memory and knowledge edits.
 *
 * Rule: an edit that deletes or replaces lines must show the owner the
 * exact lines that would go away and must not write anything until the
 * owner says yes explicitly. A pure add (no line removed) is unchanged
 * and applies immediately.
 *
 * The diff is line based and order aware. Two identical lines are
 * matched in order, so removing one copy of a duplicated line reports
 * exactly one removed line, and reordering lines reports the lines that
 * moved out of place rather than every line in the block. Blank lines
 * are ignored for matching: a rewrap that only shifts blank lines is
 * not a removal. Lines are compared exactly, no case folding, so a
 * changed price or name is never hidden as "the same line".
 */

/** Lines present in `before` that do not survive into `after`, in order. */
export function diffRemovedLines(before: string, after: string): string[] {
  const beforeLines = before.split("\n");
  const afterLines = after.split("\n");
  const beforeKept = beforeLines.map((line) => line.trim().length > 0);
  const afterKept = afterLines.map((line) => line.trim().length > 0);
  const beforeSeq = beforeLines.filter((_, i) => beforeKept[i]);
  const afterSeq = afterLines.filter((_, i) => afterKept[i]);
  // Longest common subsequence over the non-blank lines. Section and
  // memory documents are small (one edit is capped at 8,000 chars), so
  // the quadratic table is fine and exactness beats a hash shortcut,
  // which would miscount duplicated lines.
  const rows = beforeSeq.length + 1;
  const cols = afterSeq.length + 1;
  const table: number[][] = Array.from({ length: rows }, () => new Array<number>(cols).fill(0));
  for (let i = beforeSeq.length - 1; i >= 0; i -= 1) {
    for (let j = afterSeq.length - 1; j >= 0; j -= 1) {
      table[i][j] =
        beforeSeq[i] === afterSeq[j]
          ? table[i + 1][j + 1] + 1
          : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const removed: string[] = [];
  let i = 0;
  let j = 0;
  while (i < beforeSeq.length && j < afterSeq.length) {
    if (beforeSeq[i] === afterSeq[j]) {
      i += 1;
      j += 1;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      removed.push(beforeSeq[i]);
      i += 1;
    } else {
      j += 1;
    }
  }
  while (i < beforeSeq.length) {
    removed.push(beforeSeq[i]);
    i += 1;
  }
  return removed;
}

/** True when the edit removes no line: a pure add, or a no-op. */
export function isPureAdd(before: string, after: string): boolean {
  return diffRemovedLines(before, after).length === 0;
}

/** Render removed lines as a diff block the owner can read back. */
export function formatRemovedLinesDiff(removedLines: readonly string[]): string {
  if (removedLines.length === 0) return "";
  return removedLines.map((line) => `- ${line}`).join("\n");
}

/**
 * Message for a staged (not yet applied) removal. It says plainly that
 * nothing was written, shows the removed lines, and names the exact
 * second call that applies the edit, so the model cannot paraphrase
 * the diff away and cannot claim the edit landed.
 */
export function removalConfirmationMessage(removedLines: readonly string[]): string {
  return [
    "NOTHING HAS CHANGED YET. This edit would remove the following lines:",
    formatRemovedLinesDiff(removedLines),
    "Show the owner those exact lines and ask them to confirm. Only if they clearly say yes, call again with the same edit plus explicit removal confirmation. If they say no, or say anything ambiguous, do not call again and tell them nothing was changed."
  ].join("\n");
}

export type RemovalGateResult =
  | { needsConfirmation: false; removedLines: string[] }
  | { needsConfirmation: true; removedLines: string[]; message: string };

/**
 * One check for every gated writer. Returns needsConfirmation true when
 * lines would be removed and the caller did not pass an explicit yes;
 * callers must then return the message to the owner and write nothing.
 * Pure adds never need confirmation, confirmed edits never stall.
 */
export function checkRemovalConfirmation(
  before: string,
  after: string,
  confirmed: boolean
): RemovalGateResult {
  const removedLines = diffRemovedLines(before, after);
  if (removedLines.length === 0 || confirmed) {
    return { needsConfirmation: false, removedLines };
  }
  return { needsConfirmation: true, removedLines, message: removalConfirmationMessage(removedLines) };
}
