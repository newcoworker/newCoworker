/**
 * Storage for `public.knowledge_conflicts`, the contradiction detector's
 * rows. Service-role only (RLS on, zero policies, explicit grants in the
 * creating migration), same posture as the other tenant-content tables.
 *
 * Dedupe lives here, not in the scan: a fact key whose values still
 * disagree is ONE open row, never a fresh question per day, and a
 * conflict the owner already settled with the same values is never
 * re-asked (its locations were rewritten to the confirmed value, so a
 * re-ask would mean a genuinely new disagreement, which carries new
 * values and therefore a new signature).
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import type { DetectedConflict } from "./detect";
import type { ConflictLocationRef, FactKind } from "./extract";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

type ConflictStatus = "open" | "resolved";

/** One edit the owner confirmation made (or skipped, with the reason). */
export type ConflictEditRecord = {
  location: string;
  source: string;
  before: string;
  after: string;
  status: "rewritten" | "skipped" | "failed";
  reason?: string;
  /** Write-back address, so the undo can find the same spot again. */
  ref: ConflictLocationRef;
};

export type ConflictResolution = {
  confirmedValue: string;
  confirmedBy: string;
  edits: ConflictEditRecord[];
  resolvedAt: string;
};

export type KnowledgeConflictRow = {
  id: string;
  business_id: string;
  fact_key: string;
  fact_label: string;
  kind: FactKind;
  values: DetectedConflict["values"];
  status: ConflictStatus;
  detected_at: string;
  resolved_at: string | null;
  resolved_by: string | null;
  resolution: ConflictResolution | null;
  alerted_at: string | null;
  created_at: string;
  updated_at: string;
};

/**
 * Dedupe signature: the fact key plus the sorted normalized values of
 * every disagreeing cluster. Two scans that find the same disagreement
 * sign identically; a genuinely new value changes the signature.
 */
export function conflictSignature(factKey: string, values: DetectedConflict["values"]): string {
  const parts = values.map((v) => String(v.normalized)).sort();
  return `${factKey}|${parts.join(",")}`;
}

function rowSignature(row: KnowledgeConflictRow): string {
  return conflictSignature(row.fact_key, row.values);
}

export async function listOpenConflicts(
  businessId: string,
  client?: SupabaseClient
): Promise<KnowledgeConflictRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("knowledge_conflicts")
    .select()
    .eq("business_id", businessId)
    .eq("status", "open")
    .order("detected_at", { ascending: true });
  if (error) throw new Error(`listOpenConflicts: ${error.message}`);
  return (data ?? []) as KnowledgeConflictRow[];
}

export async function listConflicts(
  businessId: string,
  opts: { status?: ConflictStatus } = {},
  client?: SupabaseClient
): Promise<KnowledgeConflictRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const base = db
    .from("knowledge_conflicts")
    .select()
    .eq("business_id", businessId)
    .order("detected_at", { ascending: false });
  const { data, error } = await (opts.status ? base.eq("status", opts.status) : base);
  if (error) throw new Error(`listConflicts: ${error.message}`);
  return (data ?? []) as KnowledgeConflictRow[];
}

export async function getConflictById(
  businessId: string,
  conflictId: string,
  client?: SupabaseClient
): Promise<KnowledgeConflictRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("knowledge_conflicts")
    .select()
    .eq("business_id", businessId)
    .eq("id", conflictId)
    .maybeSingle();
  if (error) throw new Error(`getConflictById: ${error.message}`);
  return (data as KnowledgeConflictRow | null) ?? null;
}

/**
 * Every conflict this tenant already settled, newest first. The scan
 * consults these before opening a new conflict: sent history still
 * states the old value, so a later sweep must not re-ask a settled
 * fact just because an old sent message disagrees with it.
 */
export async function listResolvedConflicts(
  businessId: string,
  client?: SupabaseClient
): Promise<KnowledgeConflictRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("knowledge_conflicts")
    .select()
    .eq("business_id", businessId)
    .eq("status", "resolved")
    .order("resolved_at", { ascending: false });
  if (error) throw new Error(`listResolvedConflicts: ${error.message}`);
  return (data ?? []) as KnowledgeConflictRow[];
}

/**
 * The open row for this disagreement, or a resolved row with the same
 * signature (already answered, do not re-ask). Null when this is new.
 */
export async function findMatchingConflict(
  businessId: string,
  detected: DetectedConflict,
  client?: SupabaseClient
): Promise<KnowledgeConflictRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const signature = conflictSignature(detected.factKey, detected.values);
  const { data, error } = await db
    .from("knowledge_conflicts")
    .select()
    .eq("business_id", businessId)
    .eq("fact_key", detected.factKey)
    .in("status", ["open", "resolved"])
    .order("detected_at", { ascending: false });
  if (error) throw new Error(`findMatchingConflict: ${error.message}`);
  const rows = (data ?? []) as KnowledgeConflictRow[];
  return rows.find((row) => rowSignature(row) === signature) ?? null;
}

export async function insertConflict(
  businessId: string,
  detected: DetectedConflict,
  client?: SupabaseClient
): Promise<KnowledgeConflictRow> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("knowledge_conflicts")
    .insert({
      business_id: businessId,
      fact_key: detected.factKey,
      fact_label: detected.factLabel,
      kind: detected.kind,
      values: detected.values,
      status: "open"
    })
    .select()
    .single();
  if (error) throw new Error(`insertConflict: ${error.message}`);
  return data as KnowledgeConflictRow;
}

export async function markConflictAlerted(
  conflictId: string,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { error } = await db
    .from("knowledge_conflicts")
    .update({ alerted_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq("id", conflictId);
  if (error) throw new Error(`markConflictAlerted: ${error.message}`);
}

export async function markConflictResolved(
  conflictId: string,
  resolution: ConflictResolution,
  client?: SupabaseClient
): Promise<KnowledgeConflictRow> {
  const db = client ?? (await createSupabaseServiceClient());
  const now = new Date().toISOString();
  const { data, error } = await db
    .from("knowledge_conflicts")
    .update({
      status: "resolved",
      resolved_at: now,
      resolved_by: resolution.confirmedBy,
      resolution,
      updated_at: now
    })
    .eq("id", conflictId)
    .eq("status", "open")
    .select()
    .single();
  if (error) throw new Error(`markConflictResolved: ${error.message}`);
  return data as KnowledgeConflictRow;
}

export async function reopenConflict(
  conflictId: string,
  client?: SupabaseClient
): Promise<KnowledgeConflictRow> {
  const db = client ?? (await createSupabaseServiceClient());
  const now = new Date().toISOString();
  const { data, error } = await db
    .from("knowledge_conflicts")
    .update({
      status: "open",
      resolved_at: null,
      resolved_by: null,
      resolution: null,
      updated_at: now
    })
    .eq("id", conflictId)
    .eq("status", "resolved")
    .select()
    .single();
  if (error) throw new Error(`reopenConflict: ${error.message}`);
  return data as KnowledgeConflictRow;
}
