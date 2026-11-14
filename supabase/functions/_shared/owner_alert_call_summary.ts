/**
 * Turn a `customer_called` reason code into what the caller actually said.
 *
 * The voice pipeline already writes the transcript (live, turn by turn) and
 * a short summary (who called, what they wanted, any follow-up still owed).
 * An owner alert that fires while that summary is still being written waits
 * and retries. When the sweep has finished, or the caller's own words are
 * already on the transcript, the alert uses those. It never sends the raw
 * code.
 *
 * Reads stay central. The bridge and the summarize endpoint write the row
 * there, the alert lookback is 6 hours, and the purge keep floor is 72
 * hours, so central still has the call. A box read races the journal and
 * comes back empty for a call that just ended.
 */
import { CALL_SUMMARY_MAX_ATTEMPTS } from "./call_summary_sweep.ts";
import { pickCallerHighlights } from "./ai_flows/contact_said.ts";
import { normalizeNanpToE164 } from "./ai_flows/engine.ts";
import { resolveContactNumbers } from "./contact_context.ts";
import { guardOwnerFacingAlertText } from "./owner_alert_text.ts";

/** How far back an inbound call can still be "the call this alert is about". */
export const CALL_ALERT_LOOKBACK_MS = 6 * 60 * 60 * 1000;

/**
 * Redials in this window are one conversation. A later silent call does not
 * hide an earlier call in which the person actually spoke.
 */
export const CALL_ALERT_BURST_MS = 45 * 60 * 1000;

/** Stop waiting for a summary this long after the call ended (or started, if it has not ended). */
export const CALL_ALERT_WAIT_MS = 15 * 60 * 1000;

/** How soon a waiting alert checks again. The summary sweep runs every 5 minutes. */
export const CALL_ALERT_POLL_MS = 60 * 1000;

const ALERT_CALL_TEXT_MAX = 500;
const CALL_ROW_LIMIT = 8;
/**
 * Last caller turns kept per call. The ask is usually at the end. A shared
 * cap across every transcript kept the greetings and dropped that ask.
 */
const CALLER_TURNS_PER_CALL = 24;

export type AlertCall = {
  id: string;
  direction: string | null;
  startedAt: string | null;
  endedAt: string | null;
  summary: string | null;
  summarizedAt: string | null;
  summaryAttempts: number | null;
  callerTurns: string[];
};

export type CallAlertResolution =
  | { kind: "text"; text: string }
  | { kind: "wait"; resumeAtMs: number }
  | { kind: "fallback" };

type OwnerAlertPrep =
  | { kind: "text"; text: string }
  | { kind: "wait"; resumeAtMs: number };

// deno-lint-ignore no-explicit-any
type AnyClient = any;

const PHONE_KEYS = ["lead_phone", "phone", "caller_e164", "customer_e164"] as const;

function dialable(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (/^\+[1-9]\d{7,14}$/.test(trimmed)) return trimmed;
  // The notify step normalizes "(480) 555-0100" the same way. A strict
  // E.164 check here skipped that number and sent the missing-summary line.
  return normalizeNanpToE164(trimmed) ?? "";
}

function leadPhone(vars: Record<string, unknown>, explicit?: unknown): string {
  // Only the step's own lead phone and the known lead-number vars. A key
  // that merely contains "phone" can be a teammate's number.
  const named = dialable(explicit);
  if (named) return named;
  for (const key of PHONE_KEYS) {
    const phone = dialable(vars[key]);
    if (phone) return phone;
  }
  return "";
}

function clipAlertSentence(text: string): string {
  const trimmed = text.trim().replace(/\s+/g, " ");
  if (trimmed.length <= ALERT_CALL_TEXT_MAX) return trimmed;
  return `${trimmed.slice(0, ALERT_CALL_TEXT_MAX - 3).trimEnd()}...`;
}

function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/** Any caller words, including a bare hello. Enough to stop waiting on the sweep. */
function callerSpoke(call: AlertCall): boolean {
  return call.callerTurns.some((turn) => turn.trim().length > 0);
}

/** More than a greeting. A later "Hello?" must not hide an earlier real ask. */
function callerAsked(call: AlertCall): boolean {
  return call.callerTurns.some((turn) => wordCount(turn) > 2);
}

function textFromCall(call: AlertCall): string {
  const summary = call.summary?.trim() ?? "";
  if (summary) return clipAlertSentence(summary);
  // The words only. Alert templates already say "They said:", and a second
  // "They called. They said:" inside the quotes reads as a doubled sentence.
  const highlights = pickCallerHighlights(call.callerTurns, 3);
  return clipAlertSentence(highlights.join(" "));
}

/** A summary is still expected: the call is open, or it ended recently and the sweep has not finished. */
export function callSummaryPending(call: AlertCall, nowMs: number): boolean {
  if (call.summary?.trim()) return false;
  if (callerSpoke(call)) return false;
  if (call.summarizedAt) return false;
  if ((call.summaryAttempts ?? 0) >= CALL_SUMMARY_MAX_ATTEMPTS) return false;
  const anchor = call.endedAt ?? call.startedAt;
  if (!anchor) return false;
  const at = Date.parse(anchor);
  if (!Number.isFinite(at)) return false;
  const age = nowMs - at;
  return age >= 0 && age < CALL_ALERT_WAIT_MS;
}

/**
 * Pick the call this alert should describe.
 *
 * Inbound only: an outbound cadence summary is what we said, not what they
 * asked. The newest inbound call wins when the caller spoke or it is the
 * only record. A silent redial inside the burst yields to the earlier call
 * where they actually talked. A later "Hello?" is a greeting, not that ask.
 * A call that is still open, with nothing written yet, waits.
 */
function startedMs(call: AlertCall): number | null {
  if (!call.startedAt) return null;
  const started = Date.parse(call.startedAt);
  return Number.isFinite(started) ? started : null;
}

export function resolveCallAlert(calls: readonly AlertCall[], nowMs: number): CallAlertResolution {
  const inbound = calls
    .flatMap((call) => {
      if (call.direction === "outbound") return [];
      const started = startedMs(call);
      if (started === null) return [];
      const age = nowMs - started;
      if (age < -60_000 || age > CALL_ALERT_LOOKBACK_MS) return [];
      return [{ call, started }];
    })
    .sort((a, b) => b.started - a.started);

  if (inbound.length === 0) return { kind: "fallback" };

  const newest = inbound[0];
  // An open call still waits, even when an earlier call already has an ask.
  // What they say on this call is not on file yet.
  if (callSummaryPending(newest.call, nowMs)) {
    return { kind: "wait", resumeAtMs: nowMs + CALL_ALERT_POLL_MS };
  }

  const burst = inbound.filter((item) => newest.started - item.started <= CALL_ALERT_BURST_MS);
  // A real ask, then any caller words (including yes/no and hello), then a
  // summary with no caller words. A silent redial's summary must not hide
  // an earlier call of short answers.
  const chosen =
    burst.find((item) => callerAsked(item.call)) ??
    burst.find((item) => callerSpoke(item.call)) ??
    burst.find((item) => Boolean(item.call.summary?.trim()));
  if (!chosen) return { kind: "fallback" };
  return { kind: "text", text: textFromCall(chosen.call) };
}

type TranscriptRow = {
  id: string;
  direction: string | null;
  started_at: string | null;
  ended_at: string | null;
  summary: string | null;
  summarized_at: string | null;
  summary_attempts: number | null;
};

type TurnRow = {
  transcript_id: string;
  content: string | null;
  turn_index: number | null;
};

async function loadCallsForOwnerAlert(
  supabase: AnyClient,
  businessId: string,
  phone: string,
  nowMs: number
): Promise<AlertCall[]> {
  const numbers = await resolveContactNumbers(supabase, businessId, phone);
  const sinceIso = new Date(nowMs - CALL_ALERT_LOOKBACK_MS).toISOString();
  // Inbound (and rows with no direction) only. caller_e164 is the customer
  // on outbound cadence calls too, and those would fill CALL_ROW_LIMIT
  // before the inbound call this alert is about. A neq filter drops nulls,
  // so null direction is included with an explicit is.null arm.
  const calls = await supabase
    .from("voice_call_transcripts")
    .select(
      "id, direction, started_at, ended_at, summary, summarized_at, summary_attempts"
    )
    .eq("business_id", businessId)
    .in("caller_e164", numbers)
    .or("direction.eq.inbound,direction.is.null")
    .is("deleted_at", null)
    .gte("started_at", sinceIso)
    .order("started_at", { ascending: false })
    .limit(CALL_ROW_LIMIT);
  if (calls.error) {
    console.error("owner alert call summary: transcripts", calls.error);
    return [];
  }
  const rows = (calls.data ?? []) as TranscriptRow[];
  if (rows.length === 0) return [];

  const turnsById = new Map<string, Array<{ index: number; content: string }>>();
  for (const row of rows) {
    // The tail of this call only. One shared page ordered by turn_index
    // across every transcript kept the hellos and cut off the ask.
    const turns = await supabase
      .from("voice_call_transcript_turns")
      .select("content, turn_index")
      .eq("transcript_id", row.id)
      .eq("role", "caller")
      .order("turn_index", { ascending: false })
      .limit(CALLER_TURNS_PER_CALL);
    if (turns.error) {
      console.error("owner alert call summary: turns", turns.error);
      continue;
    }
    const list: Array<{ index: number; content: string }> = [];
    for (const turn of (turns.data ?? []) as TurnRow[]) {
      const content = turn.content?.trim() ?? "";
      if (!content) continue;
      list.push({ index: turn.turn_index ?? 0, content });
    }
    turnsById.set(row.id, list);
  }

  return rows.map((row) => ({
    id: row.id,
    direction: row.direction,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    summary: row.summary,
    summarizedAt: row.summarized_at,
    summaryAttempts: row.summary_attempts,
    callerTurns: (turnsById.get(row.id) ?? [])
      .sort((a, b) => a.index - b.index)
      .map((turn) => turn.content)
  }));
}

/**
 * Prepare one owner-alert body. A `customer_called` token is replaced with
 * the call summary or the caller's words. When that text is not written yet,
 * the caller should defer and retry. Every other reason code is rewritten
 * here too, so a later channel cannot leak it.
 */
export async function prepareOwnerAlertMessage(
  supabase: AnyClient,
  args: {
    businessId: string;
    vars: Record<string, unknown>;
    /** The notify step's own lead phone, already the number the alert is about. */
    phone?: unknown;
    from?: unknown;
    message: string;
    nowMs?: number;
    skipLookup?: boolean;
  }
): Promise<OwnerAlertPrep> {
  const nowMs = args.nowMs ?? Date.now();
  const needsCall = /\bcustomer_called\b/i.test(args.message);
  if (!needsCall || args.skipLookup) {
    return { kind: "text", text: guardOwnerFacingAlertText(args.message) };
  }
  const vars: Record<string, unknown> = { ...args.vars };
  const fromPhone = dialable(args.from);
  if (!leadPhone(vars, args.phone) && fromPhone) vars.lead_phone = fromPhone;
  const phone = leadPhone(vars, args.phone);
  if (!phone) return { kind: "text", text: guardOwnerFacingAlertText(args.message) };
  try {
    const calls = await loadCallsForOwnerAlert(supabase, args.businessId, phone, nowMs);
    const resolved = resolveCallAlert(calls, nowMs);
    if (resolved.kind === "wait") return resolved;
    const callText = resolved.kind === "text" ? resolved.text : undefined;
    return {
      kind: "text",
      text: guardOwnerFacingAlertText(args.message, { customer_called: callText })
    };
  } catch (err) {
    console.error("prepareOwnerAlertMessage", err);
    return { kind: "text", text: guardOwnerFacingAlertText(args.message) };
  }
}
