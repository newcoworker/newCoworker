/**
 * Keyset pages for dashboard lists whose rows are one table ordered by a
 * non-null timestamp plus id.
 *
 * Calls, texts, and contacts have their own page functions (names and
 * grouping do not fit a single row). Everything else on the owner dashboard
 * that used to stop at a fixed `.limit()` comes through here.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { isVpsReadMode, readMovedRows, escapeLikeLiteral } from "@/lib/residency/read";
import type { DataApiFilter } from "@/lib/residency/contract";
import {
  DASHBOARD_PAGE_SIZE,
  decodeKeysetCursor,
  ilikeOrFilter,
  keysetOrFilter,
  sliceKeysetPage,
  type SortDir
} from "@/lib/dashboard/keyset";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

type ResourceSpec = {
  table: string;
  /** Sort column. Not null on every row this list returns. */
  column: string;
  searchColumns: readonly string[];
  deletedAt: boolean;
  /** Purged from central for a vps tenant, so the read goes to the box. */
  purged: boolean;
  select: string;
  /** Default direction. Bookings are soonest-first. */
  ascending: boolean;
};

export const DASHBOARD_RESOURCES = {
  notifications: {
    table: "notifications",
    column: "created_at",
    searchColumns: ["summary"],
    deletedAt: true,
    purged: true,
    select: "*",
    ascending: false
  },
  "aiflow-runs": {
    table: "ai_flow_runs",
    column: "created_at",
    searchColumns: ["status"],
    deletedAt: false,
    purged: false,
    select: "*",
    ascending: false
  },
  aiflows: {
    table: "ai_flows",
    column: "updated_at",
    searchColumns: ["name"],
    deletedAt: false,
    purged: false,
    select: "*",
    ascending: false
  },
  bookings: {
    table: "calendar_booking_dedupe",
    column: "start_at",
    searchColumns: ["attendee_email"],
    deletedAt: false,
    purged: false,
    select: "*",
    ascending: true
  },
  webchat: {
    table: "webchat_sessions",
    column: "last_seen_at",
    searchColumns: ["visitor_name", "visitor_email", "visitor_phone"],
    deletedAt: false,
    purged: false,
    select:
      "id, business_id, visitor_name, visitor_email, visitor_phone, last_seen_at, created_at",
    ascending: false
  },
  messenger: {
    table: "messenger_conversations",
    column: "last_user_message_at",
    searchColumns: ["participant_name"],
    deletedAt: false,
    purged: false,
    select: "*",
    ascending: false
  },
  documents: {
    table: "business_documents",
    column: "created_at",
    searchColumns: ["title"],
    deletedAt: false,
    purged: false,
    select: "*",
    ascending: false
  },
  "social-posts": {
    table: "social_posts",
    column: "created_at",
    searchColumns: ["body"],
    deletedAt: false,
    purged: false,
    select: "*",
    ascending: false
  },
  campaigns: {
    table: "email_campaigns",
    column: "created_at",
    searchColumns: ["name", "subject"],
    deletedAt: false,
    purged: false,
    select: "*",
    ascending: false
  },
  todos: {
    table: "todos",
    column: "created_at",
    searchColumns: ["title"],
    deletedAt: false,
    purged: false,
    select: "*",
    ascending: false
  },
  deals: {
    table: "deals",
    column: "created_at",
    searchColumns: ["title"],
    deletedAt: false,
    purged: false,
    select: "*",
    ascending: false
  },
  notes: {
    table: "contact_notes",
    column: "created_at",
    searchColumns: ["body"],
    deletedAt: true,
    purged: false,
    select: "*",
    ascending: false
  },
  "chat-threads": {
    table: "dashboard_chat_threads",
    column: "created_at",
    searchColumns: ["title"],
    deletedAt: false,
    purged: false,
    select: "*",
    ascending: false
  },
  "scheduled-sms": {
    table: "scheduled_sms",
    column: "send_at",
    searchColumns: ["body", "to_e164"],
    deletedAt: false,
    purged: true,
    select: "id, to_e164, body, send_at, status, error, created_by, created_at",
    ascending: true
  }
} as const satisfies Record<string, ResourceSpec>;

export type DashboardResource = keyof typeof DASHBOARD_RESOURCES;

export type ResourcePage = {
  rows: Array<Record<string, unknown> & { id: string }>;
  nextCursor: string | null;
};

function pageLimit(limit: number | undefined): number {
  return Math.max(1, Math.min(limit ?? DASHBOARD_PAGE_SIZE, 100));
}

export async function listDashboardResourcePage(
  businessId: string,
  resource: DashboardResource,
  options: {
    limit?: number;
    cursor?: string | null;
    query?: string | null;
    dir?: SortDir;
    equals?: Record<string, string>;
  } = {},
  client?: SupabaseClient
): Promise<ResourcePage> {
  const spec = DASHBOARD_RESOURCES[resource];
  const db = client ?? (await createSupabaseServiceClient());
  const limit = pageLimit(options.limit);
  const dir: SortDir = options.dir ?? (spec.ascending ? "asc" : "desc");
  const ascending = dir === "asc";
  const cursor = decodeKeysetCursor(options.cursor);
  const query = options.query?.trim() ?? "";
  const equals = options.equals ?? {};
  const vps = spec.purged && (await isVpsReadMode(businessId, db));
  if (vps) {
    const filters: DataApiFilter[] = [
      { column: "business_id", op: "eq", value: businessId }
    ];
    if (spec.deletedAt) filters.push({ column: "deleted_at", op: "is", value: null });
    for (const [column, value] of Object.entries(equals)) {
      filters.push({ column, op: "eq", value });
    }
    if (cursor) {
      const op = ascending ? "gt" : "lt";
      filters.push({
        or: [
          [{ column: spec.column, op, value: cursor.at }],
          [
            { column: spec.column, op: "eq", value: cursor.at },
            { column: "id", op, value: cursor.id }
          ]
        ]
      });
    }
    if (query && spec.searchColumns.length > 0) {
      const pattern = `%${escapeLikeLiteral(query)}%`;
      filters.push({
        or: spec.searchColumns.map((column) => [
          { column, op: "ilike" as const, value: pattern }
        ])
      });
    }
    const rows = await readMovedRows<Record<string, unknown> & { id: string }>(businessId, {
      table: spec.table as "notifications",
      filters,
      order: [
        { column: spec.column, ascending },
        { column: "id", ascending }
      ],
      limit: limit + 1
    });
    return sliceKeysetPage(rows, limit, (row) => ({
      at: String(row[spec.column] ?? ""),
      id: row.id
    }));
  }
  let q = db.from(spec.table).select(spec.select).eq("business_id", businessId);
  if (spec.deletedAt) q = q.is("deleted_at", null);
  for (const [column, value] of Object.entries(equals)) {
    q = q.eq(column, value);
  }
  if (cursor) q = q.or(keysetOrFilter(spec.column, cursor, dir));
  const search = ilikeOrFilter(spec.searchColumns, query);
  if (search) q = q.or(search);
  const { data, error } = await q
    .order(spec.column, { ascending })
    .order("id", { ascending })
    .limit(limit + 1);
  if (error) throw new Error(`listDashboardResourcePage: ${error.message}`);
  const rows = (data ?? []) as unknown as Array<Record<string, unknown> & { id: string }>;
  return sliceKeysetPage(rows, limit, (row) => ({
    at: String(row[spec.column] ?? ""),
    id: row.id
  }));
}
