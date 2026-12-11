/**
 * AI call summary + sentiment generator (Standard/Enterprise perk).
 *
 * Runs one Gemini Flash JSON call over a completed voice transcript and
 * persists `summary` / `sentiment` / `summarized_at` on the
 * `voice_call_transcripts` row. Spend is metered into the tenant's shared AI
 * budget via meterGeminiSpendForBusiness (surface "call_summary"), same pool
 * the billing page shows.
 *
 * Call chain:
 *   pg_cron → Edge `call-summary-sweep` (scan + tier filter)
 *           → /api/internal/summarize-call (this module)
 *
 * Terminal-vs-retry contract (the sweep re-dispatches rows whose
 * `summarized_at` is NULL and `summary_attempts` is under its cap):
 *   - success            → summary/sentiment set, summarized_at set (terminal)
 *   - empty transcript   → summarized_at set, summary stays NULL (terminal,
 *                          nothing will ever appear in an empty call)
 *   - transient failure  → summary_error set; the row already consumed one
 *                          summary_attempts at claim time, so it retries
 *                          until the sweep's attempt cap
 *   - tier/not-found/... → skipped without touching the row
 *
 * Concurrency: before spending AI budget we take an optimistic claim, a
 * conditional UPDATE that increments summary_attempts only if the row still
 * has the attempts count we read and no summarized_at. Overlapping sweep
 * dispatches (or a stale retry racing a slow first run) lose the claim and
 * skip, so one transcript can never meter two Gemini calls concurrently.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  GeminiEmptyError,
  geminiGenerateTextDetailed
} from "@/lib/gemini-generate-content";
import { meterGeminiSpendForBusiness } from "@/lib/billing/ai-spend-meter";
import { callSummariesAllowedForTier } from "@/lib/plans/call-summaries";
import { logger } from "@/lib/logger";
// Shared line rather than a new phrasing, per the repo-wide em-dash rule: the
// call summary is user-facing copy on the Calls list and this prompt was
// missing it entirely.
import { NO_EM_DASH_PROMPT_LINE } from "../../../supabase/functions/_shared/sms_prompt_lines";
import {
  PARTNER_STAFF_SUMMARY_INSTRUCTION,
  partnerStaffFromTranscript,
  partnerStaffSummaryOrSafe
} from "../../../supabase/functions/_shared/conversation_guards";
import {
  claimCallSummaryOrSafe,
  claimSummaryInstructionFor,
  deliverWarmCallSummary,
  warmSummaryInstructionFor
} from "@/lib/call-summaries/warm-delivery";
import {
  looksMachineGenerated,
  looksMachineOrScreenerGenerated
} from "../../../supabase/functions/_shared/call_integrity";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/**
 * Default model; override with GEMINI_CALL_SUMMARY_MODEL.
 * gemini-3.5-flash-lite (GA Jul 21 2026): cheaper and stronger than the old
 * gemini-3-flash-preview default.
 */
export const CALL_SUMMARY_DEFAULT_MODEL = "gemini-3.5-flash-lite";

/** Hard cap on persisted summary text. */
export const CALL_SUMMARY_MAX_CHARS = 600;

/**
 * Prompt budget for transcript text. When a call runs over, we keep the
 * opening (why they called) and the tail (how it resolved) and elide the
 * middle, both ends matter more to a digest than mid-call back-and-forth.
 */
export const CALL_SUMMARY_MAX_TRANSCRIPT_CHARS = 24_000;

/**
 * Abort the Gemini call after this long so one dispatch always fits inside
 * the summarize endpoint's 30s maxDuration (and, transitively, the sweep's
 * cron-timeout budget). The row stays retryable, the next pass tries again.
 */
export const CALL_SUMMARY_GEMINI_TIMEOUT_MS = 25_000;

export const CALL_SENTIMENTS = ["positive", "neutral", "negative", "mixed"] as const;
export type CallSentiment = (typeof CALL_SENTIMENTS)[number];

/**
 * "No speculation beyond the transcript" was already here and was not enough.
 * Chris Bartelot's Aug 3 2026 call produced "two turnkey RENTAL properties he
 * owns" from a caller who had said "we're living in the bigger house right
 * now". One invented adjective, and the owner reads the summary rather than
 * the transcript, so it becomes the version she acts on. Naming the specific
 * failure (attributes nobody stated) beats another general instruction to be
 * accurate.
 */
const SYSTEM_INSTRUCTION = `You summarize one phone call between a business's AI phone assistant and a caller.

Return STRICT JSON: {"summary": string, "sentiment": "positive"|"neutral"|"negative"|"mixed"}.

summary: 1-3 plain sentences (max ~${CALL_SUMMARY_MAX_CHARS} characters) a busy owner can skim: who called (if stated), what they wanted, what was resolved or promised, and any follow-up still owed. No preamble, no speculation beyond the transcript.

Every descriptive word must be traceable to something the caller actually said. Do not add attributes nobody stated: how a property is used (rental, investment, vacant, primary residence), condition, price, urgency, relationships, or job titles. When the caller was vague, stay vague. When they contradicted an earlier statement, follow the later one. If you cannot point to the line that supports a detail, leave the detail out.

sentiment: the CALLER's overall mood: "positive" (satisfied/friendly), "negative" (frustrated/upset), "mixed" (shifted during the call), otherwise "neutral".

${NO_EM_DASH_PROMPT_LINE}`;

/**
 * Outbound variant of the default instruction: the business placed this
 * call, so the summary must not read as if the lead called in. Same body
 * as SYSTEM_INSTRUCTION, only the framing changes.
 */
const OUTBOUND_CALL_SUMMARY_INSTRUCTION = `You summarize one phone call the business's AI phone assistant placed to a lead.

Return STRICT JSON: {"summary": string, "sentiment": "positive"|"neutral"|"negative"|"mixed"}.

summary: 1-3 plain sentences (max ~${CALL_SUMMARY_MAX_CHARS} characters) a busy owner can skim: which lead the business called, what the lead wanted, what was resolved or promised, and any follow-up still owed. No preamble, no speculation beyond the transcript.

Every descriptive word must be traceable to something the caller actually said. Do not add attributes nobody stated: how a property is used (rental, investment, vacant, primary residence), condition, price, urgency, relationships, or job titles. When the caller was vague, stay vague. When they contradicted an earlier statement, follow the later one. If you cannot point to the line that supports a detail, leave the detail out.

sentiment: the CALLER's overall mood: "positive" (satisfied/friendly), "negative" (frustrated/upset), "mixed" (shifted during the call), otherwise "neutral".

${NO_EM_DASH_PROMPT_LINE}`;

/**
 * Appended to the default or outbound instruction when the call reached a
 * mailbox: the far-end turns labeled "Voicemail greeting" are a recorded
 * greeting (machine audio), not the lead speaking, so the summary must
 * never describe the lead as calling back. Applied on the default path
 * only: the claim and warm instructions already frame their calls, and a
 * partner claim line is not a mailbox.
 */
const MAILBOX_CALL_SUMMARY_ADDENDUM = `This call reached a mailbox: the far-end turns labeled "Voicemail greeting" are a recorded greeting (machine audio), not the lead speaking. Never describe the lead as calling back.`;

/**
 * A model summary claiming the lead called back, on an outbound call that
 * reached a mailbox. Past and present tense only: a request that the lead
 * call back ("asked Pat to call back") is a legitimate summary and does
 * not trip the guard, and neither does a business follow-up ("said they
 * would be calling back"). The guard only runs on outbound mailbox calls,
 * where the lead never spoke, so any called-back claim is false by
 * construction.
 */
const OUTBOUND_MAILBOX_CALLBACK_CLAIM =
  /\b(?:called back|calls back|called us back|returned (?:the|a|our|my) call)\b/i;

/**
 * Short safe summary persisted when the guard trips: the business placed
 * the call, it reached voicemail, a message was left. No lead name is
 * invented; the row does not carry one. When the row says no message was
 * left (voicemail_left false or null), the sentence must not claim one,
 * so the no-message variant drops the "and left a message" clause.
 */
const OUTBOUND_VOICEMAIL_SUMMARY =
  "The business placed an outbound call that reached voicemail and left a message.";
const OUTBOUND_VOICEMAIL_SUMMARY_NO_MESSAGE =
  "The business placed an outbound call that reached voicemail.";

/**
 * A turn that is just the beep sound, transcribed. A live person never
 * says "Beep." as a turn, so it is part of the recording, not the lead
 * speaking. "Beep" is deliberately not in MACHINE_PHRASES, so the
 * mailbox check catches it here instead of by the phrase list.
 *
 * Linear-time by construction: trim, split on whitespace, and require
 * every piece to be "beep" with optional trailing "." or "!" only. The
 * old nested-quantifier regex backtracked exponentially on a string of
 * repeated " beep" (CodeQL js/redos #135), so it must never come back.
 */
function isBeepTurn(content: string): boolean {
  const pieces = content.trim().split(/\s+/);
  return pieces.every((piece) => {
    const lower = piece.toLowerCase();
    return lower === "beep" || lower === "beep." || lower === "beep!";
  });
}

/**
 * Phrases a recorded greeting uses to continue after its opening line.
 * STT splits a voicemail greeting into turns, so a greeting can arrive
 * as "She left me a message." then "I'll call you right back." then
 * "Beep." — none of those is the lead speaking. Used only for the
 * mailbox flag (leadSpokeAfterRecording); deliberately not in
 * MACHINE_PHRASES, so the per-turn labels are unchanged and a live
 * person who happens to say one of these lines is still labeled Caller.
 * Matched whole-turn only, after trimming, lowercasing, and stripping
 * trailing sentence punctuation: a longer live line that merely contains
 * one of these phrases is not a continuation.
 */
const GREETING_CONTINUATION_PHRASES = [
  "she left me a message",
  "i'll call you right back",
  "i will call you right back",
  "thank you for calling"
];

function isGreetingContinuation(content: string): boolean {
  const normalized = content.trim().toLowerCase().replace(/[.!?]+$/, "");
  return GREETING_CONTINUATION_PHRASES.includes(normalized);
}

export type CallSummaryFailureReason =
  | "not_found"
  | "not_completed"
  | "already_summarized"
  | "claimed_elsewhere"
  | "tier"
  | "empty_transcript"
  | "no_api_key"
  | "gemini_failed"
  | "bad_json"
  | "db_failed";

export type CallSummaryResult =
  | { ok: true; summary: string; sentiment: CallSentiment | null; turnCount: number }
  | { ok: false; reason: CallSummaryFailureReason; detail?: string };

export type CallSummaryDeps = {
  client?: SupabaseClient;
  generate?: typeof geminiGenerateTextDetailed;
  meter?: typeof meterGeminiSpendForBusiness;
};

/** Head+tail elision so both the reason for the call and its resolution survive. */
export function clampTranscriptText(text: string, maxChars = CALL_SUMMARY_MAX_TRANSCRIPT_CHARS): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars / 3);
  const tail = maxChars - head;
  return `${text.slice(0, head)}\n[... middle of call omitted ...]\n${text.slice(text.length - tail)}`;
}

/** One transcript turn, narrowed to what the summary formatter needs. */
export type CallSummaryTurn = { role: string; content: string };

/**
 * Label a far-end turn for the summary transcript. The bridge stores every
 * far-end turn as role caller, so the role alone cannot tell a mailbox
 * greeting or a call screener from the lead:
 *
 *   "Voicemail greeting"  the call reached a mailbox (the `mailbox` flag:
 *                         AMD said machine, or a message was left), or
 *                         this turn reads as a recording (MACHINE_PHRASES)
 *   "Call screener"       a screener prompt only (SCREENER_PHRASES): a
 *                         robotic voice screening for a real person who is
 *                         listening, not a mailbox
 *   "Caller"              a real person
 *   "Assistant"           the business's AI assistant
 *
 * A live person's line is never relabeled: "message" alone is not a
 * machine phrase, and "I'll call you right back" and "Beep" are
 * deliberately not in MACHINE_PHRASES, so a greeting that only reads as a
 * recording through those words is caught by the call-level mailbox flag,
 * never by the phrase list.
 */
export function formatCallSummaryTranscript(
  turns: readonly CallSummaryTurn[],
  opts?: { mailbox?: boolean }
): string {
  const mailbox = opts?.mailbox === true;
  return turns
    .map((t) => `${callSummaryTurnLabel(t, mailbox)}: ${t.content}`)
    .join("\n")
    .trim();
}

function callSummaryTurnLabel(turn: CallSummaryTurn, mailbox: boolean): string {
  if (turn.role === "assistant") return "Assistant";
  if (mailbox) return "Voicemail greeting";
  if (looksMachineGenerated(turn.content)) return "Voicemail greeting";
  if (looksMachineOrScreenerGenerated(turn.content)) return "Call screener";
  return "Caller";
}

/**
 * Gemini JSON mode is reliable but not infallible, tolerate code fences and
 * surrounding prose, then validate the shape ourselves.
 */
export function parseCallSummaryJson(
  raw: string
): { summary: string; sentiment: CallSentiment | null } | null {
  const stripped = raw.replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "");
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripped.slice(start, end + 1));
  } catch {
    return null;
  }
  const summary = (parsed as { summary?: unknown })?.summary;
  if (typeof summary !== "string" || summary.trim().length === 0) return null;
  const sentimentRaw = (parsed as { sentiment?: unknown })?.sentiment;
  const sentiment = CALL_SENTIMENTS.includes(sentimentRaw as CallSentiment)
    ? (sentimentRaw as CallSentiment)
    : null;
  return { summary: summary.trim().slice(0, CALL_SUMMARY_MAX_CHARS), sentiment };
}

export async function summarizeCallTranscript(
  businessId: string,
  transcriptId: string,
  deps: CallSummaryDeps = {}
): Promise<CallSummaryResult> {
  const db = deps.client ?? (await createSupabaseServiceClient());
  const generate = deps.generate ?? geminiGenerateTextDetailed;
  const meter = deps.meter ?? meterGeminiSpendForBusiness;

  const { data: rowData, error: rowErr } = await db
    .from("voice_call_transcripts")
    .select(
      "id, business_id, status, summarized_at, summary_attempts, call_control_id, direction, answering_machine_result, voicemail_left"
    )
    .eq("business_id", businessId)
    .eq("id", transcriptId)
    .maybeSingle();
  if (rowErr) return { ok: false, reason: "db_failed", detail: rowErr.message };
  const row = rowData as {
    id: string;
    status: string;
    summarized_at: string | null;
    summary_attempts: number;
    call_control_id?: unknown;
    direction?: string | null;
    answering_machine_result?: string | null;
    voicemail_left?: boolean | null;
  } | null;
  if (!row) return { ok: false, reason: "not_found" };
  if (row.status !== "completed") return { ok: false, reason: "not_completed" };
  if (row.summarized_at) return { ok: false, reason: "already_summarized" };

  // Re-check tier at generation time: the sweep filters too, but a downgrade
  // can land between scan and dispatch, never spend AI budget on a tenant
  // whose plan no longer includes the perk.
  const { data: bizData, error: bizErr } = await db
    .from("businesses")
    .select("tier")
    .eq("id", businessId)
    .maybeSingle();
  if (bizErr) return { ok: false, reason: "db_failed", detail: bizErr.message };
  if (!callSummariesAllowedForTier((bizData as { tier?: string | null } | null)?.tier)) {
    return { ok: false, reason: "tier" };
  }

  // Transient-failure bookkeeping shared by every retryable exit below the
  // claim (which already incremented summary_attempts).
  const recordFailure = async (detail: string): Promise<void> => {
    const { error } = await db
      .from("voice_call_transcripts")
      .update({ summary_error: detail.slice(0, 500) })
      .eq("id", transcriptId);
    if (error) {
      logger.warn("call-summary: attempt bookkeeping failed", {
        transcriptId,
        error: error.message
      });
    }
  };

  const { data: turnsData, error: turnsErr } = await db
    .from("voice_call_transcript_turns")
    .select("role, content")
    .eq("transcript_id", transcriptId)
    .order("turn_index", { ascending: true });
  if (turnsErr) return { ok: false, reason: "db_failed", detail: turnsErr.message };
  const turns = (turnsData as Array<{ role: string; content: string }> | null) ?? [];
  // A mailbox greeting and a screener prompt are not the lead's words: the
  // far-end turns are labeled by what they are, so the model never reads a
  // recording as the lead calling back. AMD "machine" and a left message
  // are call-level evidence; a machine phrase in one turn is turn-level.
  const reachedMailbox =
    row.answering_machine_result === "machine" || row.voicemail_left === true;
  const hasMachineTurn = turns.some(
    (t) => t.role !== "assistant" && looksMachineGenerated(t.content)
  );
  // The mailbox flag is call-level, but only while the lead never spoke
  // after the recording: a live outbound talk can open with a carrier
  // greeting ("Please leave a message after the tone") and then reach a
  // real person, and that person is the lead speaking, not a recording.
  // The recording is the first machine-evidence turn: a machine phrase,
  // or the greeting itself when AMD or a left message says the call
  // reached a mailbox. A far-end turn after it that reads as a real
  // person (neither a machine phrase nor a screener prompt, nor a beep,
  // nor a greeting continuation) means the call is live, so neither the
  // mailbox prompt addendum nor the persist guard runs. A bare beep turn
  // is part of the recording, not the lead: a mailbox greeting can span
  // several turns, and the beep is the recording's beep sound, never a
  // person speaking. A greeting continuation ("She left me a message.",
  // "I'll call you right back.", "Thank you for calling.") is likewise
  // the recording finishing its greeting, not the lead speaking. A
  // carrier greeting with no later person still counts as a mailbox, even
  // when AMD is missing. The per-turn labels are unchanged: a
  // machine-phrase turn still reads "Voicemail greeting" even when a
  // person speaks later.
  const firstMachineEvidenceIndex = (() => {
    const phraseIndex = turns.findIndex(
      (t) => t.role !== "assistant" && looksMachineGenerated(t.content)
    );
    if (phraseIndex >= 0) return phraseIndex;
    if (reachedMailbox) return turns.findIndex((t) => t.role !== "assistant");
    return -1;
  })();
  const leadSpokeAfterRecording =
    firstMachineEvidenceIndex >= 0 &&
    turns.some(
      (t, i) =>
        i > firstMachineEvidenceIndex &&
        t.role !== "assistant" &&
        !looksMachineOrScreenerGenerated(t.content) &&
        !isBeepTurn(t.content) &&
        !isGreetingContinuation(t.content)
    );
  const isMailbox = (reachedMailbox || hasMachineTurn) && !leadSpokeAfterRecording;
  // The formatter takes the tightened mailbox flag, not the raw AMD flag:
  // when a person spoke after the recording, the call is live, so the
  // person's turns are labeled "Caller" and the mailbox prompt that would
  // explain a "Voicemail greeting" label is not added. The labels and the
  // prompt agree. A machine-phrase turn still reads "Voicemail greeting"
  // through looksMachineGenerated, even when a person speaks later.
  const transcriptText = formatCallSummaryTranscript(turns, { mailbox: isMailbox });

  if (transcriptText.length === 0) {
    // Terminal skip: an empty call will never grow content. Mark it so the
    // sweep stops re-dispatching the row.
    const { error } = await db
      .from("voice_call_transcripts")
      .update({ summarized_at: new Date().toISOString(), summary_error: "empty_transcript" })
      .eq("id", transcriptId);
    if (error) return { ok: false, reason: "db_failed", detail: error.message };
    return { ok: false, reason: "empty_transcript" };
  }

  // Optimistic claim: increment summary_attempts only if the row is still
  // unsummarized AND still at the attempts count we read. A concurrent
  // dispatch (overlapping sweeps, stale retry racing a slow first run) loses
  // this compare-and-swap, gets zero rows back, and skips, one transcript
  // can never meter two Gemini calls at once.
  const { data: claimRows, error: claimErr } = await db
    .from("voice_call_transcripts")
    .update({ summary_attempts: row.summary_attempts + 1 })
    .eq("id", transcriptId)
    .is("summarized_at", null)
    .eq("summary_attempts", row.summary_attempts)
    .select("id");
  if (claimErr) return { ok: false, reason: "db_failed", detail: claimErr.message };
  if (!Array.isArray(claimRows) || claimRows.length === 0) {
    return { ok: false, reason: "claimed_elsewhere" };
  }

  const apiKey = process.env.GOOGLE_API_KEY ?? process.env.GEMINI_API_KEY ?? "";
  if (!apiKey) {
    await recordFailure("no_api_key");
    return { ok: false, reason: "no_api_key" };
  }
  const configured = process.env.GEMINI_CALL_SUMMARY_MODEL?.trim();
  const model = configured?.length ? configured : CALL_SUMMARY_DEFAULT_MODEL;
  const callControlId = typeof row.call_control_id === "string" ? row.call_control_id : "";
  // A claim callback is not a warm call and not an ordinary lead call: the
  // caller was the partner's claim line, so its instruction wins over the
  // warm one, which would frame the summary as two people on a call.
  const claimInstruction = await claimSummaryInstructionFor(db, callControlId);
  const warmInstruction = await warmSummaryInstructionFor(db, callControlId);
  const staffCaller = partnerStaffFromTranscript(transcriptText);
  const direction = row.direction === "outbound" ? "outbound" : "inbound";
  // The default path is direction-aware (an outbound call is one the
  // business placed) and mailbox-aware (a greeting is machine audio, never
  // the lead calling back). The claim and warm instructions already frame
  // their calls, so they take no direction or mailbox framing. Partner
  // staff who name themselves beat the warm and default frames, and yield
  // to a robot claim call, which is already not a lead.
  let systemInstruction =
    claimInstruction ??
    (staffCaller ? `${PARTNER_STAFF_SUMMARY_INSTRUCTION}\n\n${NO_EM_DASH_PROMPT_LINE}` : null) ??
    warmInstruction ??
    (direction === "outbound" ? OUTBOUND_CALL_SUMMARY_INSTRUCTION : SYSTEM_INSTRUCTION);
  if (isMailbox && !claimInstruction && !staffCaller && !warmInstruction) {
    systemInstruction = `${systemInstruction}\n\n${MAILBOX_CALL_SUMMARY_ADDENDUM}`;
  }
  const userText = `Call transcript:\n${clampTranscriptText(transcriptText)}`;
  const inputChars = systemInstruction.length + userText.length;

  let text: string;
  let usage: Awaited<ReturnType<typeof geminiGenerateTextDetailed>>["usage"] = null;
  // Deadline keeps one dispatch inside the summarize endpoint's 30s
  // maxDuration (and therefore the sweep's cron-timeout math).
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CALL_SUMMARY_GEMINI_TIMEOUT_MS);
  try {
    const res = await generate({
      apiKey,
      model,
      systemInstruction,
      userText,
      temperature: 0.2,
      maxOutputTokens: 800,
      responseMimeType: "application/json",
      thinkingLevel: "low",
      signal: controller.signal
    });
    text = res.text;
    usage = res.usage;
  } catch (err) {
    // Empty replies (thinking-only output) are still billed, meter them
    // before recording the retryable failure.
    if (err instanceof GeminiEmptyError) {
      await meter({
        businessId,
        model,
        surface: "call_summary",
        usage: err.usage,
        inputChars,
        outputChars: 0,
        client: db
      });
    }
    const detail = err instanceof Error ? err.message : String(err);
    await recordFailure(detail);
    return { ok: false, reason: "gemini_failed", detail };
  } finally {
    clearTimeout(timer);
  }

  await meter({
    businessId,
    model,
    surface: "call_summary",
    usage,
    inputChars,
    outputChars: text.length,
    client: db
  });

  const parsed = parseCallSummaryJson(text);
  if (!parsed) {
    await recordFailure("bad_json");
    return { ok: false, reason: "bad_json" };
  }

  // The model can still land the bad sentence even with the mailbox
  // prompt: Deannda's outbound voicemail was summarized as her calling
  // back. On an outbound call that reached a mailbox, a summary claiming
  // the lead called back is impossible, so it never reaches the row;
  // persist a short outbound-voicemail sentence instead. The wording
  // follows the row: when voicemail_left is false or null, no message
  // was left, so the sentence must not claim one. Live outbound
  // talks are untouched: the guard only runs on outbound mailbox calls.
  const guardedSummary =
    direction === "outbound" &&
    isMailbox &&
    OUTBOUND_MAILBOX_CALLBACK_CLAIM.test(parsed.summary)
      ? row.voicemail_left === true
        ? OUTBOUND_VOICEMAIL_SUMMARY
        : OUTBOUND_VOICEMAIL_SUMMARY_NO_MESSAGE
      : parsed.summary;
  // A partner robot call is never a voicemail, a live transfer, or a
  // confirmed claim on the call page, whatever the model wrote.
  const summary = claimInstruction
    ? claimCallSummaryOrSafe(guardedSummary)
    : staffCaller
      ? partnerStaffSummaryOrSafe(guardedSummary)
      : guardedSummary;

  const { error: writeErr } = await db
    .from("voice_call_transcripts")
    .update({
      summary,
      sentiment: parsed.sentiment,
      summarized_at: new Date().toISOString(),
      summary_error: null
    })
    .eq("id", transcriptId);
  if (writeErr) {
    // The Gemini call already happened; leave the row retryable so the sweep
    // re-runs it (double-metering one cheap flash call beats a silent hole).
    await recordFailure(`persist:${writeErr.message}`);
    return { ok: false, reason: "db_failed", detail: writeErr.message };
  }

  await deliverWarmCallSummary({
    db,
    businessId,
    transcriptId,
    callControlId,
    summary
  });

  return { ok: true, summary, sentiment: parsed.sentiment, turnCount: turns.length };
}
