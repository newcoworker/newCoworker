/**
 * Always-allow rules: list, grant, revoke.
 *
 * A grant is refused for anything outside the routine allowlist (no
 * deletes, no billing). Revoke stamps revoked_at. The row stays.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  alwaysAllowScopeAllowed,
  pickAlwaysAllowRule,
  type AlwaysAllowRule
} from "../../../supabase/functions/_shared/ai_flows/owner_approval_reply";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export type AlwaysAllowRuleRow = {
  id: string;
  actionKind: string;
  flowId: string | null;
  label: string;
  createdAt: string;
};

const COLUMNS = "id, action_kind, flow_id, label, created_at, revoked_at";

export type GrantAlwaysAllowResult =
  | { ok: true; rule: AlwaysAllowRuleRow; created: boolean } // pragma: allowlist secret
  | { ok: false; reason: "not_allowed" | "conflict" | "error" };

export type RevokeAlwaysAllowResult = { ok: true } | { ok: false; reason: "not_found" | "error" }; // pragma: allowlist secret

function mapRule(row: unknown): AlwaysAllowRuleRow | null {
  if (!row || typeof row !== "object") return null;
  const record = row as Record<string, unknown>;
  if (typeof record.id !== "string") return null;
  if (typeof record.action_kind !== "string" || !record.action_kind.trim()) return null;
  if (typeof record.label !== "string" || !record.label.trim()) return null;
  if (typeof record.revoked_at === "string" && record.revoked_at.trim()) return null;
  const flowId = typeof record.flow_id === "string" && record.flow_id.trim() ? record.flow_id.trim() : null;
  const createdAt = typeof record.created_at === "string" ? record.created_at : "";
  return {
    id: record.id,
    actionKind: record.action_kind.trim().toLowerCase(),
    flowId,
    label: record.label.trim(),
    createdAt
  };
}

function asMatch(row: AlwaysAllowRuleRow): AlwaysAllowRule {
  return { id: row.id, action_kind: row.actionKind, flow_id: row.flowId, revoked_at: null };
}

function isUniqueViolation(error: { code?: string; message?: string }): boolean {
  if (error.code === "23505") return true; // pragma: allowlist secret
  return (error.message ?? "").toLowerCase().includes("duplicate");
}

export async function listActiveAlwaysAllowRules(
  businessId: string,
  client?: SupabaseClient
): Promise<AlwaysAllowRuleRow[]> {
  try {
    /* c8 ignore next -- production client; tests inject one */
    const db = client ?? (await createSupabaseServiceClient());
    const { data, error } = await db
      .from("owner_always_allow_rules")
      .select(COLUMNS)
      .eq("business_id", businessId)
      .is("revoked_at", null)
      .order("created_at", { ascending: false });
    if (error || !Array.isArray(data)) return [];
    const out: AlwaysAllowRuleRow[] = [];
    for (const row of data) {
      const mapped = mapRule(row);
      if (mapped) out.push(mapped);
    }
    return out;
  } catch {
    return [];
  }
}

export async function matchingAlwaysAllowRule(
  businessId: string,
  scope: { actionKind: string; flowId: string | null },
  client?: SupabaseClient
): Promise<AlwaysAllowRule | null> {
  const rows = await listActiveAlwaysAllowRules(businessId, client);
  return pickAlwaysAllowRule(rows.map(asMatch), scope);
}

async function findLiveRule(
  db: SupabaseClient,
  businessId: string,
  actionKind: string,
  flowId: string | null
): Promise<AlwaysAllowRuleRow | null> {
  let query = db
    .from("owner_always_allow_rules")
    .select(COLUMNS)
    .eq("business_id", businessId)
    .eq("action_kind", actionKind)
    .is("revoked_at", null);
  query = flowId ? query.eq("flow_id", flowId) : query.is("flow_id", null);
  const { data, error } = await query.limit(1);
  if (error || !Array.isArray(data)) return null;
  for (const row of data) {
    const mapped = mapRule(row);
    if (mapped) return mapped;
  }
  return null;
}

export async function grantAlwaysAllowRule(
  args: {
    businessId: string;
    actionKind: string;
    flowId: string | null;
    label: string;
    createdBy: string | null;
  },
  client?: SupabaseClient
): Promise<GrantAlwaysAllowResult> {
  const actionKind = args.actionKind.trim().toLowerCase();
  const label = args.label.trim().slice(0, 200);
  if (!alwaysAllowScopeAllowed([actionKind]) || !label) {
    return { ok: false, reason: "not_allowed" };
  }
  /* c8 ignore next -- production client; tests inject one */
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("owner_always_allow_rules")
    .insert({
      business_id: args.businessId,
      action_kind: actionKind,
      flow_id: args.flowId,
      label,
      created_by: args.createdBy
    })
    .select(COLUMNS)
    .single();
  if (!error) {
    const mapped = mapRule(data);
    if (!mapped) return { ok: false, reason: "error" };
    return { ok: true, rule: mapped, created: true }; // pragma: allowlist secret
  }
  if (isUniqueViolation(error)) {
    const existing = await findLiveRule(db, args.businessId, actionKind, args.flowId);
    if (!existing) return { ok: false, reason: "conflict" };
    return { ok: true, rule: existing, created: false }; // pragma: allowlist secret
  }
  return { ok: false, reason: "error" };
}

export async function revokeAlwaysAllowRule(
  args: { businessId: string; ruleId: string },
  client?: SupabaseClient
): Promise<RevokeAlwaysAllowResult> {
  try {
    /* c8 ignore next -- production client; tests inject one */
    const db = client ?? (await createSupabaseServiceClient());
    const { data, error } = await db
      .from("owner_always_allow_rules")
      .update({ revoked_at: new Date().toISOString() })
      .eq("business_id", args.businessId)
      .eq("id", args.ruleId)
      .is("revoked_at", null)
      .select("id");
    if (error) return { ok: false, reason: "error" };
    if (!Array.isArray(data) || data.length === 0) return { ok: false, reason: "not_found" };
    return { ok: true }; // pragma: allowlist secret
  } catch {
    return { ok: false, reason: "error" };
  }
}
