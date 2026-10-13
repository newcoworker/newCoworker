/**
 * One page of call history.
 *
 * The Calls page used to ask for 50 rows (the helper refused anything past
 * 100) and then sort that page in the browser. This reads every matching
 * call, in a stable (sort value, id) order, and returns the cursor of the
 * last row so the next page continues exactly there.
 *
 * Central tenants get a SQL join onto the contact name, so a name search
 * and a name sort see the whole history. A residency tenant's transcripts
 * live on their box, which cannot join the central contacts table, so that
 * path filters the box by number and summary and orders a name sort by the
 * number itself.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { escapeLikeLiteral, isVpsReadMode, readMovedRows } from "@/lib/residency/read";
import type { DataApiFilter, DataApiFilterCondition } from "@/lib/residency/contract";
import {
  DASHBOARD_PAGE_SIZE,
  decodeKeysetCursor,
  sliceKeysetPage,
  type SortDir
} from "@/lib/dashboard/keyset";
import {
  listDashboardNameOverrides,
  type DashboardNameOverride
} from "@/lib/dashboard/name-overrides";
import { resolveContactNames } from "@/lib/db/contact-names";
import type { VoiceCallTranscriptRow } from "@/lib/db/voice-transcripts";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

type CallHistorySort = "startedAt" | "label" | "direction" | "status";

type CallHistoryRow = VoiceCallTranscriptRow & {
  display_name: string | null;
  badge_kind: "owner" | "employee" | null;
  sort_key: string;
};

export type CallHistoryPage = {
  rows: CallHistoryRow[];
  nextCursor: string | null;
};

const SORTS = new Set<CallHistorySort>(["startedAt", "label", "direction", "status"]);

function asSort(value: string | undefined): CallHistorySort {
  return value && SORTS.has(value as CallHistorySort) ? (value as CallHistorySort) : "startedAt";
}

function pageLimit(limit: number | undefined): number {
  const n = limit ?? DASHBOARD_PAGE_SIZE;
  return Math.max(1, Math.min(n, 100));
}

export async function listCallHistoryPage(
  businessId: string,
  options: {
    limit?: number;
    cursor?: string | null;
    sort?: string;
    dir?: SortDir;
    query?: string | null;
  } = {},
  client?: SupabaseClient
): Promise<CallHistoryPage> {
  const db = client ?? (await createSupabaseServiceClient());
  const limit = pageLimit(options.limit);
  const sort = asSort(options.sort);
  const dir: SortDir = options.dir === "asc" ? "asc" : "desc";
  const query = options.query?.trim() ?? "";
  const cursor = decodeKeysetCursor(options.cursor);
  const overrides = await listDashboardNameOverrides(businessId, db);
  if (await isVpsReadMode(businessId, db)) {
    return listCallHistoryPageOnBox(db, businessId, { limit, sort, dir, query, cursor, overrides });
  }
  const { data, error } = await db.rpc("dashboard_call_history_page", {
    p_business_id: businessId,
    p_limit: limit + 1,
    p_sort: sort,
    p_ascending: dir === "asc",
    p_cursor_key: cursor ? cursor.at : null,
    p_cursor_id: cursor?.id ?? null,
    p_query: query || null,
    p_name_overrides: overrides
  });
  if (error) throw new Error(`listCallHistoryPage: ${error.message}`);
  const fetched = (Array.isArray(data) ? data : []) as CallHistoryRow[];
  return sliceKeysetPage(fetched, limit, (row) => ({ at: row.sort_key, id: row.id }));
}

const BOX_SORT: Record<CallHistorySort, string> = {
  startedAt: "started_at",
  label: "caller_e164",
  direction: "direction",
  status: "status"
};

async function listCallHistoryPageOnBox(
  db: SupabaseClient,
  businessId: string,
  args: {
    limit: number;
    sort: CallHistorySort;
    dir: SortDir;
    query: string;
    cursor: { at: string; id: string } | null;
    overrides: DashboardNameOverride[];
  }
): Promise<CallHistoryPage> {
  const column = BOX_SORT[args.sort];
  const filters: DataApiFilter[] = [
    { column: "business_id", op: "eq", value: businessId },
    { column: "deleted_at", op: "is", value: null }
  ];
  if (args.cursor) {
    const op = args.dir === "desc" ? "lt" : "gt";
    if (args.cursor.at === "") {
      // Empty `at` is the nulls-last phase. Skipping the filter here repeated
      // page one, so the client dropped the duplicates and the empty-label
      // tail never appeared.
      filters.push({
        or: [
          [
            { column, op: "is", value: null },
            { column: "id", op, value: args.cursor.id }
          ],
          [
            { column, op: "eq", value: "" },
            { column: "id", op, value: args.cursor.id }
          ]
        ]
      });
    } else {
      filters.push({
        or: [
          [{ column, op, value: args.cursor.at }],
          [
            { column, op: "eq", value: args.cursor.at },
            { column: "id", op, value: args.cursor.id }
          ]
        ]
      });
    }
  }
  if (args.query) {
    const pattern = `%${escapeLikeLiteral(args.query)}%`;
    const arms: DataApiFilterCondition[][] = [
      [{ column: "caller_e164", op: "ilike", value: pattern }],
      [{ column: "summary", op: "ilike", value: pattern }]
    ];
    const named = args.overrides
      .filter((row) => row.name.toLowerCase().includes(args.query.toLowerCase()))
      .map((row) => row.e164);
    const patternQuoted = `%${escapeLikeLiteral(args.query)}%`;
    const { data, error } = await db
      .from("contacts")
      .select("customer_e164")
      .eq("business_id", businessId)
      .ilike("display_name", patternQuoted);
    if (error) throw new Error(`listCallHistoryPage: ${error.message}`);
    for (const row of (data ?? []) as Array<{ customer_e164: string }>) {
      named.push(row.customer_e164);
    }
    if (named.length > 0) {
      arms.push([{ column: "caller_e164", op: "in", value: [...new Set(named)] }]);
    }
    filters.push({ or: arms });
  }
  const rows = await readMovedRows<VoiceCallTranscriptRow>(businessId, {
    table: "voice_call_transcripts",
    filters,
    order: [
      { column, ascending: args.dir === "asc" },
      { column: "id", ascending: args.dir === "asc" }
    ],
    limit: args.limit + 1
  });
  const byE164 = new Map(args.overrides.map((row) => [row.e164, row]));
  const names = await resolveContactNames(
    businessId,
    rows.map((row) => row.caller_e164).filter((phone): phone is string => Boolean(phone)),
    db
  ).catch(() => new Map());
  const shaped: CallHistoryRow[] = rows.map((row) => {
    const overlay = row.caller_e164 ? byE164.get(row.caller_e164) : undefined;
    const contact = row.caller_e164 ? names.get(row.caller_e164) : undefined;
    const sortValue =
      args.sort === "label"
        ? row.caller_e164 ?? ""
        : args.sort === "direction"
          ? row.direction
          : args.sort === "status"
            ? row.status
            : row.started_at;
    return {
      ...row,
      display_name: overlay?.name ?? contact?.name ?? null,
      badge_kind:
        overlay?.kind ??
        (contact?.kind === "owner" || contact?.kind === "employee" ? contact.kind : null),
      sort_key: sortValue
    };
  });
  return sliceKeysetPage(shaped, args.limit, (row) => ({
    at: row.sort_key,
    id: row.id
  }));
}
