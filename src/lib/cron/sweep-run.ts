/**
 * Durable outcome recording for the cron sweep fleet.
 *
 * Background (verified against production on 2026-08-08): pg_net's http_post
 * is asynchronous, so pg_cron finishes in milliseconds and
 * cron.job_run_details says "succeeded" no matter how the sweep actually
 * went. The only real record was net._http_response, retained ~6h with no
 * job column. Nothing watched it, so a sweep that answered HTTP 200 with a
 * full errors[] array looked identical to a clean run.
 *
 * Every cron-driven route now calls recordSweepRun when it finishes, writing
 * one public.cron_sweep_runs row. Two properties the watchdog depends on:
 *
 *  - A row is written on BOTH paths, success and thrown. That makes an
 *    ok=false row mean "the sweep ran and blew up" and error_count > 0 on an
 *    ok=true row mean "it ran and part of the work failed" (the silent-200
 *    case), which nothing could distinguish before.
 *  - A row is inserted at ENTRY (withSweepRun) and updated at the end, so a
 *    sweep killed by a timeout still leaves its start row behind, marked
 *    ok=false with SWEEP_RUN_STARTED_MESSAGE. A MISSING row now means
 *    "never started" (the start insert itself failed, or the function never
 *    got that far); a row carrying the start message means "started but
 *    killed before the finish write". Before this change a killed sweep left
 *    no row at all (KYP term-renewal sweep, Nov 27 2026: the 30-minute
 *    Vercel cap killed the function and there was no row to show for it),
 *    so absence was ambiguous between "never ran" and "ran and died".
 *
 * The pure row builder is split from the IO so the 100% coverage gate can
 * reach every branch without a database.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logger";

/**
 * A fleet-wide sweep can fail once per tenant, so an unbounded errors[] would
 * write megabytes on a bad night. Keep enough to diagnose, drop the rest, and
 * record the true count separately in error_count so the cap never hides the
 * scale of a failure.
 */
export const SWEEP_ERRORS_MAX = 25;

/** Individual error entries are truncated to keep one row small. */
export const SWEEP_ERROR_TEXT_MAX = 500;

/**
 * The error a start row carries until the finish write replaces it. A row
 * still carrying this message when the watchdog reads it is a run that
 * started and was killed (timeout, crash, deploy) before it could finish.
 * Exported so the watchdog reader can tell a placeholder row from a real
 * crash: a latest row carrying only this message means "started, outcome
 * unknown", never "threw".
 */
export const SWEEP_RUN_STARTED_MESSAGE =
  "run started; no finish recorded (killed before the finish write)";

/** Result keys that are not part of the "what did it count" summary. */
const NON_SUMMARY_KEYS = new Set(["errors", "failures", "durationMs"]);

/**
 * Header the Edge cron bridges stamp with their own function name, so a run
 * can say who invoked it.
 *
 * Needed because the cron bearer is not exclusive to pg_cron. The Meta
 * webhook kicks /api/internal/messenger-worker fire-and-forget on every
 * inbound message using the same INTERNAL_CRON_SECRET
 * (src/app/api/webhooks/meta/route.ts). Without a source, a busy Messenger
 * day would keep writing messenger-worker rows while its per-minute cron job
 * was dead, and the watchdog would never report the one sweep whose entire
 * purpose is being a retry net.
 *
 * This is attribution, not authorisation. It does not need to be
 * unforgeable: the bearer is already the security boundary, and the only
 * callers that send this header are our own bridges.
 */
export const CRON_SOURCE_HEADER = "x-cron-job";

/** Recorded when the caller was not one of the Edge cron bridges. */
export const DIRECT_SOURCE = "direct";

export type SweepRunInput = {
  /**
   * Route segment under src/app/api/internal/, e.g. "analytics-snapshot-sweep".
   * tests/cron-sweep-run-coverage.test.ts pins this to the directory name.
   */
  sweep: string;
  /** Edge bridge name from CRON_SOURCE_HEADER, or "direct". */
  source?: string;
  /** Date.now() captured at route entry. */
  startedAt: number;
  /** The route's own measured duration, the same number it returns. */
  durationMs: number;
  /** False when the sweep threw. */
  ok: boolean;
  /** The sweep's result body, when it produced one. */
  result?: unknown;
  /** The thrown value, when it did not. */
  error?: unknown;
};

export type SweepRunRow = {
  sweep: string;
  started_at: string;
  finished_at: string;
  duration_ms: number;
  ok: boolean;
  error_count: number;
  errors: string[];
  summary: Record<string, unknown>;
  source: string;
};

/** One error entry as short readable text, whatever shape the sweep used. */
function errorText(value: unknown): string {
  if (typeof value === "string") return value.slice(0, SWEEP_ERROR_TEXT_MAX);
  if (value instanceof Error) return value.message.slice(0, SWEEP_ERROR_TEXT_MAX);
  try {
    return JSON.stringify(value).slice(0, SWEEP_ERROR_TEXT_MAX);
  } catch {
    // Circular or otherwise unserialisable: never let a weird error value
    // cost us the whole row.
    return String(value).slice(0, SWEEP_ERROR_TEXT_MAX);
  }
}

/**
 * Pull the failure list out of a sweep result body.
 *
 * The fleet is not consistent about the key: most sweeps return `errors`,
 * the VPS and dispatch ones return `failures`, and a few return both. Both
 * are read and concatenated rather than picking a winner, because a sweep
 * that carries both uses them for different things.
 */
export function extractSweepErrors(result: unknown): unknown[] {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return [];
  const body = result as Record<string, unknown>;
  const out: unknown[] = [];
  if (Array.isArray(body.errors)) out.push(...body.errors);
  if (Array.isArray(body.failures)) out.push(...body.failures);
  return out;
}

/** Everything the sweep counted, minus the error lists and its own timing. */
export function extractSweepSummary(result: unknown): Record<string, unknown> {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(result as Record<string, unknown>)) {
    if (!NON_SUMMARY_KEYS.has(key)) out[key] = value;
  }
  return out;
}

/**
 * Shape one cron_sweep_runs row. Pure: finished_at is derived from
 * startedAt + durationMs rather than a fresh clock read, so the row's own
 * arithmetic is consistent and the function is trivially testable.
 */
export function buildSweepRunRow(input: SweepRunInput): SweepRunRow {
  const raw = input.ok
    ? extractSweepErrors(input.result)
    : [input.error === undefined ? "sweep threw a non-Error value" : input.error];
  return {
    sweep: input.sweep,
    started_at: new Date(input.startedAt).toISOString(),
    finished_at: new Date(input.startedAt + input.durationMs).toISOString(),
    duration_ms: input.durationMs,
    ok: input.ok,
    // The true count, before the cap below, so a capped list never
    // under-reports how bad the run was.
    error_count: raw.length,
    errors: raw.slice(0, SWEEP_ERRORS_MAX).map(errorText),
    summary: input.ok ? extractSweepSummary(input.result) : {},
    source: input.source ?? DIRECT_SOURCE
  };
}

/**
 * The success/error envelope every internal route answers with
 * (@/lib/api-response): successResponse -> {ok:true, data}, errorResponse ->
 * {ok:false, error:{code,message}}.
 */
export type ParsedSweepBody = {
  ok: boolean;
  result?: unknown;
  error?: unknown;
};

/**
 * Read a sweep's own answer back out of the Response it is about to return.
 *
 * Deliberately forgiving. A route that answered with something unparseable
 * still ran, and losing the row would look to the watchdog exactly like the
 * sweep never happening, which is a far worse lie than an empty summary.
 */
export function parseSweepBody(status: number, text: string): ParsedSweepBody {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: status < 400, error: status < 400 ? undefined : text.slice(0, SWEEP_ERROR_TEXT_MAX) };
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: status < 400 };
  }
  const envelope = body as Record<string, unknown>;
  // Both signals must agree. A 500 carrying a stale ok:true, or a 200 whose
  // envelope says ok:false, is a failure either way.
  const ok = envelope.ok === true && status < 400;
  return {
    ok,
    result: envelope.data,
    error: ok ? undefined : (envelope.error ?? text.slice(0, SWEEP_ERROR_TEXT_MAX))
  };
}

/**
 * Wrap a cron route handler so every run lands in public.cron_sweep_runs.
 *
 * Used as `export const POST = withSweepRun("<route>", runSweep)` rather than
 * by editing each handler body, because the 22 pass-through routes measure
 * themselves inconsistently (some compute durationMs, some do not, some have
 * several return points). One wrapper gives all of them the same row, and
 * gives tests/cron-sweep-run-coverage.test.ts a single thing to enforce.
 *
 * The row is inserted at entry and updated at the end (by the id the start
 * insert returns), so a function killed mid-run still leaves a row behind
 * carrying SWEEP_RUN_STARTED_MESSAGE. When the start insert yields no id,
 * the finish falls back to a plain insert, so the run is still recorded.
 *
 * Three behaviours worth stating outright:
 *
 *  - 401/403 are NOT recorded. Those are a bad cron bearer, so recording
 *    them would let any unauthenticated prod probe fabricate sweep runs and
 *    mask a genuinely missing one. The start row is deleted best-effort so
 *    a probe leaves nothing behind.
 *  - A handler that throws is recorded and then rethrown unchanged. The
 *    framework still produces its own 500; this only makes sure the blow-up
 *    is not silent.
 *  - Recording never throws and never rejects: a bookkeeping failure must
 *    not fail the sweep that already did its work, and must not be able to
 *    fabricate the "missing row" the watchdog reads as an outage. A failed
 *    write is logged loudly instead.
 */
export function withSweepRun(
  sweep: string,
  handler: (request: Request) => Promise<Response>
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    const startedAt = Date.now();
    const source = request.headers.get(CRON_SOURCE_HEADER)?.trim() || DIRECT_SOURCE;
    const runId = await recordSweepRunStart({ sweep, source, startedAt });
    let response: Response;
    try {
      response = await handler(request);
    } catch (err) {
      await finishSweepRun(runId, {
        sweep,
        source,
        startedAt,
        durationMs: Date.now() - startedAt,
        ok: false,
        error: err
      });
      throw err;
    }
    const durationMs = Date.now() - startedAt;
    if (response.status === 401 || response.status === 403) {
      if (runId != null) await deleteSweepRun(runId);
      return response;
    }

    // Clone before reading: the caller still needs an unconsumed body.
    let text = "";
    try {
      text = await response.clone().text();
    } catch (err) {
      logger.warn("withSweepRun could not read the sweep response body", {
        sweep,
        error: err instanceof Error ? err.message : String(err)
      });
    }
    const parsed = parseSweepBody(response.status, text);
    await finishSweepRun(runId, {
      sweep,
      source,
      startedAt,
      durationMs,
      ok: parsed.ok,
      result: parsed.result,
      error: parsed.error
    });
    return response;
  };
}

/**
 * Finish a run: update the start row when one was recorded, otherwise fall
 * back to a plain insert so the run is still recorded.
 */
async function finishSweepRun(runId: number | null, input: SweepRunInput): Promise<void> {
  if (runId != null) {
    await updateSweepRun(runId, input);
  } else {
    await recordSweepRun(input);
  }
}

/**
 * Insert the start row for a run: ok=false, a single "no finish recorded"
 * error, finished_at equal to started_at (duration 0). Returns the new row's
 * id, or null when the insert failed (the wrapper then falls back to a plain
 * insert at the end). Never throws and never rejects.
 */
async function recordSweepRunStart(input: {
  sweep: string;
  source?: string;
  startedAt: number;
}): Promise<number | null> {
  const row = buildSweepRunRow({
    sweep: input.sweep,
    source: input.source,
    startedAt: input.startedAt,
    durationMs: 0,
    ok: false,
    error: SWEEP_RUN_STARTED_MESSAGE
  });
  try {
    const supabase = await createSupabaseServiceClient();
    const { data, error } = await supabase
      .from("cron_sweep_runs")
      .insert(row)
      .select("id")
      .single();
    if (error) {
      logger.error("recordSweepRunStart insert failed", {
        sweep: input.sweep,
        error: error.message
      });
      return null;
    }
    const id = (data as { id?: unknown } | null)?.id;
    return typeof id === "number" ? id : null;
  } catch (err) {
    logger.error("recordSweepRunStart threw", {
      sweep: input.sweep,
      error: err instanceof Error ? err.message : String(err)
    });
    return null;
  }
}

/**
 * Replace a start row with the run's final outcome. Never throws and never
 * rejects; on failure the start row stays as the honest "no finish recorded"
 * record rather than a second finish row being inserted alongside it.
 */
async function updateSweepRun(runId: number, input: SweepRunInput): Promise<void> {
  const row = buildSweepRunRow(input);
  try {
    const supabase = await createSupabaseServiceClient();
    const { error } = await supabase.from("cron_sweep_runs").update(row).eq("id", runId);
    if (error) {
      logger.error("updateSweepRun update failed", {
        sweep: input.sweep,
        error: error.message
      });
    }
  } catch (err) {
    logger.error("updateSweepRun threw", {
      sweep: input.sweep,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

/**
 * Remove a start row, used when the handler answered 401/403 (a rejected
 * cron bearer must not fabricate a run). Never throws and never rejects.
 */
async function deleteSweepRun(runId: number): Promise<void> {
  try {
    const supabase = await createSupabaseServiceClient();
    const { error } = await supabase.from("cron_sweep_runs").delete().eq("id", runId);
    if (error) {
      logger.error("deleteSweepRun delete failed", {
        error: error.message
      });
    }
  } catch (err) {
    logger.error("deleteSweepRun threw", {
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

/**
 * Write the run to public.cron_sweep_runs. Never throws and never rejects:
 * a bookkeeping failure must not fail the sweep that already did its work,
 * and must not be able to fabricate the "missing row" the watchdog reads as
 * an outage. A failed write is logged loudly instead.
 */
export async function recordSweepRun(input: SweepRunInput): Promise<void> {
  const row = buildSweepRunRow(input);
  try {
    const supabase = await createSupabaseServiceClient();
    const { error } = await supabase.from("cron_sweep_runs").insert(row);
    if (error) {
      logger.error("recordSweepRun insert failed", {
        sweep: input.sweep,
        error: error.message
      });
    }
  } catch (err) {
    logger.error("recordSweepRun threw", {
      sweep: input.sweep,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}
