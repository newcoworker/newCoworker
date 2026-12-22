/**
 * Per-business Square OAuth tokens (`square_connections`).
 *
 * Service-role only. Decrypted tokens never leave a server function. The
 * dashboard gets `toPublicSquareConnection` (a has_tokens flag, no ciphertext).
 * A wiped pair (Square-side revoke) keeps the row so the card can say
 * reconnect, and there is nothing left to decrypt.
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  decryptIntegrationSecret,
  encryptIntegrationSecret
} from "@/lib/integrations/secrets";
import type { SquareEnvironment } from "@/lib/square/config";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

type StoredSquareConnectionRow = {
  id: string;
  business_id: string;
  merchant_id: string;
  merchant_name: string | null;
  location_id: string | null;
  location_name: string | null;
  currency: string;
  access_token_encrypted: string;
  refresh_token_encrypted: string;
  token_expires_at: string | null;
  scopes: string | null;
  environment: SquareEnvironment;
  is_active: boolean;
  needs_reauth: boolean;
  payments_synced_at: string | null;
  payments_sync_cursor: string | null;
  payments_sync_error: string | null;
  created_at: string;
  updated_at: string;
};

export type SquareConnectionRow = Omit<
  StoredSquareConnectionRow,
  "access_token_encrypted" | "refresh_token_encrypted" | "location_id"
> & {
  accessToken: string;
  refreshToken: string;
  locationId: string;
};

export type PublicSquareConnectionRow = Omit<
  StoredSquareConnectionRow,
  "access_token_encrypted" | "refresh_token_encrypted"
> & { has_tokens: boolean };

const ALL_COLUMNS =
  "id,business_id,merchant_id,merchant_name,location_id,location_name,currency," +
  "access_token_encrypted,refresh_token_encrypted,token_expires_at,scopes,environment," +
  "is_active,needs_reauth,payments_synced_at,payments_sync_cursor,payments_sync_error," +
  "created_at,updated_at";

function toDecryptedRow(row: StoredSquareConnectionRow): SquareConnectionRow {
  const { access_token_encrypted: encAccess, refresh_token_encrypted: encRefresh, location_id, ...rest } =
    row;
  if (encAccess.length === 0 && encRefresh.length === 0) {
    return { ...rest, accessToken: "", refreshToken: "", locationId: location_id ?? "" };
  }
  const accessToken = decryptIntegrationSecret(encAccess);
  const refreshToken = decryptIntegrationSecret(encRefresh);
  if (!accessToken || !refreshToken) {
    throw new Error("square connection has no stored token pair");
  }
  return {
    ...rest,
    accessToken,
    refreshToken,
    locationId: location_id ?? ""
  };
}

function toPublicSquareConnection(row: StoredSquareConnectionRow): PublicSquareConnectionRow {
  const { access_token_encrypted, refresh_token_encrypted, ...rest } = row;
  return {
    ...rest,
    has_tokens: access_token_encrypted.length > 0 && refresh_token_encrypted.length > 0
  };
}

export async function getSquareConnection(
  businessId: string,
  client?: SupabaseClient
): Promise<SquareConnectionRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("square_connections")
    .select(ALL_COLUMNS)
    .eq("business_id", businessId)
    .maybeSingle();
  if (error) throw new Error(`getSquareConnection: ${error.message}`);
  if (!data) return null;
  return toDecryptedRow(data as unknown as StoredSquareConnectionRow);
}

/** Live grant with a token pair. Location is checked by the caller that charges. */
export async function getActiveSquareConnection(
  businessId: string,
  client?: SupabaseClient
): Promise<SquareConnectionRow | null> {
  const row = await getSquareConnection(businessId, client);
  if (!row || !row.is_active || row.needs_reauth || row.accessToken.length === 0) return null;
  return row;
}

export async function getPublicSquareConnection(
  businessId: string,
  client?: SupabaseClient
): Promise<PublicSquareConnectionRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("square_connections")
    .select(ALL_COLUMNS)
    .eq("business_id", businessId)
    .maybeSingle();
  if (error) throw new Error(`getPublicSquareConnection: ${error.message}`);
  if (!data) return null;
  return toPublicSquareConnection(data as unknown as StoredSquareConnectionRow);
}

export type UpsertSquareConnectionInput = {
  businessId: string;
  merchantId: string;
  merchantName: string | null;
  locationId: string;
  locationName: string | null;
  currency: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
  environment: SquareEnvironment;
};

export async function upsertSquareConnection(
  input: UpsertSquareConnectionInput,
  client?: SupabaseClient
): Promise<PublicSquareConnectionRow> {
  const db = client ?? (await createSupabaseServiceClient());
  const values = {
    merchant_id: input.merchantId,
    merchant_name: input.merchantName,
    location_id: input.locationId,
    location_name: input.locationName,
    currency: input.currency,
    access_token_encrypted: encryptIntegrationSecret(input.accessToken),
    refresh_token_encrypted: encryptIntegrationSecret(input.refreshToken),
    token_expires_at: input.expiresAt.toISOString(),
    scopes: null as string | null,
    environment: input.environment,
    is_active: true,
    needs_reauth: false,
    payments_sync_cursor: null as string | null,
    payments_sync_error: null as string | null,
    updated_at: new Date().toISOString()
  };
  const { data: existing, error: readError } = await db
    .from("square_connections")
    .select("id")
    .eq("business_id", input.businessId)
    .maybeSingle();
  if (readError) throw new Error(`upsertSquareConnection: ${readError.message}`);
  if (existing) {
    const { data, error } = await db
      .from("square_connections")
      .update(values)
      .eq("business_id", input.businessId)
      .select(ALL_COLUMNS)
      .single();
    if (error) throw new Error(`upsertSquareConnection: ${error.message}`);
    return toPublicSquareConnection(data as unknown as StoredSquareConnectionRow);
  }
  const { data, error } = await db
    .from("square_connections")
    .insert({ business_id: input.businessId, ...values })
    .select(ALL_COLUMNS)
    .single();
  if (error) throw new Error(`upsertSquareConnection: ${error.message}`);
  return toPublicSquareConnection(data as unknown as StoredSquareConnectionRow);
}

export async function updateSquareTokens(
  businessId: string,
  tokens: { accessToken: string; refreshToken: string; expiresAt: Date },
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { error } = await db
    .from("square_connections")
    .update({
      access_token_encrypted: encryptIntegrationSecret(tokens.accessToken),
      refresh_token_encrypted: encryptIntegrationSecret(tokens.refreshToken),
      token_expires_at: tokens.expiresAt.toISOString(),
      is_active: true,
      needs_reauth: false,
      updated_at: new Date().toISOString()
    })
    .eq("business_id", businessId);
  if (error) throw new Error(`updateSquareTokens: ${error.message}`);
}

export async function markSquareNeedsReauth(
  businessId: string,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { error } = await db
    .from("square_connections")
    .update({
      access_token_encrypted: "",
      refresh_token_encrypted: "",
      is_active: false,
      needs_reauth: true,
      updated_at: new Date().toISOString()
    })
    .eq("business_id", businessId);
  if (error) throw new Error(`markSquareNeedsReauth: ${error.message}`);
}

/** Every business that authorized this Square merchant, tokens included. */
export async function listSquareConnectionsByMerchant(
  merchantId: string,
  client?: SupabaseClient
): Promise<SquareConnectionRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("square_connections")
    .select(ALL_COLUMNS)
    .eq("merchant_id", merchantId);
  if (error) throw new Error(`listSquareConnectionsByMerchant: ${error.message}`);
  return ((data ?? []) as unknown as StoredSquareConnectionRow[]).map(toDecryptedRow);
}

export async function deleteSquareConnection(
  businessId: string,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { error } = await db.from("square_connections").delete().eq("business_id", businessId);
  if (error) throw new Error(`deleteSquareConnection: ${error.message}`);
}

/**
 * Every live grant the payments sync should list: active, not awaiting
 * reauth, tokens present. A wiped pair decrypts to empty strings, so the
 * token check is what actually skips a revoked merchant.
 */
export async function listActiveSquareConnections(
  client?: SupabaseClient
): Promise<SquareConnectionRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("square_connections")
    .select(ALL_COLUMNS)
    .eq("is_active", true)
    .eq("needs_reauth", false);
  if (error) throw new Error(`listActiveSquareConnections: ${error.message}`);
  return ((data ?? []) as unknown as StoredSquareConnectionRow[])
    .map(toDecryptedRow)
    .filter((row) => row.accessToken.length > 0);
}

/**
 * Payments-sync bookkeeping on the connection row. Only the fields the
 * caller names move, so a failed run can record its error without
 * touching the last good synced_at (the next run re-lists from there).
 */
export async function updateSquarePaymentsSyncState(
  businessId: string,
  state: {
    syncedAt?: string | null;
    cursor?: string | null;
    error?: string | null;
  },
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { error } = await db
    .from("square_connections")
    .update({
      ...(state.syncedAt !== undefined ? { payments_synced_at: state.syncedAt } : {}),
      ...(state.cursor !== undefined ? { payments_sync_cursor: state.cursor } : {}),
      ...(state.error !== undefined ? { payments_sync_error: state.error } : {}),
      updated_at: new Date().toISOString()
    })
    .eq("business_id", businessId);
  if (error) throw new Error(`updateSquarePaymentsSyncState: ${error.message}`);
}
