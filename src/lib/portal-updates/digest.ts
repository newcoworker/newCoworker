import type { createSupabaseServiceClient } from "@/lib/supabase/server";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/** Per-status counts for the portal-updates digest. */
export type PortalUpdatesCounts = {
  posted: number;
  /** Pending plus processing: the rows still waiting on the sweep. */
  pending: number;
  skipped: number;
  failed: number;
  dryRun: number;
  superseded: number;
};

export type PortalUpdatesDigest = {
  counts: PortalUpdatesCounts;
  rows: Array<Record<string, unknown>>;
};

/** The columns the digest table renders. */
export const PORTAL_UPDATES_DIGEST_COLUMNS =
  "id, state, partner, reason, conversion_kind, reached, first_name, next_touch_at, status, attempts, last_error, screenshot_path, dry_run, created_at";

/** The digest shows at most this many rows. */
export const PORTAL_UPDATES_DIGEST_PAGE_SIZE = 100;

/**
 * Load the portal-updates digest for a business: the per-status counts and
 * the rows the table shows, most recent first.
 */
export async function loadPortalUpdatesDigest(
  db: SupabaseClient,
  businessId: string
): Promise<PortalUpdatesDigest> {
  const { data } = await db
    .from("portal_updates")
    .select(PORTAL_UPDATES_DIGEST_COLUMNS)
    .eq("business_id", businessId)
    .order("created_at", { ascending: false })
    .limit(PORTAL_UPDATES_DIGEST_PAGE_SIZE);
  const rows = (Array.isArray(data) ? data : []) as Array<Record<string, unknown>>;
  const counts: PortalUpdatesCounts = {
    posted: rows.filter((r) => r.status === "posted").length,
    pending: rows.filter((r) => r.status === "pending" || r.status === "processing").length,
    skipped: rows.filter((r) => r.status === "skipped").length,
    failed: rows.filter((r) => r.status === "failed").length,
    dryRun: rows.filter((r) => r.status === "dry_run").length,
    superseded: rows.filter((r) => r.status === "superseded").length
  };
  return { counts, rows };
}
