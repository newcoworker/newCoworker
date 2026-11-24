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
 * values and therefore updates the open row instead of opening a
 * second one). Matching is pairwise by value agreement, never by the
 * anchor-based signature: when an agreeing spelling ages out of the
 * scan window, the clusters still agree and the row still matches.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { factValuesAgree, type DetectedConflict } from "./detect";
import type { ConflictLocationRef, FactKind } from "./extract";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

type ConflictStatus = "open" | "resolved";

/** One edit the owner confirmation made (or skipped, with the reason). */
export type ConflictEditRecord = {
  location: string;
  source: string;
  before: string;
  after: string;
  status: "rewritten" | "skipped" | "failed" | "unchanged";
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
  /**
   * When the owner alert dispatch returned, null until then. Separate
   * from alerted_at, which the alert stamp sets: a dispatch that
   * landed but whose stamp threw must not re-dispatch, it must only
   * re-stamp (see scan.ts). Optional so rows built before this column
   * exists, and hand-built rows in tests, still typecheck; rows read
   * from the table after the migration always carry it.
   */
  dispatched_at?: string | null;
  created_at: string;
  updated_at: string;
};

/**
 * Dedupe signature: the fact key plus the sorted normalized values of
 * every disagreeing cluster. Kept for callers that need a stable
 * string form of a disagreement; findMatchingConflict no longer uses
 * it, because a cluster's anchor (its lowest member) shifts when an
 * agreeing spelling ages out of the scan window.
 */
export function conflictSignature(factKey: string, values: DetectedConflict["values"]): string {
  const parts = values.map((v) => String(v.normalized)).sort();
  return `${factKey}|${parts.join(",")}`;
}

export type ConflictMatchKind = "exact" | "update" | "none";

/**
 * How one stored row relates to a new detection of the same fact key.
 * Clusters match one-to-one by value agreement (factValuesAgree):
 * clusters inside a conflict mutually disagree, so each detected
 * cluster agrees with at most one stored cluster and greedy matching
 * is exact.
 *   exact  - every cluster on both sides agrees with one on the other:
 *            the same disagreement, dedupe it.
 *   update - an open row that shares at least one agreeing pair but
 *            carries an extra disagreeing value on either side: the
 *            disagreement moved, refresh the row instead of opening a
 *            second one.
 *   none   - no agreeing pair, or a resolved row that is not an exact
 *            match: a new value after resolution is a new conflict.
 */
export function matchConflictRow(
  row: KnowledgeConflictRow,
  detected: DetectedConflict
): ConflictMatchKind {
  if (row.fact_key !== detected.factKey) return "none";
  const rowValues = row.values ?? [];
  const detectedValues = detected.values;
  const used = new Set<number>();
  let agreeingPairs = 0;
  for (const value of detectedValues) {
    const index = rowValues.findIndex(
      (candidate, i) =>
        !used.has(i) &&
        factValuesAgree(
          {
            kind: detected.kind,
            normalized: value.normalized,
            rangeHigh: value.rangeHigh,
            unit: value.unit
          },
          {
            kind: row.kind,
            normalized: candidate.normalized,
            rangeHigh: candidate.rangeHigh,
            unit: candidate.unit
          }
        )
    );
    if (index !== -1) {
      used.add(index);
      agreeingPairs += 1;
    }
  }
  if (
    agreeingPairs === detectedValues.length &&
    detectedValues.length === rowValues.length
  ) {
    return "exact";
  }
  if (row.status === "open" && agreeingPairs > 0) return "update";
  return "none";
}

/** Whether the matched open row's values need refreshing for this detection. */
export function conflictNeedsValueUpdate(
  row: KnowledgeConflictRow,
  detected: DetectedConflict
): boolean {
  return matchConflictRow(row, detected) === "update";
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
 * The open row for this disagreement, an open row the disagreement
 * moved on from (update candidate), or a resolved row with the same
 * values (already answered, do not re-ask). Null when this is new.
 * Matching is pairwise by value agreement, never by anchor signature.
 */
export async function findMatchingConflict(
  businessId: string,
  detected: DetectedConflict,
  client?: SupabaseClient
): Promise<KnowledgeConflictRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("knowledge_conflicts")
    .select()
    .eq("business_id", businessId)
    .eq("fact_key", detected.factKey)
    .in("status", ["open", "resolved"])
    .order("detected_at", { ascending: false });
  if (error) throw new Error(`findMatchingConflict: ${error.message}`);
  const rows = (data ?? []) as KnowledgeConflictRow[];
  return rows.find((row) => matchConflictRow(row, detected) !== "none") ?? null;
}

/**
 * Refresh an open row's values to the latest detection and clear both
 * alert stamps: the owner has not been told about the new value yet,
 * so the next alert attempt re-sends it. The caller re-alerts
 * best-effort and re-syncs the vault.
 */
export async function updateConflictValues(
  conflictId: string,
  values: DetectedConflict["values"],
  client?: SupabaseClient
): Promise<KnowledgeConflictRow> {
  const db = client ?? (await createSupabaseServiceClient());
  const now = new Date().toISOString();
  const { data, error } = await db
    .from("knowledge_conflicts")
    .update({ values, alerted_at: null, dispatched_at: null, updated_at: now })
    .eq("id", conflictId)
    .eq("status", "open")
    .select()
    .single();
  if (error) throw new Error(`updateConflictValues: ${error.message}`);
  return data as KnowledgeConflictRow;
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

/**
 * Atomically claim the right to send this conflict's owner alert:
 * set dispatched_at only when both stamps are still null, and
 * report whether exactly one row was claimed. The scan sends only
 * when this returns true, so a second run (or a second sweep
 * overlapping the first) cannot send the same alert twice, even if
 * the first run is killed between the claim and the send. A lost
 * claim (false) means another run claimed it, or it already
 * alerted: the caller sends nothing.
 */
export async function claimConflictDispatch(
  conflictId: string,
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const now = new Date().toISOString();
  const { data, error } = await db
    .from("knowledge_conflicts")
    .update({ dispatched_at: now, updated_at: now })
    .eq("id", conflictId)
    .is("dispatched_at", null)
    .is("alerted_at", null)
    .select();
  if (error) throw new Error(`claimConflictDispatch: ${error.message}`);
  return (data ?? []).length === 1;
}

/**
 * Release a claim taken by claimConflictDispatch after the send
 * failed, so the next sweep retries the dispatch itself. Only
 * releases when alerted_at is still null: a successful send stamps
 * alerted_at right after, and a released claim must never clear a
 * row that already alerted.
 */
export async function releaseConflictDispatch(
  conflictId: string,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { error } = await db
    .from("knowledge_conflicts")
    .update({ dispatched_at: null, updated_at: new Date().toISOString() })
    .eq("id", conflictId)
    .is("alerted_at", null);
  if (error) throw new Error(`releaseConflictDispatch: ${error.message}`);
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
