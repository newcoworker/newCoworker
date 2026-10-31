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
  circuitRpcView,
  type CircuitRpcDb
} from "../../../supabase/functions/_shared/ai_flows/calendar_circuit";

type CircuitDb = CircuitRpcDb;

function configured(): boolean {
  return Boolean(
    process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() && process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()
  );
}

async function callCircuit(
  db: CircuitDb,
  businessId: string,
  op: "failure" | "success" | "probe_finish",
  calendarKey: string,
  now: Date
) {
  const { data, error } = await db.rpc("record_calendar_circuit", {
    p_business_id: businessId,
    p_op: op,
    p_calendar_key: calendarKey,
    p_now: now.toISOString()
  });
  if (error) throw new Error(error.message);
  return circuitRpcView(data);
}

async function logCircuitEdge(
  businessId: string,
  outcome: { opened: boolean; closed: boolean; openUntil: string | null; failureCount: number }
): Promise<void> {
  if (outcome.opened) {
    await recordSystemLog({
      businessId,
      source: "aiflow",
      level: "error",
      event: "calendar_circuit_opened",
      message:
        "Calendar checks for this business are failing, so bulk and drip runs are waiting together.",
      payload: {
        open_until: outcome.openUntil,
        failure_count: outcome.failureCount
      }
    });
  } else if (outcome.closed) {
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
    const outcome = await callCircuit(db, businessId, "probe_finish", "probe", now);
    if (!outcome.changed) return;
    await logCircuitEdge(businessId, outcome);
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
    const outcome = await callCircuit(
      db,
      businessId,
      ok ? "success" : "failure",
      calendarKey,
      now
    );
    if (!outcome.changed) return;
    await logCircuitEdge(businessId, outcome);
  } catch (err) {
    logger.warn("calendar circuit: record failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}
