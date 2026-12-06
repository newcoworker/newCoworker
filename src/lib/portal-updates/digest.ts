import type { createSupabaseServiceClient } from "@/lib/supabase/server";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/** Per-status counts for the portal-updates digest. */
type PortalUpdatesCounts = {
  posted: number;
  /** Pending plus processing: the rows still waiting on the sweep. */
  pending: number;
  skipped: number;
  failed: number;
  dryRun: number;
  superseded: number;
};

type PortalUpdatesDigest = {
  counts: PortalUpdatesCounts;
  rows: Array<Record<string, unknown>>;
};

/** The columns the digest table renders. */
const PORTAL_UPDATES_DIGEST_COLUMNS =
  "id, state, partner, reason, conversion_kind, reached, first_name, next_touch_at, status, attempts, last_error, screenshot_path, dry_run, created_at";

/** The digest shows at most this many rows. */
const PORTAL_UPDATES_DIGEST_PAGE_SIZE = 100;

/**
 * The statuses the digest exists to surface: rows still waiting, rows that
 * failed, and rows that were skipped. They come first in the table, most
 * recent first.
 */
const ACTIONABLE_STATUSES = ["pending", "processing", "failed", "skipped"];

/** The settled statuses, which only fill the table once the actionable rows are shown. */
const SETTLED_STATUSES = ["posted", "dry_run", "superseded"];

/**
 * Count the rows in the given statuses over the business's full set, with a
 * head-only query (no row payload). A failed count reads as zero so one bad
 * aggregation never takes the whole digest down.
 */
async function countRows(
  db: SupabaseClient,
  businessId: string,
  statuses: string[]
): Promise<number> {
  const { count, error } = await db
    .from("portal_updates")
    .select("id", { count: "exact", head: true })
    .eq("business_id", businessId)
    .in("status", statuses);
  if (error) return 0;
  return typeof count === "number" ? count : 0;
}

/** Fetch rows in the given statuses, most recent first, capped at the limit. */
async function fetchRows(
  db: SupabaseClient,
  businessId: string,
  statuses: string[],
  limit: number
): Promise<Array<Record<string, unknown>>> {
  const { data, error } = await db
    .from("portal_updates")
    .select(PORTAL_UPDATES_DIGEST_COLUMNS)
    .eq("business_id", businessId)
    .in("status", statuses)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) return [];
  return Array.isArray(data) ? (data as Array<Record<string, unknown>>) : [];
}

/**
 * Load the portal-updates digest for a business. The counts come from a
 * separate aggregation over the business's full portal_updates set, so an
 * older failure is never hidden behind 100 recent posted rows. The table
 * prefers the actionable rows (pending, processing, failed, skipped) and
 * fills the rest with the most recent settled rows, so the page surfaces
 * the rows it exists to surface.
 */
export async function loadPortalUpdatesDigest(
  db: SupabaseClient,
  businessId: string
): Promise<PortalUpdatesDigest> {
  const [posted, pending, skipped, failed, dryRun, superseded] = await Promise.all([
    countRows(db, businessId, ["posted"]),
    countRows(db, businessId, ["pending", "processing"]),
    countRows(db, businessId, ["skipped"]),
    countRows(db, businessId, ["failed"]),
    countRows(db, businessId, ["dry_run"]),
    countRows(db, businessId, ["superseded"])
  ]);
  const counts: PortalUpdatesCounts = { posted, pending, skipped, failed, dryRun, superseded };
  const actionable = await fetchRows(db, businessId, ACTIONABLE_STATUSES, PORTAL_UPDATES_DIGEST_PAGE_SIZE);
  const fill =
    actionable.length < PORTAL_UPDATES_DIGEST_PAGE_SIZE
      ? await fetchRows(
          db,
          businessId,
          SETTLED_STATUSES,
          PORTAL_UPDATES_DIGEST_PAGE_SIZE - actionable.length
        )
      : [];
  return { counts, rows: [...actionable, ...fill] };
}
