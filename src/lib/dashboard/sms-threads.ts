/**
 * One page of the Texts index.
 *
 * The index used to read at most 800 inbound jobs and 800 outbound rows,
 * group them, and keep 50 conversations. An older thread never appeared.
 * Central tenants group every message in SQL and return one keyset page.
 * A residency tenant's outbound log is on their box, so that arm is scanned
 * there and merged with the central inbound groups.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { isVpsReadMode, readMovedRows } from "@/lib/residency/read";
import type { DataApiFilter } from "@/lib/residency/contract";
import {
  DASHBOARD_PAGE_SIZE,
  decodeKeysetCursor,
  newestGroupsCoverPage,
  sliceKeysetPage,
  type SortDir
} from "@/lib/dashboard/keyset";
import {
  listDashboardNameOverrides,
  type DashboardNameOverride
} from "@/lib/dashboard/name-overrides";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

type SmsThreadSort = "lastMessageAt" | "name" | "messageCount";

type SmsThreadRow = {
  e164: string;
  last_at: string;
  message_count: number;
  preview: string;
  last_status: string;
  display_name: string;
  badge_kind: "owner" | "employee" | null;
  sort_key: string;
};

export type SmsThreadPage = {
  rows: SmsThreadRow[];
  nextCursor: string | null;
};

const SORTS = new Set<SmsThreadSort>(["lastMessageAt", "name", "messageCount"]);

/**
 * How many inbound groups one residency read may take. The SQL cap matches.
 * A name, count, or oldest-first sort needs the groups before it can order
 * them, and each call re-aggregates every inbound job, so this is one call.
 */
const INBOUND_GROUP_CAP = 5000;

function asSort(value: string | undefined): SmsThreadSort {
  return value && SORTS.has(value as SmsThreadSort) ? (value as SmsThreadSort) : "lastMessageAt";
}

function pageLimit(limit: number | undefined): number {
  return Math.max(1, Math.min(limit ?? DASHBOARD_PAGE_SIZE, 100));
}

export async function listSmsThreadPage(
  businessId: string,
  options: {
    limit?: number;
    cursor?: string | null;
    sort?: string;
    dir?: SortDir;
    query?: string | null;
  } = {},
  client?: SupabaseClient
): Promise<SmsThreadPage> {
  const db = client ?? (await createSupabaseServiceClient());
  const limit = pageLimit(options.limit);
  const sort = asSort(options.sort);
  const dir: SortDir = options.dir === "asc" ? "asc" : "desc";
  const query = options.query?.trim() ?? "";
  const cursor = decodeKeysetCursor(options.cursor);
  const overrides = await listDashboardNameOverrides(businessId, db);
  const vps = await isVpsReadMode(businessId, db);
  if (!vps) {
    const fetched = await rpcThreads(db, businessId, {
      limit: limit + 1,
      sort,
      dir,
      query,
      cursor,
      overrides,
      includeOutbound: true
    });
    return sliceKeysetPage(fetched, limit, (row) => ({ at: row.sort_key, id: row.e164 }));
  }
  const [inbound, outbound] = await Promise.all([
    allInboundThreads(db, businessId, { sort, dir, query, overrides, limit, cursor }),
    allOutboundGroups(businessId, { sort, dir, query, limit, cursor })
  ]);
  const inboundCount = new Map(inbound.rows.map((row) => [row.e164, row.message_count]));
  const seenInbound = new Set(inboundCount.keys());
  const merged = mergeThreads(inbound.rows, outbound.groups, sort, overrides);
  const filtered = query
    ? merged.filter((row) => {
        const hay = `${row.display_name} ${row.e164} ${row.preview}`.toLowerCase();
        return hay.includes(query.toLowerCase());
      })
    : merged;
  const sorted = filtered.sort((a, b) => compareThreads(a, b, dir));
  const cursorRow = cursor
    ? ({ sort_key: cursor.at, e164: cursor.id } as SmsThreadRow)
    : null;
  const start = cursorRow
    ? sorted.findIndex((row) => compareThreads(cursorRow, row, dir) < 0)
    : 0;
  const window = start < 0 ? [] : sorted.slice(start);
  const page = sliceKeysetPage(window, limit, (row) => ({ at: row.sort_key, id: row.e164 }));
  if (!inbound.complete) {
    await fillMissingInboundCounts(db, businessId, page.rows, inboundCount, overrides);
  }
  if (!outbound.complete) {
    await replaceOutboundCounts(businessId, page.rows, inboundCount);
  } else if (!inbound.complete) {
    for (const row of page.rows) {
      if (seenInbound.has(row.e164)) continue;
      row.message_count += inboundCount.get(row.e164) ?? 0;
      if (/^\d+$/.test(row.sort_key)) {
        row.sort_key = String(row.message_count).padStart(12, "0");
      }
    }
  }
  return page;
}

function compareThreads(a: SmsThreadRow, b: SmsThreadRow, dir: SortDir): number {
  const ae = a.sort_key === "";
  const be = b.sort_key === "";
  if (ae !== be) return ae ? 1 : -1;
  const factor = dir === "asc" ? 1 : -1;
  if (a.sort_key !== b.sort_key) return a.sort_key < b.sort_key ? -factor : factor;
  if (a.e164 === b.e164) return 0;
  return a.e164 < b.e164 ? -factor : factor;
}

function mergeThreads(
  inbound: SmsThreadRow[],
  outbound: Array<{ e164: string; last_at: string; message_count: number; preview: string }>,
  sort: SmsThreadSort,
  overrides: DashboardNameOverride[]
): SmsThreadRow[] {
  const named = new Map(overrides.map((row) => [row.e164, row]));
  const byE164 = new Map(inbound.map((row) => [row.e164, { ...row }]));
  for (const row of outbound) {
    const existing = byE164.get(row.e164);
    if (!existing) {
      const overlay = named.get(row.e164);
      byE164.set(row.e164, {
        e164: row.e164,
        last_at: row.last_at,
        message_count: row.message_count,
        preview: row.preview,
        last_status: "done",
        display_name: overlay?.name ?? row.e164,
        badge_kind: overlay?.kind ?? null,
        sort_key: ""
      });
      continue;
    }
    existing.message_count += row.message_count;
    if (row.last_at > existing.last_at) {
      existing.last_at = row.last_at;
      existing.preview = row.preview;
      existing.last_status = "done";
    }
  }
  for (const row of byE164.values()) {
    row.sort_key =
      sort === "name"
        ? row.display_name.toLowerCase()
        : sort === "messageCount"
          ? String(row.message_count).padStart(12, "0")
          : row.last_at;
  }
  return [...byE164.values()];
}

async function rpcThreads(
  db: SupabaseClient,
  businessId: string,
  args: {
    limit: number;
    sort: SmsThreadSort;
    dir: SortDir;
    query: string;
    cursor: { at: string; id: string } | null;
    overrides: unknown;
    includeOutbound: boolean;
    e164s?: string[] | null;
  }
): Promise<SmsThreadRow[]> {
  const { data, error } = await db.rpc("dashboard_sms_threads_page", {
    p_business_id: businessId,
    p_limit: args.limit,
    p_sort: args.sort,
    p_ascending: args.dir === "asc",
    p_cursor_key: args.cursor ? args.cursor.at : null,
    p_cursor_id: args.cursor?.id ?? null,
    p_query: args.query || null,
    p_include_outbound: args.includeOutbound,
    p_name_overrides: args.overrides,
    p_e164s: args.e164s && args.e164s.length > 0 ? args.e164s : null
  });
  if (error) throw new Error(`listSmsThreadPage: ${error.message}`);
  return (Array.isArray(data) ? data : []) as SmsThreadRow[];
}

function rowFollowsCursor(
  row: { sort_key: string; e164: string },
  cursor: { at: string; id: string } | null,
  dir: SortDir
): boolean {
  if (!cursor) return true;
  return (
    compareThreads({ sort_key: cursor.at, e164: cursor.id } as SmsThreadRow, row as SmsThreadRow, dir) <
    0
  );
}

async function allInboundThreads(
  db: SupabaseClient,
  businessId: string,
  args: {
    sort: SmsThreadSort;
    dir: SortDir;
    query: string;
    overrides: unknown;
    limit: number;
    cursor: { at: string; id: string } | null;
  }
): Promise<{ rows: SmsThreadRow[]; complete: boolean }> {
  const bounded = args.sort === "lastMessageAt" && args.dir === "desc";
  if (!bounded) {
    const page = await rpcThreads(db, businessId, {
      limit: INBOUND_GROUP_CAP,
      sort: "lastMessageAt",
      dir: "desc",
      query: args.query,
      cursor: null,
      overrides: args.overrides,
      includeOutbound: false
    });
    return { rows: page, complete: page.length < INBOUND_GROUP_CAP };
  }
  const all: SmsThreadRow[] = [];
  const passing: string[] = [];
  let cursor: { at: string; id: string } | null = null;
  for (let i = 0; i < 1000; i++) {
    const page = await rpcThreads(db, businessId, {
      limit: 100,
      sort: "lastMessageAt",
      dir: "desc",
      query: args.query,
      cursor,
      overrides: args.overrides,
      includeOutbound: false
    });
    for (const row of page) {
      all.push(row);
      if (rowFollowsCursor(row, args.cursor, args.dir)) passing.push(row.sort_key);
    }
    if (page.length < 100) return { rows: all, complete: true };
    const last = page[page.length - 1]!;
    if (bounded && newestGroupsCoverPage(passing, args.limit, last.sort_key)) {
      return { rows: all, complete: false };
    }
    cursor = { at: last.sort_key, id: last.e164 };
  }
  return { rows: all, complete: false };
}

/** Inbound groups the early scan never reached, counted in one exact lookup. */
async function fillMissingInboundCounts(
  db: SupabaseClient,
  businessId: string,
  rows: SmsThreadRow[],
  inboundCount: Map<string, number>,
  overrides: unknown
): Promise<void> {
  const missing = rows.map((row) => row.e164).filter((e164) => !inboundCount.has(e164));
  if (missing.length === 0) return;
  const found = await rpcThreads(db, businessId, {
    limit: missing.length,
    sort: "lastMessageAt",
    dir: "desc",
    query: "",
    cursor: null,
    overrides,
    includeOutbound: false,
    e164s: missing
  });
  const wanted = new Set(missing);
  for (const row of found) {
    if (wanted.has(row.e164)) inboundCount.set(row.e164, row.message_count);
  }
}

type OutboundGroup = {
  e164: string;
  last_at: string;
  message_count: number;
  preview: string;
};

async function allOutboundGroups(
  businessId: string,
  args: {
    sort: SmsThreadSort;
    dir: SortDir;
    query: string;
    limit: number;
    cursor: { at: string; id: string } | null;
  }
): Promise<{ groups: OutboundGroup[]; complete: boolean }> {
  const groups = new Map<string, OutboundGroup>();
  let cursor: { at: string; id: string } | null = null;
  // A search can match a name that is not on the box row, or a preview older
  // than the newest page. Either match can sit anywhere in the log, so the
  // scan has to finish. An unfiltered newest-first page can stop early.
  const bounded = !args.query && args.sort === "lastMessageAt" && args.dir === "desc";
  for (let i = 0; i < 1000; i++) {
    const filters: DataApiFilter[] = [
      { column: "business_id", op: "eq", value: businessId },
      { column: "deleted_at", op: "is", value: null }
    ];
    if (cursor) {
      filters.push({
        or: [
          [{ column: "created_at", op: "lt", value: cursor.at }],
          [
            { column: "created_at", op: "eq", value: cursor.at },
            { column: "id", op: "lt", value: cursor.id }
          ]
        ]
      });
    }
    const rows = await readMovedRows<{
      id: string;
      to_e164: string;
      body: string;
      created_at: string;
    }>(businessId, {
      table: "sms_outbound_log",
      columns: ["id", "to_e164", "body", "created_at"],
      filters,
      order: [
        { column: "created_at", ascending: false },
        { column: "id", ascending: false }
      ],
      limit: 200
    });
    for (const row of rows) {
      const existing = groups.get(row.to_e164);
      if (!existing) {
        groups.set(row.to_e164, {
          e164: row.to_e164,
          last_at: row.created_at,
          message_count: 1,
          preview: row.body
        });
      } else {
        existing.message_count += 1;
      }
    }
    if (rows.length < 200) return { groups: [...groups.values()], complete: true };
    const last = rows[rows.length - 1]!;
    if (bounded) {
      const passing = [...groups.values()]
        .filter((group) =>
          rowFollowsCursor({ sort_key: group.last_at, e164: group.e164 }, args.cursor, args.dir)
        )
        .map((group) => group.last_at);
      if (newestGroupsCoverPage(passing, args.limit, last.created_at)) {
        return { groups: [...groups.values()], complete: false };
      }
    }
    cursor = { at: last.created_at, id: last.id };
  }
  return { groups: [...groups.values()], complete: false };
}

/** The bounded scan stopped before older sends, so recount just the page's numbers. */
async function replaceOutboundCounts(
  businessId: string,
  rows: SmsThreadRow[],
  inboundCount: Map<string, number>
): Promise<void> {
  const ids = rows.map((row) => row.e164);
  if (ids.length === 0) return;
  const counts = new Map<string, number>();
  let cursor: { at: string; id: string } | null = null;
  for (let i = 0; i < 1000; i++) {
    const filters: DataApiFilter[] = [
      { column: "business_id", op: "eq", value: businessId },
      { column: "deleted_at", op: "is", value: null },
      { column: "to_e164", op: "in", value: ids }
    ];
    if (cursor) {
      filters.push({
        or: [
          [{ column: "created_at", op: "lt", value: cursor.at }],
          [
            { column: "created_at", op: "eq", value: cursor.at },
            { column: "id", op: "lt", value: cursor.id }
          ]
        ]
      });
    }
    const batch = await readMovedRows<{ id: string; to_e164: string; created_at: string }>(
      businessId,
      {
        table: "sms_outbound_log",
        columns: ["id", "to_e164", "created_at"],
        filters,
        order: [
          { column: "created_at", ascending: false },
          { column: "id", ascending: false }
        ],
        limit: 200
      }
    );
    for (const row of batch) counts.set(row.to_e164, (counts.get(row.to_e164) ?? 0) + 1);
    if (batch.length < 200) break;
    const last = batch[batch.length - 1]!;
    cursor = { at: last.created_at, id: last.id };
  }
  for (const row of rows) {
    row.message_count = (inboundCount.get(row.e164) ?? 0) + (counts.get(row.e164) ?? 0);
    if (row.sort_key !== "" && /^\d+$/.test(row.sort_key)) {
      row.sort_key = String(row.message_count).padStart(12, "0");
    }
  }
}
