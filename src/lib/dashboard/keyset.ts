/**
 * Keyset (cursor) pagination for dashboard lists.
 *
 * A page is ordered by a sort value plus a unique id. The cursor is those
 * two fields from the last row the client already has. The next query asks
 * for rows strictly after that pair, so a row inserted at the top of the
 * list does not shift later pages, and two rows that share a timestamp are
 * not skipped.
 *
 * Null and empty sort values always sort last, in either direction, matching
 * `sortRows` in `src/lib/dashboard/sort.ts`. Their cursor `at` is "".
 */

export const DASHBOARD_PAGE_SIZE = 40;

export type SortDir = "asc" | "desc";

export type KeysetCursor = {
  /** Sort value, or "" when the row's sort value is null or empty. */
  at: string;
  id: string;
};

const CURSOR_SEP = "|";

export function encodeKeysetCursor(at: string | null | undefined, id: string): string {
  return `${at ?? ""}${CURSOR_SEP}${id}`;
}

export function decodeKeysetCursor(raw: string | null | undefined): KeysetCursor | null {
  if (!raw) return null;
  const at = raw.lastIndexOf(CURSOR_SEP);
  if (at <= 0 && raw.startsWith(CURSOR_SEP) === false) return null;
  if (at < 0 || at === raw.length - 1) return null;
  return { at: raw.slice(0, at), id: raw.slice(at + 1) };
}

/**
 * Which half of a nulls-last keyset the cursor points at.
 * `at === ""` means the client is already walking the null/empty tail.
 */
export type KeysetPhase =
  | { phase: "values"; cursor: KeysetCursor | null }
  | { phase: "nulls"; afterId: string };

export function keysetPhase(raw: string | null | undefined): KeysetPhase {
  const cursor = decodeKeysetCursor(raw);
  if (!cursor) return { phase: "values", cursor: null };
  if (cursor.at === "") return { phase: "nulls", afterId: cursor.id };
  return { phase: "values", cursor };
}

/**
 * Quote a value for an `or()` filter.
 *
 * `.` and `:` split the filter grammar, and a timestamp is full of both.
 * Double quotes make the whole token one literal. `"` and `\` inside the
 * value are backslash-escaped, which is what the filter grammar requires.
 */
export function quoteFilterLiteral(value: string): string {
  return `"${value.replace(/["\\]/g, "\\$&")}"`;
}

/**
 * A `%value%` ILIKE pattern, LIKE-escaped and quote-escaped for an `or()` filter.
 *
 * Same two layers `listCustomerMemories` has always used: LIKE metacharacters
 * first, then the quote escape, so a search for `100%` stays literal
 * after the filter parser collapses `\\` back to `\`.
 */
export function quotedIlikePattern(raw: string): string {
  // LIKE escape first. quoteFilterLiteral then escapes `"` and `\` for the
  // filter grammar, which is the second layer listCustomerMemories has
  // always applied. Doing both here would double the backslashes.
  const escapedForLike = raw.replace(/[%_]/g, (match) => `\\${match}`);
  return quoteFilterLiteral(`%${escapedForLike}%`);
}

/** `col.ilike."%q%",col2.ilike."%q%"`, or null when the query is blank. */
export function ilikeOrFilter(columns: readonly string[], raw: string | null | undefined): string | null {
  const query = raw?.trim() ?? "";
  if (!query || columns.length === 0) return null;
  const pattern = quotedIlikePattern(query);
  return columns.map((column) => `${column}.ilike.${pattern}`).join(",");
}

/**
 * `or()` filter for "strictly after this cursor" on
 * `(column, id)` in `dir` order. The column value is the cursor's `at`.
 */
export function keysetOrFilter(column: string, cursor: KeysetCursor, dir: SortDir): string {
  const value = quoteFilterLiteral(cursor.at);
  const id = quoteFilterLiteral(cursor.id);
  const op = dir === "desc" ? "lt" : "gt";
  return `${column}.${op}.${value},and(${column}.eq.${value},id.${op}.${id})`;
}

export type KeysetPage<T> = {
  rows: T[];
  nextCursor: string | null;
};

/** Turn a `limit + 1` fetch into a page plus the cursor of its last row. */
export function sliceKeysetPage<T>(
  fetched: readonly T[],
  limit: number,
  cursorOf: (row: T) => { at: string | null | undefined; id: string }
): KeysetPage<T> {
  const hasMore = fetched.length > limit;
  const rows = hasMore ? fetched.slice(0, limit) : [...fetched];
  const last = rows[rows.length - 1];
  if (!hasMore || !last) return { rows, nextCursor: null };
  const cursor = cursorOf(last);
  return { rows, nextCursor: encodeKeysetCursor(cursor.at, cursor.id) };
}

/**
 * Nulls-last keyset. `readValues` and `readNulls` must return at most the
 * requested count, newest/first in the active direction.
 *
 * Values are read first. A short value page is filled from the null tail.
 * A full value page does not touch the tail, so the cursor stays on a real
 * sort value and the next request continues there.
 */
export async function readNullsLastPage<T>(args: {
  limit: number;
  cursor: string | null | undefined;
  readValues: (cursor: KeysetCursor | null, limit: number) => Promise<readonly T[]>;
  readNulls: (afterId: string | null, limit: number) => Promise<readonly T[]>;
  cursorOf: (row: T) => { at: string | null | undefined; id: string };
}): Promise<KeysetPage<T>> {
  const limit = Math.max(1, args.limit);
  const phase = keysetPhase(args.cursor);
  if (phase.phase === "nulls") {
    const nulls = await args.readNulls(phase.afterId, limit + 1);
    return sliceKeysetPage(nulls, limit, (row) => {
      const cursor = args.cursorOf(row);
      return { at: "", id: cursor.id };
    });
  }
  const values = await args.readValues(phase.cursor, limit + 1);
  if (values.length > limit) return sliceKeysetPage(values, limit, args.cursorOf);
  const need = limit - values.length;
  const nulls = await args.readNulls(null, need + 1);
  return sliceKeysetPage([...values, ...nulls], limit, (row) => {
    const cursor = args.cursorOf(row);
    return { at: cursor.at ? cursor.at : "", id: cursor.id };
  });
}

/**
 * True when the top `limit + 1` groups, ordered newest-first, can no longer
 * change by reading rows at or before `oldestFetchedAt`.
 *
 * Used when a conversation index is folded in process from a newest-first
 * event scan (a residency box cannot GROUP BY). Any id not yet seen has a
 * last time at or before the oldest row already read.
 */
export function newestGroupsCoverPage(
  lastTimesDesc: readonly string[],
  limit: number,
  oldestFetchedAt: string
): boolean {
  if (lastTimesDesc.length <= limit) return false;
  const cutoff = lastTimesDesc[limit];
  return cutoff !== undefined && cutoff > oldestFetchedAt;
}

/**
 * Merge several ordered arms, drop duplicate ids, keep the first `limit`.
 *
 * `compare` is the same order each arm was fetched in. An arm longer than
 * `limit` was fetched as `limit + 1`, so it may still hold rows that belong
 * on a later page. The cursor is the last kept row. A follow-up page that
 * comes back empty means that conservative cursor had nothing new behind it.
 */
export function mergeKeysetArms<T>(
  arms: readonly (readonly T[])[],
  limit: number,
  compare: (a: T, b: T) => number,
  idOf: (row: T) => string,
  cursorOf: (row: T) => { at: string | null | undefined; id: string }
): KeysetPage<T> {
  const sorted = [...arms.flat()].sort((a, b) => {
    const byKey = compare(a, b);
    if (byKey !== 0) return byKey;
    return idOf(a) < idOf(b) ? -1 : idOf(a) > idOf(b) ? 1 : 0;
  });
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const row of sorted) {
    const id = idOf(row);
    if (seen.has(id)) continue;
    seen.add(id);
    unique.push(row);
  }
  const armMayHaveMore = arms.some((arm) => arm.length > limit);
  const page = sliceKeysetPage(unique, limit, cursorOf);
  if (page.nextCursor !== null) return page;
  if (armMayHaveMore && page.rows.length > 0) {
    const last = page.rows[page.rows.length - 1]!;
    const cursor = cursorOf(last);
    return { rows: page.rows, nextCursor: encodeKeysetCursor(cursor.at, cursor.id) };
  }
  return page;
}
