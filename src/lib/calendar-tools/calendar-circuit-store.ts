/**
 * Persist the calendar circuit breaker and page when it opens or closes.
 *
 * The pre-send snapshot calls this after a live provider read. Bulk runs
 * read the same row from the worker and wait together. A missing row is
 * a closed breaker.
 */
import { logger } from "@/lib/logger";
import { recordSystemLog } from "@/lib/db/system-logs";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  circuitViewFromRow,
  emptyCircuit,
  noteCircuitFailure,
  noteCircuitSuccess,
  noteProbeFinished,
  type CircuitView
} from "../../../supabase/functions/_shared/ai_flows/calendar_circuit";

type QueryError = { message: string } | null;

type CircuitDb = {
  from: (table: string) => {
    select: (columns: string) => {
      eq: (column: string, value: string) => {
        maybeSingle: () => Promise<{ data: unknown; error: QueryError }>;
      };
    };
    upsert: (
      row: Record<string, unknown>,
      opts: { onConflict: string }
    ) => Promise<{ error: QueryError }>;
  };
};

const COLUMNS =
  "state, failure_count, window_started_at, open_until, probe_id, probe_until, failing_key";

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

function rowToWrite(businessId: string, row: CircuitView, now: Date): Record<string, unknown> {
  return {
    business_id: businessId,
    state: row.state,
    failure_count: row.failureCount,
    window_started_at: iso(row.windowStartedAtMs),
    opened_at: row.state === "open" ? now.toISOString() : null,
    open_until: iso(row.openUntilMs),
    probe_id: row.probeId,
    probe_until: iso(row.probeUntilMs),
    failing_key: row.failingKey,
    updated_at: now.toISOString()
  };
}

function configured(): boolean {
  return Boolean(
    process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() && process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()
  );
}

async function loadRow(db: CircuitDb, businessId: string): Promise<CircuitView> {
  const { data, error } = await db
    .from("calendar_circuit_breakers")
    .select(COLUMNS)
    .eq("business_id", businessId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return circuitViewFromRow(data) ?? emptyCircuit();
}

async function persistCircuitOutcome(
  db: CircuitDb,
  businessId: string,
  row: CircuitView,
  now: Date,
  opened: boolean,
  closed: boolean
): Promise<void> {
  const { error } = await db
    .from("calendar_circuit_breakers")
    .upsert(rowToWrite(businessId, row, now), { onConflict: "business_id" });
  if (error) throw new Error(error.message);
  if (opened) {
    await recordSystemLog({
      businessId,
      source: "aiflow",
      level: "error",
      event: "calendar_circuit_opened",
      message:
        "Calendar checks for this business are failing, so bulk and drip runs are waiting together.",
      payload: { open_until: iso(row.openUntilMs), failure_count: row.failureCount }
    });
  } else if (closed) {
    await recordSystemLog({
      businessId,
      source: "aiflow",
      level: "info",
      event: "calendar_circuit_closed",
      message: "Calendar checks for this business are working again, so bulk and drip runs can proceed.",
      payload: {}
    });
  }
}

/**
 * After a probe has read every calendar, close the breaker if it is still
 * half-open. A failure during the probe already reopened it. A success on
 * the failing key already closed it. What remains is a probe that never
 * saw that key.
 */
export async function finishCalendarCircuitProbe(businessId: string, now = new Date()): Promise<void> {
  if (!configured()) return;
  try {
    const db = (await createSupabaseServiceClient()) as unknown as CircuitDb;
    const current = await loadRow(db, businessId);
    const next = noteProbeFinished(current);
    if (!next.changed) return;
    await persistCircuitOutcome(db, businessId, next.row, now, false, next.closed);
  } catch (err) {
    logger.warn("calendar circuit: probe finish failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

/**
 * Record one live calendar read. Best-effort: a log or table hiccup must
 * not fail the precheck that already has its answer.
 */
export async function noteCalendarCircuitOutcome(
  businessId: string,
  ok: boolean,
  calendarKey: string,
  now = new Date()
): Promise<void> {
  if (!configured()) return;
  try {
    const db = (await createSupabaseServiceClient()) as unknown as CircuitDb;
    const current = await loadRow(db, businessId);
    if (ok) {
      const next = noteCircuitSuccess(current, calendarKey);
      if (!next.changed) return;
      await persistCircuitOutcome(db, businessId, next.row, now, false, next.closed);
    } else {
      const next = noteCircuitFailure(current, now.getTime(), calendarKey);
      if (!next.changed) return;
      await persistCircuitOutcome(
        db,
        businessId,
        next.row,
        now,
        next.opened && current.state !== "open",
        false
      );
    }
  } catch (err) {
    logger.warn("calendar circuit: record failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}
