/**
 * Per-business Setmore Pro connections (`setmore_connections`).
 *
 * One row per business. The refresh token is encrypted with the same helper
 * as other integration secrets. The dashboard sees has_refresh_token and
 * never the ciphertext. Service-role only: RLS is on with no policies.
 *
 * A business is on Pro when this row is active. Saving a refresh token
 * exchanges it for an access token first. A token Setmore rejects is not
 * stored.
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { decryptIntegrationSecret, encryptIntegrationSecret } from "@/lib/integrations/secrets";
import { clearSetmoreTokenCache, exchangeSetmoreRefreshToken, SetmoreApiError } from "@/lib/setmore/client";

export class SetmoreConnectionError extends Error {
  constructor(
    public readonly code:
      | "refresh_token_required"
      | "refresh_token_invalid"
      | "refresh_token_rejected"
      | "refresh_token_unverified"
      | "service_key_invalid"
      | "staff_key_invalid"
      | "account_label_invalid"
  ) {
    super(code);
    this.name = "SetmoreConnectionError";
  }
}

type StoredSetmoreConnection = {
  id: string;
  business_id: string;
  refresh_token_encrypted: string;
  default_service_key: string | null;
  default_staff_key: string | null;
  account_label: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
};

export type SetmoreConnectionRow = Omit<StoredSetmoreConnection, "refresh_token_encrypted"> & {
  refreshToken: string;
};

export type PublicSetmoreConnection = Omit<StoredSetmoreConnection, "refresh_token_encrypted"> & {
  has_refresh_token: boolean;
};

const COLUMNS =
  "id,business_id,refresh_token_encrypted,default_service_key,default_staff_key,account_label,is_active,created_at,updated_at";

function optionalKey(value: string | null | undefined, code: "service_key_invalid" | "staff_key_invalid" | "account_label_invalid"): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > 200) throw new SetmoreConnectionError(code);
  return trimmed;
}

function toPublicSetmoreConnection(row: StoredSetmoreConnection): PublicSetmoreConnection {
  const { refresh_token_encrypted, ...rest } = row;
  return { ...rest, has_refresh_token: refresh_token_encrypted.length > 0 };
}

function toDecrypted(row: StoredSetmoreConnection): SetmoreConnectionRow {
  const { refresh_token_encrypted, ...rest } = row;
  const refreshToken = decryptIntegrationSecret(refresh_token_encrypted);
  if (!refreshToken) throw new Error("setmore connection has no stored refresh token");
  return { ...rest, refreshToken };
}

export async function getSetmoreConnection(businessId: string): Promise<SetmoreConnectionRow | null> {
  const db = await createSupabaseServiceClient();
  const { data, error } = await db
    .from("setmore_connections")
    .select(COLUMNS)
    .eq("business_id", businessId)
    .maybeSingle();
  if (error) throw new Error(`getSetmoreConnection: ${error.message}`);
  if (!data) return null;
  return toDecrypted(data as unknown as StoredSetmoreConnection);
}

export async function getActiveSetmoreConnection(businessId: string): Promise<SetmoreConnectionRow | null> {
  const row = await getSetmoreConnection(businessId);
  return row && row.is_active ? row : null;
}

export async function getActiveSetmoreConnectionId(businessId: string): Promise<string | null> {
  const db = await createSupabaseServiceClient();
  const { data, error } = await db
    .from("setmore_connections")
    .select("id")
    .eq("business_id", businessId)
    .eq("is_active", true)
    .maybeSingle();
  if (error) throw new Error(`getActiveSetmoreConnectionId: ${error.message}`);
  return (data as { id: string } | null)?.id ?? null;
}

export async function getPublicSetmoreConnection(businessId: string): Promise<PublicSetmoreConnection | null> {
  const db = await createSupabaseServiceClient();
  const { data, error } = await db
    .from("setmore_connections")
    .select(COLUMNS)
    .eq("business_id", businessId)
    .maybeSingle();
  if (error) throw new Error(`getPublicSetmoreConnection: ${error.message}`);
  if (!data) return null;
  return toPublicSetmoreConnection(data as unknown as StoredSetmoreConnection);
}

export type SetmoreConnectionInput = {
  refreshToken?: string | null;
  defaultServiceKey?: string | null;
  defaultStaffKey?: string | null;
  accountLabel?: string | null;
};

export async function upsertSetmoreConnection(
  businessId: string,
  input: SetmoreConnectionInput
): Promise<PublicSetmoreConnection> {
  const serviceKey = optionalKey(input.defaultServiceKey, "service_key_invalid");
  const staffKey = optionalKey(input.defaultStaffKey, "staff_key_invalid");
  const label = optionalKey(input.accountLabel, "account_label_invalid");
  const db = await createSupabaseServiceClient();
  const existing = await db
    .from("setmore_connections")
    .select(COLUMNS)
    .eq("business_id", businessId)
    .maybeSingle();
  if (existing.error) throw new Error(`upsertSetmoreConnection: ${existing.error.message}`);
  const stored = existing.data as StoredSetmoreConnection | null;
  const pasted = input.refreshToken?.trim() ?? "";
  let encrypted = stored?.refresh_token_encrypted ?? "";
  if (pasted.length > 0) {
    if (pasted.length > 4000) throw new SetmoreConnectionError("refresh_token_invalid");
    try {
      await exchangeSetmoreRefreshToken(pasted);
    } catch (err) {
      if (err instanceof SetmoreApiError) {
        throw new SetmoreConnectionError(
          err.code === "auth_failed" ? "refresh_token_rejected" : "refresh_token_unverified"
        );
      }
      throw err;
    }
    const next = encryptIntegrationSecret(pasted);
    if (!next) throw new SetmoreConnectionError("refresh_token_invalid");
    encrypted = next;
    if (stored?.id) clearSetmoreTokenCache(stored.id);
  } else if (!stored) {
    throw new SetmoreConnectionError("refresh_token_required");
  }
  const { data, error } = await db
    .from("setmore_connections")
    .upsert(
      {
        business_id: businessId,
        refresh_token_encrypted: encrypted,
        default_service_key: input.defaultServiceKey === undefined ? stored?.default_service_key ?? null : serviceKey,
        default_staff_key: input.defaultStaffKey === undefined ? stored?.default_staff_key ?? null : staffKey,
        account_label: input.accountLabel === undefined ? stored?.account_label ?? null : label,
        is_active: true,
        updated_at: new Date().toISOString()
      },
      { onConflict: "business_id" }
    )
    .select(COLUMNS)
    .single();
  if (error || !data) throw new Error(`upsertSetmoreConnection: ${error?.message ?? "no row"}`);
  return toPublicSetmoreConnection(data as unknown as StoredSetmoreConnection);
}

export async function deleteSetmoreConnection(businessId: string): Promise<void> {
  const db = await createSupabaseServiceClient();
  const existing = await db.from("setmore_connections").select("id").eq("business_id", businessId).maybeSingle();
  if (existing.error) throw new Error(`deleteSetmoreConnection: ${existing.error.message}`);
  const { error } = await db.from("setmore_connections").delete().eq("business_id", businessId);
  if (error) throw new Error(`deleteSetmoreConnection: ${error.message}`);
  const id = (existing.data as { id: string } | null)?.id;
  if (id) clearSetmoreTokenCache(id);
}
