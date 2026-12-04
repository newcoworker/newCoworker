/**
 * Do-not-contact sweep. Every 5 minutes (see
 * 20261013065141_contact_do_not_contact.sql) this scans recently completed
 * calls that have not been classified yet and posts each one to
 * /api/internal/do-not-contact.
 *
 * All tiers. A starter tenant's follow-up calls can still annoy someone, so
 * this does not share the call-summary tier gate or its time budget. The
 * cron hits the same Edge function with body {"job":"do_not_contact"}.
 *
 * The transcript read stays here, on the edge, over calls that ended within
 * 48 hours. That is inside the residency purge keep window, same posture as
 * the call-summary sweep. The Next route classifies the text it is handed
 * and never reads voice_call_transcripts itself.
 */

import {
  DO_NOT_CONTACT_MAX_ATTEMPTS,
  applyDoNotContact,
  clampForDoNotContact,
  isDialableE164,
  matchSpokenOptOut
} from "./do_not_contact.ts";

// deno-lint-ignore no-explicit-any
export type DoNotContactSweepClient = any;

type Rows = { data: unknown; error: { message: string } | null };

/** Only calls that ended within this window are eligible (no mass backfill). */
export const DO_NOT_CONTACT_SWEEP_WINDOW_HOURS = 48;

/** Hard cap on dispatches per sweep run. */
export const DO_NOT_CONTACT_SWEEP_BATCH = 6;

/**
 * Stop starting new dispatches after this long. One in-flight call can still
 * run up to the route's 15s maxDuration, so the worst case stays inside the
 * 120s pg_net timeout.
 */
export const DO_NOT_CONTACT_SWEEP_BUDGET_MS = 40_000;

type Candidate = {
  id: string;
  business_id: string;
  caller_e164: string;
  dnc_attempts: number;
};

export type DoNotContactSweepResult = {
  scanned: number;
  dispatched: number;
  flagged: number;
  clear: number;
  skipped: number;
  failed: number;
  deferred: number;
};

function asRows(data: unknown): Record<string, unknown>[] {
  return Array.isArray(data) ? (data as Record<string, unknown>[]) : [];
}

function formatLines(data: unknown): string {
  const lines: string[] = [];
  for (const row of asRows(data)) {
    const text = typeof row.content === "string" ? row.content.trim() : "";
    if (!text) continue;
    const role = row.role === "caller" ? "Caller" : "Assistant";
    lines.push(`${role}: ${text}`);
  }
  return lines.join("\n");
}

/** The caller's own words, one line per turn, in order. */
function callerLines(data: unknown): string[] {
  const lines: string[] = [];
  for (const row of asRows(data)) {
    if (row.role !== "caller") continue;
    const text = typeof row.content === "string" ? row.content.trim() : "";
    if (!text) continue;
    lines.push(text);
  }
  return lines;
}

async function stamp(
  client: DoNotContactSweepClient,
  id: string,
  nowIso: string
): Promise<void> {
  const { error } = (await client
    .from("voice_call_transcripts")
    .update({ dnc_checked_at: nowIso })
    .eq("id", id)) as Rows;
  if (error) console.error("do_not_contact stamp", error.message);
}

export async function processDoNotContactSweep(
  client: DoNotContactSweepClient,
  opts: {
    platformBaseUrl: string;
    platformBearer: string;
    batchLimit?: number;
    timeBudgetMs?: number;
    fetchFn?: typeof fetch;
    nowMs?: number;
    clock?: () => number;
    nowIso?: string;
  }
): Promise<DoNotContactSweepResult> {
  const batchLimit = opts.batchLimit ?? DO_NOT_CONTACT_SWEEP_BATCH;
  const timeBudgetMs = opts.timeBudgetMs ?? DO_NOT_CONTACT_SWEEP_BUDGET_MS;
  const startedAtMs = opts.nowMs ?? Date.now();
  const clock = opts.clock ?? Date.now;
  const nowIso = opts.nowIso ?? new Date(startedAtMs).toISOString();
  const cutoffIso = new Date(
    startedAtMs - DO_NOT_CONTACT_SWEEP_WINDOW_HOURS * 3_600_000
  ).toISOString();

  const { data, error } = (await client
    .from("voice_call_transcripts")
    .select("id, business_id, caller_e164, dnc_attempts")
    .eq("status", "completed")
    .is("dnc_checked_at", null)
    .lt("dnc_attempts", DO_NOT_CONTACT_MAX_ATTEMPTS)
    .gte("ended_at", cutoffIso)
    .order("ended_at", { ascending: false })
    .limit(batchLimit)) as Rows;
  if (error) throw new Error(`do_not_contact_scan: ${error.message}`);

  const rows: Candidate[] = [];
  for (const row of asRows(data)) {
    if (row == null || typeof row.id !== "string" || typeof row.business_id !== "string") continue;
    rows.push({
      id: row.id,
      business_id: row.business_id,
      caller_e164: typeof row.caller_e164 === "string" ? row.caller_e164 : "",
      dnc_attempts: typeof row.dnc_attempts === "number" ? row.dnc_attempts : 0
    });
  }

  const doFetch = opts.fetchFn ?? fetch;
  const endpoint = `${opts.platformBaseUrl.replace(/\/$/, "")}/api/internal/do-not-contact`;
  let dispatched = 0;
  let flagged = 0;
  let clear = 0;
  let skipped = 0;
  let failed = 0;
  let deferred = 0;

  for (let i = 0; i < rows.length; i++) {
    if (clock() - startedAtMs >= timeBudgetMs) {
      deferred = rows.length - i;
      break;
    }
    const row = rows[i];
    const nextAttempts = row.dnc_attempts + 1;
    const exhausted = nextAttempts >= DO_NOT_CONTACT_MAX_ATTEMPTS;
    const claimed = (await client
      .from("voice_call_transcripts")
      .update({ dnc_attempts: nextAttempts })
      .eq("id", row.id)
      .eq("dnc_attempts", row.dnc_attempts)
      .is("dnc_checked_at", null)
      .select("id")) as Rows;
    if (claimed.error) {
      console.error("do_not_contact claim", claimed.error.message);
      failed += 1;
      continue;
    }
    if (asRows(claimed.data).length === 0) {
      skipped += 1;
      continue;
    }

    const markClear = async (): Promise<void> => {
      await stamp(client, row.id, nowIso);
      clear += 1;
    };

    if (!isDialableE164(row.caller_e164)) {
      await markClear();
      continue;
    }

    const turns = (await client
      .from("voice_call_transcript_turns")
      .select("role, content")
      .eq("transcript_id", row.id)
      .order("turn_index", { ascending: true })) as Rows;
    if (turns.error) {
      console.error("do_not_contact turns", turns.error.message);
      if (exhausted) await stamp(client, row.id, nowIso);
      failed += 1;
      continue;
    }
    const text = formatLines(turns.data);
    if (!text) {
      await markClear();
      continue;
    }

    // A spoken opt-out is as explicit as a texted STOP: flag it here, on
    // the caller's own words only, and skip the model dispatch entirely.
    const spoken = matchSpokenOptOut(callerLines(turns.data).join("\n"));
    if (spoken.matched) {
      try {
        const applied = await applyDoNotContact(client, {
          businessId: row.business_id,
          phoneE164: row.caller_e164,
          source: "voice_call",
          sourceId: row.id,
          quote: spoken.quote,
          reason: "spoken opt-out on call"
        });
        if (!applied.ok) {
          console.error("do_not_contact spoken opt-out", applied.reason);
          if (exhausted) await stamp(client, row.id, nowIso);
          failed += 1;
          continue;
        }
      } catch (err) {
        console.error(
          "do_not_contact spoken opt-out",
          err instanceof Error ? err.message : String(err)
        );
        if (exhausted) await stamp(client, row.id, nowIso);
        failed += 1;
        continue;
      }
      await stamp(client, row.id, nowIso);
      flagged += 1;
      continue;
    }

    dispatched += 1;
    try {
      const res = await doFetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${opts.platformBearer}`
        },
        body: JSON.stringify({
          source: "voice_call",
          businessId: row.business_id,
          transcriptId: row.id,
          callerE164: row.caller_e164,
          text: clampForDoNotContact(text)
        })
      });
      if (!res.ok) {
        if (exhausted) await stamp(client, row.id, nowIso);
        failed += 1;
        continue;
      }
      const json = (await res.json()) as {
        ok?: unknown;
        data?: { terminal?: unknown; flagged?: unknown };
      };
      const terminal = json.ok === true && json.data?.terminal === true;
      const wasFlagged = json.ok === true && json.data?.flagged === true;
      if (terminal || exhausted) await stamp(client, row.id, nowIso);
      if (wasFlagged) flagged += 1;
      else if (terminal) clear += 1;
      else failed += 1;
    } catch (err) {
      console.error(
        "do_not_contact dispatch",
        err instanceof Error ? err.message : String(err)
      );
      if (exhausted) await stamp(client, row.id, nowIso);
      failed += 1;
    }
  }

  return {
    scanned: rows.length,
    dispatched,
    flagged,
    clear,
    skipped,
    failed,
    deferred
  };
}
