/**
 * One row the thread history can place. The dashboard bubble has more
 * fields; the merge only needs identity.
 */
export type SmsThreadPageRow = {
  id: string;
};

/**
 * Fold a freshly rendered newest page into the thread on screen.
 *
 * `router.refresh()` after a send passes a new `initialMessages`, and
 * `useState` keeps the first value, so the new bubble would never show.
 * The server page replaces that newest page in place (the new reply, and
 * any status edit on a row that is still there). Rows the owner already
 * loaded from earlier pages stay in front. A page that shares no id (a
 * different number) replaces the list.
 */
export function mergeSmsThreadServerPage<T extends SmsThreadPageRow>(
  current: readonly T[],
  currentHasMore: boolean,
  serverPage: readonly T[],
  serverHasMore: boolean
): { messages: T[]; hasMore: boolean } {
  const serverIds = new Set(serverPage.map((row) => row.id));
  const overlapAt = current.findIndex((row) => serverIds.has(row.id));
  if (overlapAt <= 0) {
    return { messages: [...serverPage], hasMore: serverHasMore };
  }
  const older: T[] = [];
  const seen = new Set<string>();
  for (const row of current.slice(0, overlapAt)) {
    if (serverIds.has(row.id) || seen.has(row.id)) continue;
    seen.add(row.id);
    older.push(row);
  }
  return { messages: [...older, ...serverPage], hasMore: currentHasMore };
}
