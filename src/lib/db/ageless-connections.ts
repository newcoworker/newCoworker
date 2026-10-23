/**
 * Per-business Ageless AI connections (`ageless_connections`).
 *
 * One row per business. The API key is encrypted with the same helper as
 * other integration secrets. The webhook token is not a credential for
 * Ageless: it only gates the inbound URL the owner copies. The dashboard
 * tile uses the public shape, which has neither the key nor the token.
 * Service-role only: RLS is on with no policies.
 */
import { randomBytes } from "node:crypto";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { decryptIntegrationSecret, encryptIntegrationSecret } from "@/lib/integrations/secrets";
import { parseAgelessApiBaseUrl } from "@/lib/ageless/base-url";

export const AGELESS_POLL_STATUSES = [
  "ok",
  "api_unpublished",
  "missing_credentials",
  "missing_base_url",
  "http_error",
  "invalid_response",
  "base_url_rejected",
  "skipped"
] as const;

export type AgelessPollStatus = (typeof AGELESS_POLL_STATUSES)[number];

export const AGELESS_POLL_PAGE = 500;

export class AgelessConnectionError extends Error {
  constructor(
    public readonly code:
      | "api_key_invalid"
      | "base_url_invalid"
      | "base_url_private"
      | "poll_status_invalid"
  ) {
    super(code);
    this.name = "AgelessConnectionError";
  }
}

type StoredAgelessConnection = {
  id: string;
  business_id: string;
  api_key_encrypted: string;
  api_base_url: string | null;
  webhook_token: string;
  is_active: boolean;
  last_webhook_at: string | null;
  last_poll_at: string | null;
  last_poll_status: string | null;
  created_at: string;
  updated_at: string;
};

export type AgelessConnectionRow = Omit<StoredAgelessConnection, "api_key_encrypted"> & {
  apiKey: string | null;
};

export type PublicAgelessConnection = Omit<
  StoredAgelessConnection,
  "api_key_encrypted" | "webhook_token"
> & {
  has_api_key: boolean;
};

/** Owner session shape: includes the inbound token, never the API key. */
export type DashboardAgelessConnection = PublicAgelessConnection & {
  webhook_token: string;
};

const COLUMNS =
  "id,business_id,api_key_encrypted,api_base_url,webhook_token,is_active," +
  "last_webhook_at,last_poll_at,last_poll_status,created_at,updated_at";

function toDecrypted(row: StoredAgelessConnection): AgelessConnectionRow {
  const { api_key_encrypted, ...rest } = row;
  const apiKey = decryptIntegrationSecret(api_key_encrypted);
  return { ...rest, apiKey: apiKey || null };
}

function toPublic(row: StoredAgelessConnection): PublicAgelessConnection {
  const { api_key_encrypted, webhook_token: _token, ...rest } = row;
  return { ...rest, has_api_key: api_key_encrypted.length > 0 };
}

function toDashboard(row: StoredAgelessConnection): DashboardAgelessConnection {
  return { ...toPublic(row), webhook_token: row.webhook_token };
}

export async function getAgelessConnection(
  businessId: string
): Promise<AgelessConnectionRow | null> {
  const db = await createSupabaseServiceClient();
  const { data, error } = await db
    .from("ageless_connections")
    .select(COLUMNS)
    .eq("business_id", businessId)
    .maybeSingle();
  if (error) throw new Error(`getAgelessConnection: ${error.message}`);
  if (!data) return null;
  return toDecrypted(data as unknown as StoredAgelessConnection);
}

export async function getPublicAgelessConnection(
  businessId: string
): Promise<PublicAgelessConnection | null> {
  const db = await createSupabaseServiceClient();
  const { data, error } = await db
    .from("ageless_connections")
    .select(COLUMNS)
    .eq("business_id", businessId)
    .maybeSingle();
  if (error) throw new Error(`getPublicAgelessConnection: ${error.message}`);
  if (!data) return null;
  return toPublic(data as unknown as StoredAgelessConnection);
}

export async function getDashboardAgelessConnection(
  businessId: string
): Promise<DashboardAgelessConnection | null> {
  const db = await createSupabaseServiceClient();
  const { data, error } = await db
    .from("ageless_connections")
    .select(COLUMNS)
    .eq("business_id", businessId)
    .maybeSingle();
  if (error) throw new Error(`getDashboardAgelessConnection: ${error.message}`);
  if (!data) return null;
  return toDashboard(data as unknown as StoredAgelessConnection);
}

export type AgelessPollList = {
  connections: AgelessConnectionRow[];
  undecryptable: number;
};

export async function listAgelessConnectionsForPoll(): Promise<AgelessPollList> {
  const db = await createSupabaseServiceClient();
  const connections: AgelessConnectionRow[] = [];
  let undecryptable = 0;
  for (let from = 0; ; from += AGELESS_POLL_PAGE) {
    const { data, error } = await db
      .from("ageless_connections")
      .select(COLUMNS)
      .eq("is_active", true)
      .order("business_id")
      .range(from, from + AGELESS_POLL_PAGE - 1);
    if (error) throw new Error(`listAgelessConnectionsForPoll: ${error.message}`);
    const rows = (data ?? []) as unknown as StoredAgelessConnection[];
    for (const row of rows) {
      try {
        connections.push(toDecrypted(row));
      } catch {
        undecryptable += 1;
      }
    }
    if (rows.length < AGELESS_POLL_PAGE) break;
  }
  return { connections, undecryptable };
}

export type AgelessConnectionInput = {
  apiKey?: string | null;
  apiBaseUrl?: string | null;
  isActive?: boolean;
};

export async function upsertAgelessConnection(
  businessId: string,
  input: AgelessConnectionInput
): Promise<DashboardAgelessConnection> {
  const db = await createSupabaseServiceClient();
  const existing = await db
    .from("ageless_connections")
    .select(COLUMNS)
    .eq("business_id", businessId)
    .maybeSingle();
  if (existing.error) throw new Error(`upsertAgelessConnection: ${existing.error.message}`);
  const stored = (existing.data as StoredAgelessConnection | null) ?? null;

  let encrypted = stored?.api_key_encrypted ?? "";
  if (input.apiKey !== undefined && input.apiKey !== null) {
    const pasted = input.apiKey.trim();
    if (pasted.length > 0) {
      if (pasted.length > 4096) throw new AgelessConnectionError("api_key_invalid");
      encrypted = encryptIntegrationSecret(pasted)!;
    }
  }

  let apiBaseUrl = stored?.api_base_url ?? null;
  if (input.apiBaseUrl !== undefined) {
    const raw = input.apiBaseUrl?.trim() ?? "";
    if (!raw) {
      apiBaseUrl = null;
    } else {
      const parsed = parseAgelessApiBaseUrl(raw);
      if (!parsed.ok) throw new AgelessConnectionError(parsed.reason);
      apiBaseUrl = parsed.url;
    }
  }

  const { data, error } = await db
    .from("ageless_connections")
    .upsert(
      {
        business_id: businessId,
        api_key_encrypted: encrypted,
        api_base_url: apiBaseUrl,
        webhook_token: stored?.webhook_token ?? randomBytes(24).toString("base64url"),
        is_active: input.isActive ?? stored?.is_active ?? true,
        updated_at: new Date().toISOString()
      },
      { onConflict: "business_id" }
    )
    .select(COLUMNS)
    .single();
  if (error || !data) throw new Error(`upsertAgelessConnection: ${error?.message ?? "no row"}`);
  return toDashboard(data as unknown as StoredAgelessConnection);
}

export async function deleteAgelessConnection(businessId: string): Promise<void> {
  const db = await createSupabaseServiceClient();
  const { error } = await db.from("ageless_connections").delete().eq("business_id", businessId);
  if (error) throw new Error(`deleteAgelessConnection: ${error.message}`);
}

export async function stampAgelessWebhook(businessId: string, at: string): Promise<void> {
  const db = await createSupabaseServiceClient();
  const { error } = await db
    .from("ageless_connections")
    .update({ last_webhook_at: at, updated_at: at })
    .eq("business_id", businessId);
  if (error) throw new Error(`stampAgelessWebhook: ${error.message}`);
}

export async function stampAgelessPoll(
  businessId: string,
  status: AgelessPollStatus,
  at: string
): Promise<void> {
  if (!(AGELESS_POLL_STATUSES as readonly string[]).includes(status)) {
    throw new AgelessConnectionError("poll_status_invalid");
  }
  const db = await createSupabaseServiceClient();
  const { error } = await db
    .from("ageless_connections")
    .update({ last_poll_at: at, last_poll_status: status, updated_at: at })
    .eq("business_id", businessId);
  if (error) throw new Error(`stampAgelessPoll: ${error.message}`);
}
