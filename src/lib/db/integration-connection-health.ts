/**
 * integration_connection_health: one row per Zoom, Calendly, or Google
 * connection. Service-role only. The pure rules live in
 * src/lib/connections/health.ts; this module only reads and writes them.
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import type {
  ConnectionHealthProvider,
  ConnectionHealthStatus
} from "@/lib/connections/health";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export type IntegrationConnectionHealthRow = {
  id: string;
  business_id: string;
  provider: ConnectionHealthProvider;
  connection_id: string;
  status: ConnectionHealthStatus;
  http_status: number | null;
  fail_count: number;
  backoff_until: string | null;
  degraded_since: string | null;
  last_notice_at: string | null;
  last_outage_notice_at: string | null;
  detail: string | null;
  created_at: string;
  updated_at: string;
};

export type IntegrationConnectionHealthWrite = {
  business_id: string;
  provider: ConnectionHealthProvider;
  connection_id: string;
  status: ConnectionHealthStatus;
  http_status: number | null;
  fail_count: number;
  backoff_until: string | null;
  degraded_since: string | null;
  last_notice_at: string | null;
  last_outage_notice_at: string | null;
  detail: string | null;
};

const COLUMNS =
  "id, business_id, provider, connection_id, status, http_status, fail_count, " +
  "backoff_until, degraded_since, last_notice_at, last_outage_notice_at, detail, " +
  "created_at, updated_at";

function asProvider(value: unknown): ConnectionHealthProvider | null {
  if (value === "zoom" || value === "calendly" || value === "google") return value;
  return null;
}

function asStatus(value: unknown): ConnectionHealthStatus {
  if (value === "degraded" || value === "needs_reauth" || value === "missing_scope") {
    return value;
  }
  return "healthy";
}

function asCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asNullableStatusCode(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function mapRow(raw: Record<string, unknown>): IntegrationConnectionHealthRow | null {
  const provider = asProvider(raw.provider);
  if (!provider) return null;
  if (typeof raw.id !== "string" || typeof raw.connection_id !== "string") return null;
  if (typeof raw.business_id !== "string") return null;
  return {
    id: raw.id,
    business_id: raw.business_id,
    provider,
    connection_id: raw.connection_id,
    status: asStatus(raw.status),
    http_status: asNullableStatusCode(raw.http_status),
    fail_count: asCount(raw.fail_count),
    backoff_until: asNullableString(raw.backoff_until),
    degraded_since: asNullableString(raw.degraded_since),
    last_notice_at: asNullableString(raw.last_notice_at),
    last_outage_notice_at: asNullableString(raw.last_outage_notice_at),
    detail: asNullableString(raw.detail),
    created_at: typeof raw.created_at === "string" ? raw.created_at : "",
    updated_at: typeof raw.updated_at === "string" ? raw.updated_at : ""
  };
}

export async function getIntegrationConnectionHealth(
  provider: ConnectionHealthProvider,
  connectionId: string,
  client?: SupabaseClient
): Promise<IntegrationConnectionHealthRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("integration_connection_health")
    .select(COLUMNS)
    .eq("provider", provider)
    .eq("connection_id", connectionId)
    .maybeSingle();
  if (error) throw new Error(`getIntegrationConnectionHealth: ${error.message}`);
  if (!data) return null;
  return mapRow(data as unknown as Record<string, unknown>);
}

export async function listIntegrationConnectionHealth(
  businessId: string,
  client?: SupabaseClient
): Promise<IntegrationConnectionHealthRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("integration_connection_health")
    .select(COLUMNS)
    .eq("business_id", businessId);
  if (error) throw new Error(`listIntegrationConnectionHealth: ${error.message}`);
  const out: IntegrationConnectionHealthRow[] = [];
  for (const raw of data ?? []) {
    const row = mapRow(raw as unknown as Record<string, unknown>);
    if (row) out.push(row);
  }
  return out;
}

export async function upsertIntegrationConnectionHealth(
  row: IntegrationConnectionHealthWrite,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { error } = await db.from("integration_connection_health").upsert(
    {
      ...row,
      updated_at: new Date().toISOString()
    },
    { onConflict: "provider,connection_id" }
  );
  if (error) throw new Error(`upsertIntegrationConnectionHealth: ${error.message}`);
}
