/**
 * Storage for `public.knowledge_conflicts`, the contradiction detector's
 * rows. Service-role only (RLS on, zero policies, explicit grants in the
 * creating migration), same posture as the other tenant-content tables.
 *
 * Dedupe lives here, not in the scan: a fact key whose values still
 * disagree is ONE open row, never a fresh question per day, and a
 * conflict the owner already settled with the same values is never
 * re-asked. A resolved row was rewritten to the confirmed value. A
 * dismissed row was left as written ("both are right") and must not
 * be raised again for the same values. A genuinely new disagreeing
 * value carries a new cluster, so it does not exact-match and opens
 * a new row. Matching is pairwise by value agreement, never by the
 * anchor-based signature: when an agreeing spelling ages out of the
 * scan window, the clusters still agree and the row still matches.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logger";
import { factValuesAgree, type DetectedConflict } from "./detect";
import type { ConflictLocation, ConflictLocationRef, FactKind } from "./extract";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

type ConflictStatus = "open" | "resolved" | "dismissed";

/** One edit the owner confirmation made (or skipped, with the reason). */
export type ConflictEditRecord = {
  location: string;
  source: string;
  before: string;
  after: string;
  status: "rewritten" | "skipped" | "failed" | "unchanged";
  reason?: string;
  /**
   * Memory facts only: the source_text before and after the rewrite.
   * `before`/`after` carry the object value, so without these the undo
   * cannot put a source_text-only rewrite back: it would write a
   * canned string and the original sentence would be lost. Records
   * written before round 32 carry neither; the undo falls back to the
   * canned string for those.
   */
  sourceTextBefore?: string;
  sourceTextAfter?: string;
  /** Write-back address, so the undo can find the same spot again. */
  ref: ConflictLocationRef;
};

export type ConflictResolution = {
  confirmedValue: string;
  confirmedBy: string;
  edits: ConflictEditRecord[];
  resolvedAt: string;
  /**
   * True when the owner dismissed the conflict ("both are right") // pragma: allowlist secret
   * instead of confirming one value. No location was rewritten.
   * Absent on resolutions recorded before dismiss existed.
   */
  dismissed?: boolean;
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
  /**
   * When the resolution claim was taken, and by whom (the confirming
   * actor). A claim older than RESOLUTION_CLAIM_TTL_MS is expired and
   * may be taken again. Optional for the same reason as
   * dispatched_at: rows read from the table after the migration
   * always carry it.
   */
  resolution_claimed_at?: string | null;
  resolution_claimed_by?: string | null;
  created_at: string;
  updated_at: string;
};

type ConflictMatchKind = "exact" | "update" | "none";

/**
 * How one stored row relates to a new detection of the same fact key.
 * Clusters match one-to-one by value agreement (factValuesAgree):
 * clusters inside a conflict mutually disagree, so each detected
 * cluster agrees with at most one stored cluster and greedy matching
 * is exact.
 *   exact  - every detected cluster agrees with a stored cluster:
 *            the same disagreement, or a subset of it (a spelling aged
 *            out of the scan window), so dedupe it and keep the stored
 *            values: a subset adds no new information and must not
 *            refresh the row or re-ask the owner.
 *   update - an open row that shares at least one agreeing pair while
 *            the detection carries an extra disagreeing value: the
 *            disagreement moved, refresh the row instead of opening a
 *            second one.
 *   none   - no agreeing pair, or a resolved or dismissed row that is
 *            not an exact match: a new value after the owner settled
 *            the fact is a new conflict. A dismissed row is never an
 *            update target, so a new value does not refresh it.
 */
function matchConflictRow(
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
  if (agreeingPairs === detectedValues.length && detectedValues.length > 0) {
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
 * Resolved and dismissed conflicts, newest settlement first. Undo by
 * fact searches this list: a dismissal is undone the same way as a
 * confirmation, and an open row for the same fact is a new
 * disagreement, never the settlement being undone.
 */
export async function listSettledConflicts(
  businessId: string,
  client?: SupabaseClient
): Promise<KnowledgeConflictRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("knowledge_conflicts")
    .select()
    .eq("business_id", businessId)
    .in("status", ["resolved", "dismissed"])
    .order("resolved_at", { ascending: false });
  if (error) throw new Error(`listSettledConflicts: ${error.message}`);
  return (data ?? []) as KnowledgeConflictRow[];
}

/**
 * The open row for this disagreement, an open row the disagreement
 * moved on from (update candidate), or a resolved or dismissed row
 * with the same values (already settled, do not re-ask). Null when
 * this is new. Matching is pairwise by value agreement, never by
 * anchor signature.
 */
/** Whether this open row is the same disagreement the scan just detected. */
export function detectedConflictMatchesRow(
  row: KnowledgeConflictRow,
  detected: DetectedConflict
): boolean {
  return matchConflictRow(row, detected) !== "none";
}

/**
 * Dismiss an open conflict the detector no longer emits: a formatting
 * duplicate, or two numbers that are different roles rather than two
 * claims about one line. Nothing in the knowledge text is rewritten.
 * Returns null when the row was already settled.
 */
export async function retireFalsePositiveConflict(
  conflictId: string,
  client?: SupabaseClient
): Promise<KnowledgeConflictRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const now = new Date().toISOString();
  const resolution: ConflictResolution = {
    confirmedValue: "",
    confirmedBy: "system:knowledge-contradiction",
    edits: [],
    resolvedAt: now,
    dismissed: true // pragma: allowlist secret
  };
  const { data, error } = await db
    .from("knowledge_conflicts")
    .update({
      status: "dismissed",
      resolved_at: now,
      resolved_by: resolution.confirmedBy,
      resolution,
      updated_at: now
    })
    .eq("id", conflictId)
    .eq("status", "open")
    .select()
    .maybeSingle();
  if (error) throw new Error(`retireFalsePositiveConflict: ${error.message}`);
  if (data === null) {
    logger.warn("knowledge-contradiction: retire missed, row already settled", { conflictId });
    return null;
  }
  return data as KnowledgeConflictRow;
}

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
    .in("status", ["open", "resolved", "dismissed"])
    .order("detected_at", { ascending: false });
  if (error) throw new Error(`findMatchingConflict: ${error.message}`);
  const rows = (data ?? []) as KnowledgeConflictRow[];
  return rows.find((row) => matchConflictRow(row, detected) !== "none") ?? null;
}

/**
 * Refresh an open row's values to the latest detection. The alert
 * stamps stay: a value update refreshes the dashboard card and does
 * not re-ask the owner. Returns null when the row was settled between
 * the match and the write.
 */
export async function updateConflictValues(
  conflictId: string,
  values: DetectedConflict["values"],
  client?: SupabaseClient
): Promise<KnowledgeConflictRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const now = new Date().toISOString();
  const { data, error } = await db
    .from("knowledge_conflicts")
    .update({ values, updated_at: now })
    .eq("id", conflictId)
    .eq("status", "open")
    .select()
    .maybeSingle();
  if (error) throw new Error(`updateConflictValues: ${error.message}`);
  if (data === null) {
    logger.warn("knowledge-contradiction: value update missed, row already settled", { conflictId });
    return null;
  }
  return data as KnowledgeConflictRow;
}

function locationKey(location: ConflictLocation): string {
  return JSON.stringify(location);
}

/**
 * Fold locations a detected value agrees with into the stored value's
 * locations, returning the merged values, or null when the detection
 * adds no location the row does not already carry. Matching is the
 * same pairwise value agreement as matchConflictRow, so a location
 * lands on the one stored cluster its value agrees with; a detected
 * value with no agreeing stored cluster contributes nothing.
 */
function mergeLocationsIntoValues(
  row: KnowledgeConflictRow,
  detected: DetectedConflict
): DetectedConflict["values"] | null {
  let changed = false;
  const merged = (row.values ?? []).map((storedValue) => {
    const match = detected.values.find((candidate) =>
      factValuesAgree(
        {
          kind: detected.kind,
          normalized: candidate.normalized,
          rangeHigh: candidate.rangeHigh,
          unit: candidate.unit
        },
        {
          kind: row.kind,
          normalized: storedValue.normalized,
          rangeHigh: storedValue.rangeHigh,
          unit: storedValue.unit
        }
      )
    );
    if (!match) return storedValue;
    const seen = new Set(storedValue.locations.map(locationKey));
    const extra = match.locations.filter((location) => !seen.has(locationKey(location)));
    if (extra.length === 0) return storedValue;
    changed = true;
    return { ...storedValue, locations: [...storedValue.locations, ...extra] };
  });
  return changed ? merged : null;
}

/**
 * Fold locations a later sweep found for the same disagreement into an
 * open row, without touching the alert stamps and without re-alerting:
 * the disagreement is unchanged, only the list of places stating each
 * value grew, so the owner card names every spot. A detection that adds
 * no new location writes nothing and returns the row as it stands.
 * Open rows only: the update filters on status open, so a settled
 * conflict's locations stay history. A write that misses because the
 * row was settled first is a no-write case, so the row is returned as
 * it stands instead of throwing.
 */
export async function mergeConflictLocations(
  row: KnowledgeConflictRow,
  detected: DetectedConflict,
  client?: SupabaseClient
): Promise<KnowledgeConflictRow> {
  const merged = mergeLocationsIntoValues(row, detected);
  if (merged === null) return row;
  const db = client ?? (await createSupabaseServiceClient());
  const now = new Date().toISOString();
  const { data, error } = await db
    .from("knowledge_conflicts")
    .update({ values: merged, updated_at: now })
    .eq("id", row.id)
    .eq("status", "open")
    .select()
    .maybeSingle();
  if (error) throw new Error(`mergeConflictLocations: ${error.message}`);
  if (data === null) {
    logger.warn("knowledge-contradiction: location merge missed, row already settled", {
      conflictId: row.id
    });
    return row;
  }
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

/**
 * How long a resolution claim lives: about 10 minutes. It must exceed
 * the confirm route's maxDuration, so a confirm still running when its
 * route is killed cannot leave a live claim behind that outlives the
 * attempt, and it must be short enough that a killed confirm stops
 * blocking the conflict soon after. The confirm route sets no
 * maxDuration, so the platform default applies, well under 10 minutes.
 */
const RESOLUTION_CLAIM_TTL_MS = 10 * 60 * 1000;

/**
 * Atomically claim the right to resolve this conflict: stamp the
 * claim columns with the actor and now, only when the row is still
 * open and no live claim is held, and report whether exactly one row
 * was claimed. A claim succeeds when none is held or the existing
 * one is older than the TTL, so a confirm killed between the claim
 * and the record stops blocking the conflict after about 10 minutes.
 * The confirm rewrites only when this returns true, so two confirms
 * overlapping each other cannot rewrite the same locations twice.
 * A lost claim (false) means another confirm holds it, or the row
 * already resolved: the caller rewrites nothing and re-reads the row
 * to tell the two apart.
 */
export async function claimConflictResolution(
  conflictId: string,
  actor: string,
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const now = new Date().toISOString();
  const cutoff = new Date(Date.now() - RESOLUTION_CLAIM_TTL_MS).toISOString();
  const { data, error } = await db
    .from("knowledge_conflicts")
    .update({ resolution_claimed_by: actor, resolution_claimed_at: now, updated_at: now })
    .eq("id", conflictId)
    .eq("status", "open")
    .or(`resolution_claimed_by.is.null,resolution_claimed_at.lt.${cutoff}`)
    .select();
  if (error) throw new Error(`claimConflictResolution: ${error.message}`);
  return (data ?? []).length === 1;
}

/**
 * Release a claim taken by claimConflictResolution after the confirm
 * failed, so the owner can confirm the conflict again. Only releases
 * the claiming actor's own claim and only while the row is still
 * open: a recorded resolution stamps the row resolved right after,
 * and a released claim must never clear a row that already resolved
 * or steal another actor's claim.
 */
export async function releaseConflictResolution(
  conflictId: string,
  actor: string,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { error } = await db
    .from("knowledge_conflicts")
    .update({ resolution_claimed_by: null, resolution_claimed_at: null, updated_at: new Date().toISOString() })
    .eq("id", conflictId)
    .eq("status", "open")
    .eq("resolution_claimed_by", actor);
  if (error) throw new Error(`releaseConflictResolution: ${error.message}`);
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
      resolution_claimed_by: null,
      resolution_claimed_at: null,
      updated_at: now
    })
    .eq("id", conflictId)
    .eq("status", "open")
    // Round 12 (qgE6/qfjh): the mark matches the claim, so the late
    // finisher of a taken claim fails here instead of recording over
    // the winner. The claim is cleared by the same write.
    .eq("resolution_claimed_by", resolution.confirmedBy)
    .select()
    .single();
  if (error) throw new Error(`markConflictResolved: ${error.message}`);
  return data as KnowledgeConflictRow;
}

/**
 * Mark an open conflict dismissed: the owner said both values are
 * right. Nothing in memory, flows, or business settings is rewritten.
 * The claim must match, same as a confirmation, so a late finisher
 * cannot dismiss over a confirm that already won.
 */
export async function markConflictDismissed(
  conflictId: string,
  resolution: ConflictResolution,
  client?: SupabaseClient
): Promise<KnowledgeConflictRow> {
  const db = client ?? (await createSupabaseServiceClient());
  const now = new Date().toISOString();
  const { data, error } = await db
    .from("knowledge_conflicts")
    .update({
      status: "dismissed",
      resolved_at: now,
      resolved_by: resolution.confirmedBy,
      resolution,
      resolution_claimed_by: null,
      resolution_claimed_at: null,
      updated_at: now
    })
    .eq("id", conflictId)
    .eq("status", "open")
    .eq("resolution_claimed_by", resolution.confirmedBy)
    .select()
    .single();
  if (error) throw new Error(`markConflictDismissed: ${error.message}`);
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
      resolution_claimed_at: null,
      resolution_claimed_by: null,
      updated_at: now
    })
    .eq("id", conflictId)
    .in("status", ["resolved", "dismissed"])
    .select()
    .single();
  if (error) throw new Error(`reopenConflict: ${error.message}`);
  return data as KnowledgeConflictRow;
}
