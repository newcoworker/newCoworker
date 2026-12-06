/**
 * Per-business direct Meta (Facebook) Lead Ads connections
 * (`meta_connections`).
 *
 * Lifecycle: the OAuth callback stores a `pending` row holding the
 * long-lived USER token (encrypted); the owner then picks a Page on the
 * dashboard card, which stores the permanent PAGE token, subscribes the
 * Page to `leadgen`, flips the row to `active`, and clears the user token.
 * The webhook route resolves inbound leadgen events to a tenant via
 * `getActiveMetaConnectionByPageId`.
 *
 * Service-role only: RLS is on with no policies. Decrypted tokens never
 * leave server-side functions, the dashboard gets
 * `toPublicMetaConnection` (has_* flags, no ciphertext).
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  decryptIntegrationSecret,
  encryptIntegrationSecret
} from "@/lib/integrations/secrets";
import { clearedReauthFields, withReauthColumnDefaults } from "@/lib/connections/reauth-copy";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export type MetaConnectionStatus = "pending" | "active";

type StoredMetaConnectionRow = {
  id: string;
  business_id: string;
  status: MetaConnectionStatus;
  user_token_encrypted: string | null;
  page_id: string | null;
  page_name: string | null;
  page_token_encrypted: string | null;
  account_name: string | null;
  /**
   * App-scoped id (ASID) of the Facebook user who authorized this. The only
   * handle Meta's deauthorize / data-deletion callbacks carry, so it is what
   * they join on. Null on connections made before we captured it, and on any
   * the backfill could not reach.
   */
  meta_user_id: string | null;
  /**
   * When Meta first answered code 190 for this connection. Null while the
   * token is believed good. NOT the same as is_active, which is the owner's
   * own pause switch: this one means the credential died.
   */
  token_invalid_at: string | null;
  /**
   * Permanent auth rejection (Meta code 190). Distinct from is_active:
   * Disable is the owner's pause; needs_reauth is the product telling them
   * to reconnect. token_invalid_at still answers "since when".
   */
  needs_reauth: boolean;
  last_healthy_at: string | null;
  reauth_email_count: number;
  reauth_email_last_sent_at: string | null;
  /** IG professional account linked to the Page (null when none). */
  instagram_account_id: string | null;
  instagram_username: string | null;
  /**
   * Owner-facing label for this connected Page, shown next to the Page
   * name in the UI (PR 4). Null until the owner sets one. Added in the
   * multi-Meta-Page schema PR (PR 2 of 6).
   */
  label: string | null;
  /** Conversions API dataset (pixel) id, null until discoverable. */
  dataset_id: string | null;
  /** Per-tenant kill switch for the Conversion Leads feedback loop. */
  capi_enabled: boolean;
  /**
   * Owner switch for AI replies to Messenger and Instagram DMs. Distinct
   * from is_active, which pauses the whole connection. Default true.
   * WhatsApp does not read this column.
   */
  dm_auto_reply_enabled: boolean;
  is_active: boolean;
  created_at: string;
  updated_at: string;
};

/** Decrypted row, server-side use only (Graph API calls). */
export type MetaConnectionRow = Omit<
  StoredMetaConnectionRow,
  "user_token_encrypted" | "page_token_encrypted"
> & {
  userToken: string | null;
  pageToken: string | null;
};

/** Dashboard-facing shape: no token material at all. */
export type PublicMetaConnectionRow = Omit<
  StoredMetaConnectionRow,
  "user_token_encrypted" | "page_token_encrypted"
> & {
  has_page_token: boolean;
  /**
   * Meta is refusing this connection's token and the owner must reconnect.
   * Derived from needs_reauth (and the older token_invalid_at stamp) so the
   * card never has to know about either column. Kept separate from
   * is_active, which is the owner's own pause switch.
   */
  needs_reconnect: boolean;
};

const ALL_COLUMNS =
  "id,business_id,status,user_token_encrypted,page_id,page_name," +
  "page_token_encrypted,account_name,meta_user_id,token_invalid_at," +
  "needs_reauth,last_healthy_at,reauth_email_count,reauth_email_last_sent_at," +
  "instagram_account_id,instagram_username,label," +
  "dataset_id,capi_enabled,dm_auto_reply_enabled,is_active,created_at,updated_at";

function toDecryptedRow(row: StoredMetaConnectionRow): MetaConnectionRow {
  const {
    user_token_encrypted: userEncrypted,
    page_token_encrypted: pageEncrypted,
    ...rest
  } = row;
  return {
    ...rest,
    userToken: decryptIntegrationSecret(userEncrypted),
    pageToken: decryptIntegrationSecret(pageEncrypted)
  };
}

export function toPublicMetaConnection(
  row: StoredMetaConnectionRow
): PublicMetaConnectionRow {
  const hydrated = withReauthColumnDefaults(row as unknown as Record<string, unknown>);
  const stored = hydrated as unknown as StoredMetaConnectionRow;
  const { user_token_encrypted, page_token_encrypted, ...rest } = stored;
  void user_token_encrypted;
  return {
    ...rest,
    has_page_token: (page_token_encrypted ?? "").length > 0,
    needs_reconnect: stored.needs_reauth === true || Boolean(stored.token_invalid_at),
    // Missing column (a fixture, or a read from before the migration) stays
    // ON. Only an explicit false is off.
    dm_auto_reply_enabled: stored.dm_auto_reply_enabled !== false
  };
}

/**
 * The business's FIRST connection row (oldest created_at, then id): the
 * primary connection for legacy callers while a business has exactly one
 * row, and the row the business-keyed writers target once a business holds
 * several. Null when the business has no row. `label` names the caller in
 * the thrown error.
 */
async function readFirstConnectionRow(
  businessId: string,
  db: SupabaseClient,
  label: string
): Promise<{ id: string; status: MetaConnectionStatus } | null> {
  const { data, error } = await db
    .from("meta_connections")
    .select("id,status")
    .eq("business_id", businessId)
    .order("created_at", { ascending: true })
    .order("id", { ascending: true })
    .limit(1);
  if (error) throw new Error(`${label}: ${error.message}`);
  const row = (data ?? [])[0] as { id: string; status: MetaConnectionStatus } | undefined;
  return row ?? null;
}

/**
 * The business's connection with tokens decrypted, or null.
 *
 * Returns the FIRST row (oldest created_at, then id), never maybeSingle:
 * with two rows for a business maybeSingle would throw. "First" is the
 * primary connection for legacy callers.
 */
export async function getMetaConnection(
  businessId: string,
  client?: SupabaseClient
): Promise<MetaConnectionRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("meta_connections")
    .select(ALL_COLUMNS)
    .eq("business_id", businessId)
    .order("created_at", { ascending: true })
    .order("id", { ascending: true })
    .limit(1);
  if (error) throw new Error(`getMetaConnection: ${error.message}`);
  const row = (data ?? [])[0] as unknown as StoredMetaConnectionRow | undefined;
  if (!row) return null;
  return toDecryptedRow(row);
}

/**
 * Dashboard listing shape (no decrypt, masked). Null when not connected.
 *
 * Returns the FIRST row (oldest created_at, then id), never maybeSingle:
 * the primary connection for legacy callers.
 */
export async function getPublicMetaConnection(
  businessId: string,
  client?: SupabaseClient
): Promise<PublicMetaConnectionRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("meta_connections")
    .select(ALL_COLUMNS)
    .eq("business_id", businessId)
    .order("created_at", { ascending: true })
    .order("id", { ascending: true })
    .limit(1);
  if (error) throw new Error(`getPublicMetaConnection: ${error.message}`);
  const row = (data ?? [])[0] as unknown as StoredMetaConnectionRow | undefined;
  if (!row) return null;
  return toPublicMetaConnection(row);
}

/** Every connection row for a business, oldest first, tokens decrypted. */
export async function listMetaConnections(
  businessId: string,
  client?: SupabaseClient
): Promise<MetaConnectionRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("meta_connections")
    .select(ALL_COLUMNS)
    .eq("business_id", businessId)
    .order("created_at", { ascending: true })
    .order("id", { ascending: true });
  if (error) throw new Error(`listMetaConnections: ${error.message}`);
  return ((data ?? []) as unknown as StoredMetaConnectionRow[]).map(toDecryptedRow);
}

/** Every connection row for a business, oldest first, dashboard-masked. */
export async function listPublicMetaConnections(
  businessId: string,
  client?: SupabaseClient
): Promise<PublicMetaConnectionRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("meta_connections")
    .select(ALL_COLUMNS)
    .eq("business_id", businessId)
    .order("created_at", { ascending: true })
    .order("id", { ascending: true });
  if (error) throw new Error(`listPublicMetaConnections: ${error.message}`);
  return ((data ?? []) as unknown as StoredMetaConnectionRow[]).map(toPublicMetaConnection);
}

/** One connection row by id, tokens decrypted, or null. */
export async function getMetaConnectionById(
  connectionId: string,
  client?: SupabaseClient
): Promise<MetaConnectionRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("meta_connections")
    .select(ALL_COLUMNS)
    .eq("id", connectionId)
    .maybeSingle();
  if (error) throw new Error(`getMetaConnectionById: ${error.message}`);
  if (!data) return null;
  return toDecryptedRow(data as unknown as StoredMetaConnectionRow);
}

/** One connection row by id, dashboard-masked, or null. */
export async function getPublicMetaConnectionById(
  connectionId: string,
  client?: SupabaseClient
): Promise<PublicMetaConnectionRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("meta_connections")
    .select(ALL_COLUMNS)
    .eq("id", connectionId)
    .maybeSingle();
  if (error) throw new Error(`getPublicMetaConnectionById: ${error.message}`);
  if (!data) return null;
  return toPublicMetaConnection(data as unknown as StoredMetaConnectionRow);
}

/**
 * Webhook routing: the ACTIVE connection holding this Page, with the page
 * token decrypted. Enforced unique by `uq_meta_connections_page`.
 */
export async function getActiveMetaConnectionByPageId(
  pageId: string,
  client?: SupabaseClient
): Promise<MetaConnectionRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("meta_connections")
    .select(ALL_COLUMNS)
    .eq("page_id", pageId)
    .eq("status", "active")
    .eq("is_active", true)
    .eq("needs_reauth", false)
    .maybeSingle();
  if (error) throw new Error(`getActiveMetaConnectionByPageId: ${error.message}`);
  if (!data) return null;
  return toDecryptedRow(data as unknown as StoredMetaConnectionRow);
}

/**
 * The connection that holds this Page, including ones that need reconnect,
 * are paused, or are mid-OAuth. Leadgen receipts must not use the active-only
 * lookup: a needs_reauth row is exactly the case we have to keep, not drop.
 * Messaging still uses getActiveMetaConnectionByPageId.
 */
export async function getMetaConnectionByPageId(
  pageId: string,
  client?: SupabaseClient
): Promise<MetaConnectionRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("meta_connections")
    .select(ALL_COLUMNS)
    .eq("page_id", pageId)
    .maybeSingle();
  if (error) throw new Error(`getMetaConnectionByPageId: ${error.message}`);
  if (!data) return null;
  return toDecryptedRow(data as unknown as StoredMetaConnectionRow);
}

/**
 * Webhook routing for `object: "instagram"` entries: the ACTIVE connection
 * whose linked IG professional account matches, with the page token
 * decrypted (IG DMs send through the same page-token edge). Enforced
 * unique by `uq_meta_connections_instagram`.
 */
export async function getActiveMetaConnectionByInstagramId(
  instagramAccountId: string,
  client?: SupabaseClient
): Promise<MetaConnectionRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("meta_connections")
    .select(ALL_COLUMNS)
    .eq("instagram_account_id", instagramAccountId)
    .eq("status", "active")
    .eq("is_active", true)
    .eq("needs_reauth", false)
    .maybeSingle();
  if (error) throw new Error(`getActiveMetaConnectionByInstagramId: ${error.message}`);
  if (!data) return null;
  return toDecryptedRow(data as unknown as StoredMetaConnectionRow);
}

/**
 * The connection that holds this IG professional account, including ones
 * that need reconnect, are paused, or are mid-OAuth. Comment replies must
 * not use the active-only lookup: a paused row is exactly the case the
 * reply route has to report as inactive, not as a missing Page.
 */
export async function getMetaConnectionByInstagramId(
  instagramAccountId: string,
  client?: SupabaseClient
): Promise<MetaConnectionRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("meta_connections")
    .select(ALL_COLUMNS)
    .eq("instagram_account_id", instagramAccountId)
    .maybeSingle();
  if (error) throw new Error(`getMetaConnectionByInstagramId: ${error.message}`);
  if (!data) return null;
  return toDecryptedRow(data as unknown as StoredMetaConnectionRow);
}

/**
 * Whoever holds this Page's unique claim (`uq_meta_connections_page`),
 * ACTIVE or PAUSED. Distinct from getActiveMetaConnectionByPageId: paused
 * rows keep both the claim and the Meta subscription, so unsubscribe
 * decisions must consult THIS, never the active-only lookup.
 *
 * Returns the holding row's id alongside its business so the route can
 * tell "this row already holds the Page" (a reconnect re-picking the same
 * Page) apart from "another row holds it" (refuse the pick, and never
 * unsubscribe on its behalf).
 */
export async function getMetaPageClaim(
  pageId: string,
  client?: SupabaseClient
): Promise<{ id: string; business_id: string } | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("meta_connections")
    .select("id,business_id")
    .eq("page_id", pageId)
    .maybeSingle();
  if (error) throw new Error(`getMetaPageClaim: ${error.message}`);
  return (data as { id: string; business_id: string } | null) ?? null;
}

export class MetaConnectionValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MetaConnectionValidationError";
  }
}

/**
 * OAuth callback landing: create (or reset) the business's connection as
 * `pending` with a fresh long-lived user token. Reconnecting restarts the
 * picker (tokens cleared, status pending), but the previously connected
 * Page's identity + discovered dataset are KEPT as last-known values: if
 * the owner re-picks the same Page and dataset discovery hiccups, the
 * activation reuses the stored dataset instead of silently losing the
 * Conversion Leads feedback loop. Picking a different Page overwrites all
 * of it.
 */
export async function savePendingMetaConnection(
  input: {
    businessId: string;
    userToken: string;
    accountName: string | null;
    /** ASID from /me; see meta_user_id on the row type. */
    metaUserId?: string | null;
    /** Target this row instead of the business's first one. */
    connectionId?: string;
  },
  client?: SupabaseClient
): Promise<PublicMetaConnectionRow> {
  const token = input.userToken.trim();
  if (token.length === 0 || token.length > 4096) {
    throw new MetaConnectionValidationError("User token must be 1-4096 characters");
  }

  const db = client ?? (await createSupabaseServiceClient());

  const fields = {
    status: "pending" as const,
    user_token_encrypted: encryptIntegrationSecret(token),
    // page_id / page_name / dataset_id deliberately NOT cleared (see above);
    // the page token always is, a pending row must never be able to send.
    page_token_encrypted: null,
    account_name: input.accountName,
    // A fresh OAuth grant is exactly the fix for a dead token, so clear the
    // flag here rather than making the owner wait for the next success.
    token_invalid_at: null,
    // Only ever overwrite with a real value: a reconnect whose /me lookup
    // failed must not erase the id the callbacks depend on.
    ...(input.metaUserId ? { meta_user_id: input.metaUserId } : {}),
    instagram_account_id: null,
    instagram_username: null,
    is_active: true,
    ...clearedReauthFields(new Date().toISOString())
  };

  if (input.connectionId) {
    // The caller named the row: reset it, scoped to this business so a
    // connectionId from another tenant matches nothing and fails instead
    // of resetting a row that is not theirs.
    const { data, error } = await db
      .from("meta_connections")
      .update({ ...fields, updated_at: new Date().toISOString() })
      .eq("id", input.connectionId)
      .eq("business_id", input.businessId)
      .select(ALL_COLUMNS)
      .single();
    if (error) throw new Error(`savePendingMetaConnection: ${error.message}`);
    return toPublicMetaConnection(data as unknown as StoredMetaConnectionRow);
  }

  const existing = await readFirstConnectionRow(
    input.businessId,
    db,
    "savePendingMetaConnection"
  );

  if (!existing) {
    const { data, error } = await db
      .from("meta_connections")
      .insert({ business_id: input.businessId, ...fields })
      .select(ALL_COLUMNS)
      .single();
    if (error) throw new Error(`savePendingMetaConnection: ${error.message}`);
    return toPublicMetaConnection(data as unknown as StoredMetaConnectionRow);
  }

  // The reset targets the business's FIRST row by id, never every row the
  // business holds: a second row must keep its own tokens. The business_id
  // filter belongs to the first-row read, not the update.
  const { data, error } = await db
    .from("meta_connections")
    .update({ ...fields, updated_at: new Date().toISOString() })
    .eq("id", existing.id)
    .select(ALL_COLUMNS)
    .single();
  if (error) throw new Error(`savePendingMetaConnection: ${error.message}`);
  return toPublicMetaConnection(data as unknown as StoredMetaConnectionRow);
}

/**
 * "Add another Page" landing: insert a FRESH pending row holding the new
 * long-lived user token. It never touches any existing row: each row keeps
 * its own Facebook login, and the new login gets its own row to pick a
 * Page from. The partial unique index allows only one unfinished pending
 * add per business, so a 23505 means the owner must finish picking the
 * first Page before adding another.
 */
export async function insertPendingMetaConnection(
  input: {
    businessId: string;
    userToken: string;
    accountName: string | null;
    /** ASID from /me; see meta_user_id on the row type. */
    metaUserId?: string | null;
  },
  client?: SupabaseClient
): Promise<PublicMetaConnectionRow> {
  const db = client ?? (await createSupabaseServiceClient());

  const fields = {
    status: "pending" as const,
    user_token_encrypted: encryptIntegrationSecret(input.userToken.trim()),
    // A fresh row has no Page yet, and a pending row must never be able
    // to send, so the page token is always null.
    page_token_encrypted: null,
    account_name: input.accountName,
    // Only ever write a real value: a login whose /me lookup failed must
    // not store a null that overwrites nothing anyway (fresh row), but
    // keeping the field out entirely keeps the insert honest about it.
    ...(input.metaUserId ? { meta_user_id: input.metaUserId } : {}),
    instagram_account_id: null,
    instagram_username: null,
    is_active: true,
    ...clearedReauthFields(new Date().toISOString())
  };

  const { data, error } = await db
    .from("meta_connections")
    .insert({ business_id: input.businessId, ...fields })
    .select(ALL_COLUMNS)
    .single();
  if (error) {
    if (error.code === "23505") {
      throw new MetaConnectionValidationError(
        "Another Facebook add is still unfinished for this business. Finish picking its Page first, then add another."
      );
    }
    throw new Error(`insertPendingMetaConnection: ${error.message}`);
  }
  return toPublicMetaConnection(data as unknown as StoredMetaConnectionRow);
}

/**
 * Page picked + leadgen subscribed: store the permanent page token, flip to
 * `active`, and drop the user token (no longer needed; least privilege).
 *
 * Guarded on `status = 'pending'` so concurrent picks can't both win: the
 * second update matches zero rows and fails, and its caller rolls back its
 * own Meta subscription, no orphaned subscription without a routing row.
 */
export async function activateMetaConnection(
  input: {
    businessId: string;
    pageId: string;
    pageName: string | null;
    pageToken: string;
    /** Linked IG professional account, when the Page has one. */
    instagramAccountId?: string | null;
    instagramUsername?: string | null;
    /** Conversions API dataset id, when discoverable (post-App-Review). */
    datasetId?: string | null;
    /** Target this row instead of the business's first one. */
    connectionId?: string;
  },
  client?: SupabaseClient
): Promise<PublicMetaConnectionRow> {
  const token = input.pageToken.trim();
  if (token.length === 0 || token.length > 4096) {
    throw new MetaConnectionValidationError("Page token must be 1-4096 characters");
  }

  const db = client ?? (await createSupabaseServiceClient());
  const patch = {
    status: "active" as const,
    user_token_encrypted: null,
    page_id: input.pageId,
    page_name: input.pageName,
    page_token_encrypted: encryptIntegrationSecret(token),
    instagram_account_id: input.instagramAccountId ?? null,
    instagram_username: input.instagramUsername ?? null,
    dataset_id: input.datasetId ?? null,
    token_invalid_at: null,
    ...clearedReauthFields(new Date().toISOString()),
    is_active: true,
    updated_at: new Date().toISOString()
  };

  if (input.connectionId) {
    // The caller named the row: still guarded on pending, and scoped to
    // this business so a connectionId from another tenant matches nothing.
    const { data, error } = await db
      .from("meta_connections")
      .update(patch)
      .eq("business_id", input.businessId)
      .eq("id", input.connectionId)
      .eq("status", "pending")
      .select(ALL_COLUMNS)
      .single();
    if (error) throw new Error(`activateMetaConnection: ${error.message}`);
    return toPublicMetaConnection(data as unknown as StoredMetaConnectionRow);
  }

  // The activation targets the business's FIRST row by id. The business_id
  // filter belongs to the first-row read, not the update.
  const first = await readFirstConnectionRow(
    input.businessId,
    db,
    "activateMetaConnection"
  );
  if (!first) {
    throw new Error("activateMetaConnection: no Meta connection row for this business");
  }
  const { data, error } = await db
    .from("meta_connections")
    .update(patch)
    .eq("id", first.id)
    .eq("status", "pending")
    .select(ALL_COLUMNS)
    .single();
  if (error) throw new Error(`activateMetaConnection: ${error.message}`);
  return toPublicMetaConnection(data as unknown as StoredMetaConnectionRow);
}

/**
 * Set (or clear) the tenant's Conversions API dataset id, the owner-entered
 * value from /dashboard/integrations/meta. Meta's platform flow has the
 * ADVERTISER create the CRM dataset in Events Manager and hand it over;
 * nothing derives it, so this is a plain edit and an owner may correct a
 * typo by saving again. Scoped to an ACTIVE connection: a pending row has
 * no Page yet, so it has nothing to attach a dataset to.
 *
 * Returns the updated public row, or null when no ACTIVE row matched
 * (disconnected or still pending between the read and the write), callers
 * surface that instead of reporting a save that never landed.
 */
export async function setMetaConnectionDataset(
  businessId: string,
  datasetId: string | null,
  client?: SupabaseClient
): Promise<PublicMetaConnectionRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  // Delegates to the first row by id, still guarded on active.
  const first = await readFirstConnectionRow(businessId, db, "setMetaConnectionDataset");
  if (!first || first.status !== "active") return null;
  return setMetaConnectionDatasetById(first.id, datasetId, db);
}

/** Set (or clear) the Conversions API dataset id on one named row. */
export async function setMetaConnectionDatasetById(
  connectionId: string,
  datasetId: string | null,
  client?: SupabaseClient
): Promise<PublicMetaConnectionRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("meta_connections")
    .update({ dataset_id: datasetId, updated_at: new Date().toISOString() })
    .eq("id", connectionId)
    .eq("status", "active")
    .select(ALL_COLUMNS)
    .maybeSingle();
  if (error) throw new Error(`setMetaConnectionDatasetById: ${error.message}`);
  return data ? toPublicMetaConnection(data as unknown as StoredMetaConnectionRow) : null;
}

/**
 * Every connection a given Facebook user authorized. Plural on purpose: one
 * person can connect several businesses, and a deauthorization or deletion
 * request from them must reach all of them, not the first one found.
 */
export async function listMetaConnectionsByMetaUserId(
  metaUserId: string,
  client?: SupabaseClient
): Promise<PublicMetaConnectionRow[]> {
  const id = metaUserId.trim();
  // An empty id would match every row whose column is null. Refuse rather
  // than sever the whole fleet.
  if (!id) return [];
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("meta_connections")
    .select(ALL_COLUMNS)
    .eq("meta_user_id", id)
    .limit(200);
  if (error) throw new Error(`listMetaConnectionsByMetaUserId: ${error.message}`);
  return ((data ?? []) as unknown as StoredMetaConnectionRow[]).map(toPublicMetaConnection);
}

/**
 * Delete one connection outright: both tokens, the account name, and every
 * Page and Instagram identifier Facebook gave us go with the row.
 *
 * DELETED, not blanked. A blanked row keeps `status: "pending"`, and the
 * integrations card reads any pending row as an in-progress Page pick: it
 * would show "Almost there", try to list Pages with no user token, and land
 * the owner on "No Pages found" (Bugbot, PR #1443). Removing the row shows
 * the honest "not connected" state instead, and it is what actually
 * happened: the person revoked the app.
 *
 * Nothing is lost by deleting. The audit trail lives outside this table, in
 * meta_data_deletion_requests (which records the app-scoped id and how many
 * connections were cleared) and in a per-business system log line. For a
 * data-deletion request in particular, keeping a row that still identifies
 * the requester would be the wrong instinct.
 *
 * SCOPE, deliberately narrow: this erases what FACEBOOK gave us about the
 * person who authorized the app. It does NOT touch the tenant's contacts,
 * leads, or conversations: those are the business's own records about its own
 * customers, kept on a different legal basis, and wiping a company's CRM
 * because an administrator removed a Facebook app would be both wrong and
 * unrecoverable.
 */
export async function deleteMetaConnectionById(
  connectionId: string,
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("meta_connections")
    .delete()
    .eq("id", connectionId)
    // A delete matching zero rows returns no error in PostgREST, so select
    // and check rather than assume it landed.
    .select("id");
  if (error) throw new Error(`deleteMetaConnectionById: ${error.message}`);
  return Array.isArray(data) && data.length > 0;
}

/** Record the ASID on a connection that predates us capturing it. */
export async function setMetaConnectionUserId(
  connectionId: string,
  metaUserId: string,
  client?: SupabaseClient
): Promise<boolean> {
  const id = metaUserId.trim();
  if (!id) return false;
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("meta_connections")
    .update({ meta_user_id: id, updated_at: new Date().toISOString() })
    .eq("id", connectionId)
    .select("id");
  if (error) throw new Error(`setMetaConnectionUserId: ${error.message}`);
  return Array.isArray(data) && data.length > 0;
}

/**
 * Flag or clear a connection's dead-token state.
 *
 * Idempotent on the way IN: the first 190 stamps the time and later ones
 * leave it, so `token_invalid_at` answers "since when", which is what the
 * owner alert's once-a-day guard and the card's copy both want. Returns
 * whether this call was the one that flipped it, so only the first failure
 * escalates to the owner.
 */
export async function setMetaTokenInvalid(
  businessId: string,
  invalid: boolean,
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  // Delegates to the first row by id.
  const first = await readFirstConnectionRow(businessId, db, "setMetaTokenInvalid");
  if (!first) return false;
  return setMetaTokenInvalidById(first.id, invalid, db);
}

/**
 * Flag or clear one named connection's dead-token state. Same idempotent
 * rules as setMetaTokenInvalid: stamping only lands on a connection that
 * is not already flagged, clearing is unconditional.
 */
export async function setMetaTokenInvalidById(
  connectionId: string,
  invalid: boolean,
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const query = db
    .from("meta_connections")
    .update({
      token_invalid_at: invalid ? new Date().toISOString() : null,
      updated_at: new Date().toISOString()
    })
    .eq("id", connectionId);
  // Only stamp a connection that is not already flagged, so a fleet of
  // failing calls cannot keep moving the timestamp forward and re-arming
  // the alert. Clearing is unconditional.
  const { data, error } = await (invalid ? query.is("token_invalid_at", null) : query).select("id");
  if (error) throw new Error(`setMetaTokenInvalidById: ${error.message}`);
  return Array.isArray(data) && data.length > 0;
}

/**
 * Turn AI replies to Messenger and Instagram DMs on or off without
 * disconnecting the Page. Scoped to the business's one connection row.
 * A missing row throws (the route 404s first); the write selects the row
 * back so a zero-row update cannot report success.
 */
export async function setMetaConnectionDmAutoReply(
  businessId: string,
  enabled: boolean,
  client?: SupabaseClient
): Promise<PublicMetaConnectionRow> {
  const db = client ?? (await createSupabaseServiceClient());
  // Delegates to the first row by id.
  const first = await readFirstConnectionRow(
    businessId,
    db,
    "setMetaConnectionDmAutoReply"
  );
  if (!first) {
    throw new Error("setMetaConnectionDmAutoReply: no Meta connection row for this business");
  }
  return setMetaConnectionDmAutoReplyById(first.id, enabled, db);
}

/** Turn AI replies to Messenger and Instagram DMs on or off on one named row. */
export async function setMetaConnectionDmAutoReplyById(
  connectionId: string,
  enabled: boolean,
  client?: SupabaseClient
): Promise<PublicMetaConnectionRow> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("meta_connections")
    .update({ dm_auto_reply_enabled: enabled, updated_at: new Date().toISOString() })
    .eq("id", connectionId)
    .select(ALL_COLUMNS)
    .single();
  if (error) throw new Error(`setMetaConnectionDmAutoReplyById: ${error.message}`);
  return toPublicMetaConnection(data as unknown as StoredMetaConnectionRow);
}

/** Soft-disable / re-enable (webhook deliveries refuse while inactive). */
export async function setMetaConnectionActive(
  businessId: string,
  isActive: boolean,
  client?: SupabaseClient
): Promise<PublicMetaConnectionRow> {
  const db = client ?? (await createSupabaseServiceClient());
  // Delegates to the first row by id.
  const first = await readFirstConnectionRow(businessId, db, "setMetaConnectionActive");
  if (!first) {
    throw new Error("setMetaConnectionActive: no Meta connection row for this business");
  }
  return setMetaConnectionActiveById(first.id, isActive, db);
}

/** Soft-disable / re-enable one named row. */
export async function setMetaConnectionActiveById(
  connectionId: string,
  isActive: boolean,
  client?: SupabaseClient
): Promise<PublicMetaConnectionRow> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("meta_connections")
    .update({ is_active: isActive, updated_at: new Date().toISOString() })
    .eq("id", connectionId)
    .select(ALL_COLUMNS)
    .single();
  if (error) throw new Error(`setMetaConnectionActiveById: ${error.message}`);
  return toPublicMetaConnection(data as unknown as StoredMetaConnectionRow);
}

/**
 * Set (or clear) the owner-facing label on the business's connection.
 * An empty or whitespace-only label stores null, the same "no label yet"
 * state a row has before the owner sets one. Delegates to the first row
 * by id, like the other business-keyed writers.
 */
export async function setMetaConnectionLabel(
  businessId: string,
  label: string | null,
  client?: SupabaseClient
): Promise<PublicMetaConnectionRow> {
  const db = client ?? (await createSupabaseServiceClient());
  const first = await readFirstConnectionRow(businessId, db, "setMetaConnectionLabel");
  if (!first) {
    throw new Error("setMetaConnectionLabel: no Meta connection row for this business");
  }
  return setMetaConnectionLabelById(first.id, label, db);
}

/**
 * Set (or clear) the owner-facing label on one named row. A blank label
 * stores null. The route resolves the row first, so a connectionId from
 * another business never reaches this write.
 */
export async function setMetaConnectionLabelById(
  connectionId: string,
  label: string | null,
  client?: SupabaseClient
): Promise<PublicMetaConnectionRow> {
  const db = client ?? (await createSupabaseServiceClient());
  const trimmed = (label ?? "").trim();
  const { data, error } = await db
    .from("meta_connections")
    .update({ label: trimmed === "" ? null : trimmed, updated_at: new Date().toISOString() })
    .eq("id", connectionId)
    .select(ALL_COLUMNS)
    .single();
  if (error) throw new Error(`setMetaConnectionLabelById: ${error.message}`);
  return toPublicMetaConnection(data as unknown as StoredMetaConnectionRow);
}

export async function deleteMetaConnection(
  businessId: string,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  // Delegates to the first row by id, the same way the other business-keyed
  // writers do. A bare business_id delete erases every row the business
  // holds, while the route only unsubscribes the first row's Page: the
  // other Pages would stay subscribed after their rows are gone (Bugbot
  // Y52o). No row is the same as today's zero-row delete: no error.
  const first = await readFirstConnectionRow(businessId, db, "deleteMetaConnection");
  if (!first) return;
  await deleteMetaConnectionById(first.id, db);
}
