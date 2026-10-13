/**
 * One page of the contacts directory.
 *
 * The page used to load 1000 rows and filter them in the browser, so a
 * Smart List and a name search only saw that window. This asks SQL for
 * the matching page, in (sort value, id) order, and (on the first page) the
 * Smart List counts over the whole directory.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { resolveContactNames, type ContactName } from "@/lib/db/contact-names";
import { resolveImplicitContactOwner } from "@/lib/db/implicit-contact-owner";
import { listTeamMembers } from "@/lib/db/employees";
import { effectiveContactOwner } from "@/lib/contacts/owner-attribution";
import { listDashboardNameOverrides } from "@/lib/dashboard/name-overrides";
import {
  DASHBOARD_PAGE_SIZE,
  decodeKeysetCursor,
  sliceKeysetPage,
  type SortDir
} from "@/lib/dashboard/keyset";
import type { CustomerMemoryRow } from "@/lib/customer-memory/types";
import type { ContactSegment, SegmentFilters } from "@/lib/segments/core";
import { formatContactKey } from "../../../supabase/functions/_shared/contact_key";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export type ContactDirectorySort =
  | "lastInteractionAt"
  | "name"
  | "type"
  | "createdAt"
  | "updatedAt";

export type ContactDirectoryRow = {
  e164: string;
  label: string;
  name: string;
  type: string;
  lastChannel: string | null;
  pinned: boolean;
  summary: string | null;
  totalInteractions: number;
  lastInteractionAt: string | null;
  tags: string[];
  ownerEmployeeId: string | null;
  ownerName: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ContactDirectoryQuery = {
  limit?: number;
  cursor?: string | null;
  sort?: string;
  dir?: SortDir;
  search?: string | null;
  tag?: string | null;
  ownerEmployeeId?: string | null;
  segment?: SegmentFilters | null;
  includeCounts?: boolean;
  segments?: ContactSegment[];
};

export type ContactDirectoryPage = {
  rows: ContactDirectoryRow[];
  nextCursor: string | null;
  segmentCounts: Record<string, number> | null;
  tags: string[];
};

const SORTS = new Set<ContactDirectorySort>([
  "lastInteractionAt",
  "name",
  "type",
  "createdAt",
  "updatedAt"
]);

function asSort(value: string | undefined): ContactDirectorySort {
  return value && SORTS.has(value as ContactDirectorySort)
    ? (value as ContactDirectorySort)
    : "lastInteractionAt";
}

type RpcContact = CustomerMemoryRow & { sort_key?: string };

export async function loadContactDirectoryPage(
  businessId: string,
  options: ContactDirectoryQuery = {},
  client?: SupabaseClient
): Promise<ContactDirectoryPage> {
  const db = client ?? (await createSupabaseServiceClient());
  const limit = Math.max(1, Math.min(options.limit ?? DASHBOARD_PAGE_SIZE, 100));
  const sort = asSort(options.sort);
  const dir: SortDir = options.dir === "asc" ? "asc" : "desc";
  const cursor = decodeKeysetCursor(options.cursor);
  const [overrides, implicit, members] = await Promise.all([
    listDashboardNameOverrides(businessId, db),
    resolveImplicitContactOwner(businessId, db),
    listTeamMembers(businessId, db).catch(() => [])
  ]);
  const ownerE164s = overrides.filter((row) => row.kind === "owner").map((row) => row.e164);
  const employeeE164s = overrides.filter((row) => row.kind === "employee").map((row) => row.e164);
  const uiOwner = options.ownerEmployeeId?.trim() ?? "";
  const segmentOwner = options.segment?.ownerEmployeeId;
  if (uiOwner && segmentOwner && uiOwner !== segmentOwner) {
    return { rows: [], nextCursor: null, segmentCounts: null, tags: [] };
  }
  const base = {
    businessId,
    sort,
    dir,
    search: options.search?.trim() ?? "",
    tag: options.tag?.trim() ?? "",
    ownerEmployeeId: options.ownerEmployeeId?.trim() ?? "",
    segment: options.segment ?? null,
    implicitOwnerId: implicit?.id ?? null,
    ownerE164s,
    employeeE164s,
    overrides
  };
  const payload = await callContacts(db, {
    ...base,
    limit: limit + 1,
    cursor,
    countOnly: false
  });
  const fetched = payload.rows ?? [];
  const page = sliceKeysetPage(fetched, limit, (row) => ({
    at: row.sort_key ?? "",
    id: row.id
  }));
  const names = await resolveContactNames(
    businessId,
    page.rows.map((row) => row.customer_e164),
    db
  ).catch(() => new Map<string, ContactName>());
  const memberNameById = new Map(members.map((member) => [member.id, member.name]));
  const rows = page.rows.map((row) => toDirectoryRow(row, names, implicit, memberNameById));

  let segmentCounts: Record<string, number> | null = null;
  let tags: string[] = [];
  if (!cursor && options.includeCounts) {
    segmentCounts = {};
    for (const segment of options.segments ?? []) {
      const counted = await callContacts(db, {
        ...base,
        limit: 1,
        cursor: null,
        countOnly: true,
        search: "",
        tag: "",
        ownerEmployeeId: "",
        segment: segment.filters
      });
      segmentCounts[segment.id] = counted.count ?? 0;
    }
    const { data, error } = await db.rpc("dashboard_contact_tags", {
      p_business_id: businessId
    });
    if (error) throw new Error(`loadContactDirectoryPage: ${error.message}`);
    tags = Array.isArray(data) ? (data as string[]) : [];
  }
  return { rows, nextCursor: page.nextCursor, segmentCounts, tags };
}

function toDirectoryRow(
  row: RpcContact,
  names: Map<string, ContactName>,
  implicit: { id: string; name: string } | null,
  memberNameById: Map<string, string>
): ContactDirectoryRow {
  const contact = names.get(row.customer_e164);
  const type =
    contact?.kind === "owner" || contact?.kind === "employee" ? contact.kind : row.type;
  const label = formatContactKey(row.customer_e164);
  const owner = effectiveContactOwner(row.owner_employee_id, implicit, memberNameById);
  return {
    e164: row.customer_e164,
    label,
    name: contact?.name ?? row.display_name ?? label,
    type,
    lastChannel: row.last_channel,
    pinned: Boolean(row.pinned_md?.trim()),
    summary: row.summary_md,
    totalInteractions: row.total_interaction_count,
    lastInteractionAt: row.last_interaction_at,
    tags: row.tags ?? [],
    ownerEmployeeId: owner?.id ?? null,
    ownerName: owner?.name ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

async function callContacts(
  db: SupabaseClient,
  args: {
    businessId: string;
    limit: number;
    sort: ContactDirectorySort;
    dir: SortDir;
    cursor: { at: string; id: string } | null;
    search: string;
    tag: string;
    ownerEmployeeId: string;
    segment: SegmentFilters | null;
    implicitOwnerId: string | null;
    ownerE164s: string[];
    employeeE164s: string[];
    overrides: unknown;
    countOnly: boolean;
  }
): Promise<{ rows?: RpcContact[]; count?: number }> {
  const filters = args.segment ?? {};
  const { data, error } = await db.rpc("dashboard_contacts_page", {
    p_business_id: args.businessId,
    p_limit: args.limit,
    p_sort: args.sort,
    p_ascending: args.dir === "asc",
    p_cursor_key: args.cursor ? args.cursor.at : null,
    p_cursor_id: args.cursor?.id ?? null,
    p_query: args.search || null,
    p_tag: args.tag || null,
    p_tags_any: filters.tagsAny ?? null,
    p_type: filters.type ?? null,
    p_owner_employee_id: args.ownerEmployeeId || filters.ownerEmployeeId || null,
    p_implicit_owner_id: args.implicitOwnerId,
    p_owner_e164s: args.ownerE164s,
    p_employee_e164s: args.employeeE164s,
    p_last_channel: filters.lastChannel ?? null,
    p_within_days: filters.lastInteractionWithinDays ?? null,
    p_older_days: filters.lastInteractionOlderThanDays ?? null,
    p_never: filters.neverContacted ?? null,
    p_created_within_days: filters.createdWithinDays ?? null,
    p_name_overrides: args.overrides,
    p_count_only: args.countOnly
  });
  if (error) throw new Error(`loadContactDirectoryPage: ${error.message}`);
  const payload = (data ?? {}) as { rows?: RpcContact[]; count?: number };
  return payload;
}
