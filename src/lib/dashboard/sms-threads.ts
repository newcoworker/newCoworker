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
  sliceKeysetPage,
  type SortDir
} from "@/lib/dashboard/keyset";
import { listDashboardNameOverrides } from "@/lib/dashboard/name-overrides";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export type SmsThreadSort = "lastMessageAt" | "name" | "messageCount";

export type SmsThreadRow = {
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
    allInboundThreads(db, businessId, { sort, dir, query, overrides }),
    allOutboundGroups(businessId)
  ]);
  const merged = mergeThreads(inbound, outbound, sort);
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
  return sliceKeysetPage(window, limit, (row) => ({ at: row.sort_key, id: row.e164 }));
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
  sort: SmsThreadSort
): SmsThreadRow[] {
  const byE164 = new Map(inbound.map((row) => [row.e164, { ...row }]));
  for (const row of outbound) {
    const existing = byE164.get(row.e164);
    if (!existing) {
      byE164.set(row.e164, {
        e164: row.e164,
        last_at: row.last_at,
        message_count: row.message_count,
        preview: row.preview,
        last_status: "done",
        display_name: row.e164,
        badge_kind: null,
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
    p_name_overrides: args.overrides
  });
  if (error) throw new Error(`listSmsThreadPage: ${error.message}`);
  return (Array.isArray(data) ? data : []) as SmsThreadRow[];
}

async function allInboundThreads(
  db: SupabaseClient,
  businessId: string,
  args: {
    sort: SmsThreadSort;
    dir: SortDir;
    query: string;
    overrides: unknown;
  }
): Promise<SmsThreadRow[]> {
  const all: SmsThreadRow[] = [];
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
    all.push(...page);
    if (page.length < 100) return all;
    const last = page[page.length - 1]!;
    cursor = { at: last.sort_key, id: last.e164 };
  }
  return all;
}

type OutboundGroup = {
  e164: string;
  last_at: string;
  message_count: number;
  preview: string;
};

async function allOutboundGroups(businessId: string): Promise<OutboundGroup[]> {
  const groups = new Map<string, OutboundGroup>();
  let cursor: { at: string; id: string } | null = null;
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
    if (rows.length < 200) break;
    const last = rows[rows.length - 1]!;
    cursor = { at: last.created_at, id: last.id };
  }
  return [...groups.values()];
}
