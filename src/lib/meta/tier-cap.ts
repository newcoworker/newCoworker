/**
 * Multi-Meta-Page tier cap (PR 3 of 6).
 *
 * Scope is Pages from different Facebook logins/Portfolios: each
 * meta_connections row keeps its own login, and "Add another Page" always
 * starts a fresh login. Starter/Standard businesses hold 1 Page, Enterprise
 * holds 10. A downgrade from Enterprise pauses the extra Pages, never
 * deletes them: a paused Page still counts as connected (it still holds
 * its Page claim), just not as live.
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export const MAX_META_CONNECTIONS_ENTERPRISE = 10;

/** Enterprise holds 10 Pages; every other tier (incl. unknown) holds 1. */
export function metaPageCapForTier(tier: string | null | undefined): number {
  return tier === "enterprise" ? MAX_META_CONNECTIONS_ENTERPRISE : 1;
}

export type MetaConnectionCapRow = {
  id: string;
  status: string;
  is_active: boolean;
  page_id: string | null;
  created_at: string;
};

/** A row counts as connected once it holds a Page, paused or not. */
function hasPage(row: MetaConnectionCapRow): boolean {
  return row.page_id !== null && row.page_id !== "";
}

/** Live means active, unpaused, and holding a Page. */
function isLive(row: MetaConnectionCapRow): boolean {
  return row.status === "active" && row.is_active === true && hasPage(row);
}

/** Rows with a Page id. Paused connected Pages count. */
export function countConnectedMetaPages(rows: MetaConnectionCapRow[]): number {
  return rows.filter(hasPage).length;
}

/** Rows that are active, unpaused, and holding a Page. */
export function countLiveMetaPages(rows: MetaConnectionCapRow[]): number {
  return rows.filter(isLive).length;
}

/** True when the business has a free connected-Page slot for its tier. */
export function metaAddAllowed(
  tier: string | null | undefined,
  rows: MetaConnectionCapRow[]
): boolean {
  return countConnectedMetaPages(rows) < metaPageCapForTier(tier);
}

/**
 * True when unpausing this connection stays within the tier cap. A
 * missing target is refused; a target that is already live is a no-op
 * unpause, so it is allowed; otherwise the live count plus this row's
 * Page (when it holds one) must fit under the cap.
 */
export function metaUnpauseAllowed(
  tier: string | null | undefined,
  rows: MetaConnectionCapRow[],
  connectionId: string
): boolean {
  const target = rows.find((r) => r.id === connectionId);
  if (!target) return false;
  if (isLive(target)) return true;
  return countLiveMetaPages(rows) + (hasPage(target) ? 1 : 0) <= metaPageCapForTier(tier);
}

export type MetaPageCapState = {
  tier: string | null;
  cap: number;
  connectedCount: number;
  liveCount: number;
  rows: MetaConnectionCapRow[];
};

/** The business's tier, cap, and connection rows (oldest first). */
export async function getMetaPageCapState(
  businessId: string,
  client?: SupabaseClient
): Promise<MetaPageCapState> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data: biz, error: bizError } = await db
    .from("businesses")
    .select("tier")
    .eq("id", businessId)
    .maybeSingle();
  if (bizError) throw new Error(`getMetaPageCapState: ${bizError.message}`);
  const tier = (biz as { tier?: string } | null)?.tier ?? null;
  const { data, error } = await db
    .from("meta_connections")
    .select("id,status,is_active,page_id,created_at")
    .eq("business_id", businessId)
    .order("created_at", { ascending: true })
    .order("id", { ascending: true });
  if (error) throw new Error(`getMetaPageCapState: ${error.message}`);
  const rows = (data ?? []) as MetaConnectionCapRow[];
  return {
    tier,
    cap: metaPageCapForTier(tier),
    connectedCount: countConnectedMetaPages(rows),
    liveCount: countLiveMetaPages(rows),
    rows
  };
}

/**
 * Downgrade guard: pause every live Page after the oldest one. Never
 * deletes anything, leaves already-paused and pending rows alone, and
 * never auto-unpauses (this helper only pauses). Every extra live row
 * is attempted even when an earlier update fails; the failures come
 * back in failedIds so the caller can log them and retry on a later
 * tick. Only the initial read still throws (nothing to attempt).
 */
export async function pauseExtraMetaConnectionsOnDowngrade(
  businessId: string,
  client?: SupabaseClient
): Promise<{ pausedIds: string[]; failedIds: string[] }> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("meta_connections")
    .select("id,status,is_active,page_id,created_at")
    .eq("business_id", businessId)
    .order("created_at", { ascending: true })
    .order("id", { ascending: true });
  if (error) throw new Error(`pauseExtraMetaConnectionsOnDowngrade: ${error.message}`);
  const rows = (data ?? []) as MetaConnectionCapRow[];
  const live = rows.filter(isLive);
  if (live.length <= 1) return { pausedIds: [], failedIds: [] };
  const pausedIds: string[] = [];
  const failedIds: string[] = [];
  for (const row of live.slice(1)) {
    const { error: updateError } = await db
      .from("meta_connections")
      .update({ is_active: false, updated_at: new Date().toISOString() })
      .eq("id", row.id)
      .select("id");
    if (updateError) {
      failedIds.push(row.id);
      continue;
    }
    pausedIds.push(row.id);
  }
  return { pausedIds, failedIds };
}
