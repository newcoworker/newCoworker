/**
 * Durable inbox for verified Meta leadgen webhooks (`meta_leadgen_inbox`).
 *
 * Service-role only: RLS is on with no policies. The webhook inserts one
 * row per leadgen_id before it talks to Graph. The drain claims due rows.
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

type MetaLeadgenInboxStatus =
  | "pending"
  | "processing"
  | "awaiting_reauth"
  | "processed"
  | "failed";

export type MetaLeadgenInboxRow = {
  id: string;
  leadgen_id: string;
  page_id: string;
  form_id: string | null;
  business_id: string | null;
  received_at: string;
  status: MetaLeadgenInboxStatus;
  attempts: number;
  last_error: string | null;
  next_attempt_at: string;
  claimed_at: string | null;
  processed_at: string | null;
};

const COLUMNS =
  "id,leadgen_id,page_id,form_id,business_id,received_at,status,attempts," +
  "last_error,next_attempt_at,claimed_at,processed_at";

const PG_UNIQUE_VIOLATION = "23505";

async function resolveDb(client?: SupabaseClient): Promise<SupabaseClient> {
  return client ?? (await createSupabaseServiceClient());
}

type MetaLeadgenReceipt =
  | { ok: true; row: MetaLeadgenInboxRow; inserted: boolean }
  | { ok: false; error: string };

/**
 * Insert the leadgen receipt. A concurrent redelivery hits the unique
 * leadgen_id and gets the existing row back instead of a second one.
 * A database error returns ok: false so the webhook can answer 5xx and
 * Meta will redeliver. This function does not throw for a failed write.
 */
export async function insertMetaLeadgenReceipt(
  input: { leadgenId: string; pageId: string; formId: string | null },
  client?: SupabaseClient
): Promise<MetaLeadgenReceipt> {
  const db = await resolveDb(client);
  const now = new Date().toISOString();
  const { data, error } = await db
    .from("meta_leadgen_inbox")
    .insert({
      leadgen_id: input.leadgenId,
      page_id: input.pageId,
      form_id: input.formId,
      status: "pending",
      attempts: 0,
      next_attempt_at: now,
      received_at: now
    })
    .select(COLUMNS)
    .maybeSingle();
  if (!error) {
    if (!data) return { ok: false, error: "insert returned no row" };
    return { ok: true, row: data as unknown as MetaLeadgenInboxRow, inserted: true };
  }
  if ((error as { code?: string }).code !== PG_UNIQUE_VIOLATION) {
    return { ok: false, error: error.message };
  }
  const { data: existing, error: readError } = await db
    .from("meta_leadgen_inbox")
    .select(COLUMNS)
    .eq("leadgen_id", input.leadgenId)
    .maybeSingle();
  if (readError) return { ok: false, error: readError.message };
  if (!existing) return { ok: false, error: "duplicate leadgen_id had no row" };
  return { ok: true, row: existing as unknown as MetaLeadgenInboxRow, inserted: false };
}

/**
 * One receipt by leadgen_id, or null when no webhook receipt exists for
 * it. Throws on a database error. The CAPI drain uses this to find the
 * Page a lead came from (PR 6 per-Page dataset).
 */
export async function getMetaLeadgenInboxRowByLeadgenId(
  leadgenId: string,
  client?: SupabaseClient
): Promise<MetaLeadgenInboxRow | null> {
  const db = await resolveDb(client);
  const { data, error } = await db
    .from("meta_leadgen_inbox")
    .select(COLUMNS)
    .eq("leadgen_id", leadgenId)
    .maybeSingle();
  if (error) throw new Error(`getMetaLeadgenInboxRowByLeadgenId: ${error.message}`);
  return (data as unknown as MetaLeadgenInboxRow | null) ?? null;
}

/**
 * Flip one due row to processing. Returns null when the row was no longer
 * pending or awaiting_reauth (another worker claimed it, or it finished).
 * Throws on a database error so the caller can leave the row for the drain.
 */
export async function claimMetaLeadgenInboxRow(
  id: string,
  client?: SupabaseClient
): Promise<MetaLeadgenInboxRow | null> {
  const db = await resolveDb(client);
  const { data, error } = await db
    .from("meta_leadgen_inbox")
    .update({ status: "processing", claimed_at: new Date().toISOString() })
    .eq("id", id)
    .in("status", ["pending", "awaiting_reauth"])
    .select(COLUMNS)
    .maybeSingle();
  if (error) throw new Error(`claimMetaLeadgenInboxRow: ${error.message}`);
  return (data as unknown as MetaLeadgenInboxRow | null) ?? null;
}

export async function updateMetaLeadgenInboxRow(
  id: string,
  fields: Record<string, unknown>,
  client?: SupabaseClient
): Promise<void> {
  const db = await resolveDb(client);
  const { error } = await db.from("meta_leadgen_inbox").update(fields).eq("id", id);
  if (error) throw new Error(`updateMetaLeadgenInboxRow: ${error.message}`);
}

/** Due rows, oldest first. Throws on a database error. */
export async function listDueMetaLeadgenInbox(
  limit: number,
  client?: SupabaseClient
): Promise<MetaLeadgenInboxRow[]> {
  const db = await resolveDb(client);
  const { data, error } = await db
    .from("meta_leadgen_inbox")
    .select(COLUMNS)
    .in("status", ["pending", "awaiting_reauth"])
    .lte("next_attempt_at", new Date().toISOString())
    .order("next_attempt_at", { ascending: true })
    .limit(limit);
  if (error) throw new Error(`listDueMetaLeadgenInbox: ${error.message}`);
  return (data as unknown as MetaLeadgenInboxRow[] | null) ?? [];
}

/**
 * Return crashed in-flight claims to pending. Throws on a database error.
 * The caller logs and continues: a missed reclaim only delays those rows.
 */
export async function reclaimStaleMetaLeadgenClaims(
  staleBeforeIso: string,
  client?: SupabaseClient
): Promise<void> {
  const db = await resolveDb(client);
  const { error } = await db
    .from("meta_leadgen_inbox")
    .update({ status: "pending", claimed_at: null })
    .eq("status", "processing")
    .lt("claimed_at", staleBeforeIso);
  if (error) throw new Error(`reclaimStaleMetaLeadgenClaims: ${error.message}`);
}
