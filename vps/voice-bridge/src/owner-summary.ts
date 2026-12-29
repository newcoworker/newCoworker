import { smsSegmentCount } from "./sms-text-units.js";

/**
 * Exactly one owner summary per finished call (NCPO #2290 rework).
 *
 * The bug: the close handler's finalize block re-runs when Telnyx fires a
 * second close event for one callControlId, and `sendIntakeLeadSms` had no
 * memory of the first run, so the owner got the same "New clinic lead"
 * summary twice. The fix is a per-call idempotency key, derived from the
 * callControlId and the recipient, claimed in two layers:
 *
 *   1. In-process claim (`claimOwnerSummary`): a module-level Set, taken
 *      synchronously before the first await in `sendIntakeLeadSms`. Two
 *      close events for one call fire in the same process and their async
 *      finalize blocks interleave, so only a synchronous claim closes that
 *      race. It covers this process's lifetime only.
 *   2. Durable `system_logs` rows: a `voice_owner_summary_sent` row after
 *      a successful SMS send, and a `voice_owner_summary_failed` row when
 *      the SMS fails and the fallback below delivered instead. The
 *      pre-send check (`ownerSummaryAlreadyHandled`) reads both, so a
 *      second close event after a restart, or in another process, still
 *      skips. A failed row whose fallback post itself failed does NOT
 *      count as handled: the owner got nothing, so a later close event
 *      may retry. (Two processes racing the check before either writes is
 *      still possible in theory; the bridge runs one process per call, and
 *      the in-process claim covers the realistic duplicate-close shape.)
 *      The in-process claim is released on that same outcome
 *      (`releaseOwnerSummary`): the durable check allows the retry, so
 *      the claim must not block it in this process either.
 *
 * On any NON-cap send failure the summary falls back to the notifications
 * function as an `owner_notify_fallback` record (`fallbackOwnerSummary`),
 * the same task_type the worker's notifyOwnerStep uses: the notifications
 * function suppresses its own SMS leg for that type (the SMS path is
 * exactly what failed) and delivers by email + push + dashboard. The
 * monthly-cap refusal is NOT a failure for this purpose: the delivery
 * path already fires the once-per-window cap alert, so the close handler
 * keeps its existing warn-and-move-on behavior there.
 *
 * Never throws: every DB/post failure is logged and reported as a result,
 * so a logging outage can never take the summary (or the close handler)
 * down with it. Dependency-injected (client + fetch) for unit tests.
 */

/** Telnyx rejects SMS bodies over 10 segments (error 40302). */
export const OWNER_SUMMARY_SMS_MAX_SEGMENTS = 10;
const OWNER_SUMMARY_SMS_HARD_SEGMENTS = 9;
const OWNER_SUMMARY_SMS_FIT_NOTE = "\n...\nFull summary in dashboard.";

/** Whether Telnyx refused the body as over the destination part cap. */
export function isTelnyxMessageTooLarge(status: number, body: unknown): boolean {
  if (status !== 400) return false;
  const detail = String(body ?? "");
  return detail.includes("40302") || /message too large/i.test(detail);
}

function clipOwnerSummaryToSegments(text: string, maxSegments: number): string {
  if (smsSegmentCount(text) <= maxSegments) return text;
  const note = OWNER_SUMMARY_SMS_FIT_NOTE;
  const transcriptAt = text.search(/\nTranscript:/);
  let body = transcriptAt >= 0 ? text.slice(0, transcriptAt).trimEnd() : text;
  if (smsSegmentCount(body + note) > maxSegments) {
    body = text;
  }
  while (body.length > 0 && smsSegmentCount(body + note) > maxSegments) {
    const nextBreak = Math.max(body.lastIndexOf("\n"), body.lastIndexOf(" "));
    body = (nextBreak >= 40 ? body.slice(0, nextBreak) : body.slice(0, -1)).trimEnd();
  }
  const fitted = body ? `${body}${note}` : note.trim();
  return smsSegmentCount(fitted) <= maxSegments ? fitted : fitted.slice(0, 160);
}

/**
 * Fit an owner summary SMS under Telnyx's 10-segment cap.
 * Backticks are rewritten to apostrophes first so a muted tool line does
 * not flip the whole body to UCS-2. If the body is still too long, keep
 * the head (caller, outcome, callback) and point at the dashboard.
 * `hard` leaves one extra segment of margin for a 40302 retry.
 */
export function fitOwnerSummarySms(text: string, opts?: { hard?: boolean }): string {
  const max = opts?.hard ? OWNER_SUMMARY_SMS_HARD_SEGMENTS : OWNER_SUMMARY_SMS_MAX_SEGMENTS;
  const rewritten = text.replace(/`/g, "'");
  return clipOwnerSummaryToSegments(rewritten, max);
}

/** coworker_logs-shaped task_type routed through the notifications function. */
export const OWNER_SUMMARY_FALLBACK_TASK_TYPE = "owner_notify_fallback";

export const OWNER_SUMMARY_SENT_EVENT = "voice_owner_summary_sent";
export const OWNER_SUMMARY_FAILED_EVENT = "voice_owner_summary_failed";

/** Minimal structural client (matches the _shared convention): the real
 * supabase-js query builder's generics recurse too deeply to check against
 * a hand-written chain type (TS2589 at the call site), so the client is
 * `any` here and the behavior is pinned by the unit tests' fakes instead. */
// deno-lint-ignore no-explicit-any
type AnyClient = any;

export type OwnerSummaryFallbackResult = "sent" | "already_sent" | "post_failed";

/**
 * Per-call idempotency key: one key per (call, recipient), so the primary
 * recipient and the copy recipient each get exactly one summary, and a
 * second close event for the same call reuses the same key. The number is
 * normalized so a formatting difference cannot mint a second key for the
 * same recipient; an unparseable number falls back to the raw string.
 */
export function ownerSummaryIdempotencyKey(callControlId: string, notifyE164: string): string {
  const digits = notifyE164.replace(/[^0-9]/g, "");
  const normalized =
    digits.length === 11 && digits.startsWith("1")
      ? `+${digits}`
      : digits.length === 10
        ? `+1${digits}`
        : notifyE164.trim();
  return `voice_owner_summary:${callControlId}:${normalized}`;
}

// In-process claim set (see the module doc above). Cleared only by tests.
const claimedOwnerSummaryKeys = new Set<string>();

/**
 * Claim this call+recipient for this process. Returns false when a previous
 * close event already claimed it: the caller must skip the send. Taken
 * synchronously, before any await, so two interleaving finalize blocks
 * cannot both pass.
 */
export function claimOwnerSummary(key: string): boolean {
  if (claimedOwnerSummaryKeys.has(key)) return false;
  claimedOwnerSummaryKeys.add(key);
  return true;
}

/** Test hook: reset the in-process claim set between cases. */
export function __clearClaimedOwnerSummaryKeys(): void {
  claimedOwnerSummaryKeys.clear();
}

/**
 * Release an in-process claim, so a later close event for the same call
 * may retry the summary. Called only when the fallback post itself
 * failed: the owner got nothing, and the durable check already treats
 * that row as not handled, so holding the claim would contradict it
 * and the retry would stop at the duplicate-close skip in this process.
 */
export function releaseOwnerSummary(key: string): void {
  claimedOwnerSummaryKeys.delete(key);
}

type SystemLogRow = {
  event?: unknown;
  payload?: unknown;
};

/**
 * Has this call+recipient already been handled, durably? True when a SENT
 * row exists, or a FAILED row whose fallback post reached the owner. False
 * when nothing is recorded, when the only row is a FAILED row whose
 * fallback post itself failed (the owner got nothing: a retry may send),
 * and when the lookup itself errors (fail open toward sending: a duplicate
 * text is the lesser evil next to a lost summary, and the in-process claim
 * still guards the same-process duplicate).
 */
export async function ownerSummaryAlreadyHandled(
  supabase: AnyClient,
  businessId: string,
  key: string
): Promise<boolean> {
  try {
    const { data, error } = await supabase
      .from("system_logs")
      .select("event, payload")
      .eq("business_id", businessId)
      .in("event", [OWNER_SUMMARY_SENT_EVENT, OWNER_SUMMARY_FAILED_EVENT])
      .filter("payload->>idempotency_key", "eq", key)
      .limit(10);
    if (error) {
      console.error("owner-summary: handled lookup failed", error.message);
      return false;
    }
    const rows = (Array.isArray(data) ? data : []) as SystemLogRow[];
    return rows.some((row) => {
      if (row.event === OWNER_SUMMARY_SENT_EVENT) return true;
      if (row.event !== OWNER_SUMMARY_FAILED_EVENT) return false;
      const payload =
        row.payload && typeof row.payload === "object"
          ? (row.payload as Record<string, unknown>)
          : {};
      return payload.fallback === "sent" || payload.fallback === "already_sent";
    });
  } catch (err) {
    console.error(
      "owner-summary: handled lookup threw",
      err instanceof Error ? err.message : String(err)
    );
    return false;
  }
}

async function writeOwnerSummaryLog(
  supabase: AnyClient,
  row: Record<string, unknown>
): Promise<void> {
  try {
    const { error } = await supabase.from("system_logs").insert(row);
    if (error) {
      console.error("owner-summary: system_logs insert failed", error.message);
    }
  } catch (err) {
    console.error(
      "owner-summary: system_logs insert threw",
      err instanceof Error ? err.message : String(err)
    );
  }
}

/** Record a successful SMS send, durably, so a later close event skips. */
export async function recordOwnerSummarySent(
  supabase: AnyClient,
  args: { businessId: string; key: string; callControlId: string; notifyE164: string }
): Promise<void> {
  await writeOwnerSummaryLog(supabase, {
    business_id: args.businessId,
    source: "voice-bridge",
    level: "info",
    event: OWNER_SUMMARY_SENT_EVENT,
    message: `Owner summary sent for call ${args.callControlId} to ${args.notifyE164}.`,
    payload: {
      idempotency_key: args.key,
      call_control_id: args.callControlId,
      notify_e164: args.notifyE164
    }
  });
}

export type OwnerSummaryFallbackInput = {
  businessId: string;
  callControlId: string;
  notifyE164: string;
  /** The summary text, verbatim: the email leg carries it as authored. */
  text: string;
  /** Carrier detail for the SMS failure (clipped; never shown to the owner). */
  detail?: string | null;
  /** `${SUPABASE_URL}/functions/v1/notifications` */
  notifyUrl: string;
  /** Service-role key (or notifications webhook token) for the notify post. */
  bearer: string;
  fetchFn?: typeof fetch;
};

/**
 * Deliver the owner summary by email (+ push + dashboard) when its SMS
 * failed, and write the `voice_owner_summary_failed` system_logs row the
 * pre-send check reads. The notifications function suppresses its own SMS
 * leg for `owner_notify_fallback`: the SMS path is exactly what failed.
 *
 * Dedupe mirrors the worker's sendOwnerNotifyFallback: a DELIVERED
 * notifications row for this call means the owner already has this
 * summary, so a retry after a crash cannot email it twice. (The unit is
 * the call, not a flow step, so step_index is always "0"; the pair
 * (callControlId, "0") is unique per call.)
 */
export async function fallbackOwnerSummary(
  supabase: AnyClient,
  input: OwnerSummaryFallbackInput
): Promise<OwnerSummaryFallbackResult> {
  const key = ownerSummaryIdempotencyKey(input.callControlId, input.notifyE164);
  const detail = (input.detail ?? "").slice(0, 200) || null;
  let result: OwnerSummaryFallbackResult = "post_failed";
  try {
    // Central read by design, recorded in
    // tests/residency-read-coverage.test.ts (PURGED_READ_CENTRAL_BY_DESIGN):
    // it only ever matches a row this function posted for the same call
    // minutes earlier, inside the purge keep floor, and the JSON-path
    // filters cannot move box-ward. Worst case is one duplicate email.
    const { data: prior, error: priorErr } = await supabase
      .from("notifications")
      .select("id")
      .eq("business_id", input.businessId)
      .eq("status", "sent")
      .eq("payload->>taskType", OWNER_SUMMARY_FALLBACK_TASK_TYPE)
      .eq("payload->>runId", input.callControlId)
      .eq("payload->>stepIndex", "0")
      .limit(1);
    if (priorErr) {
      console.error("owner-summary fallback: dedupe lookup", priorErr);
    } else if (((prior ?? []) as unknown[]).length > 0) {
      result = "already_sent";
    } else {
      const doFetch = input.fetchFn ?? fetch;
      const res = await doFetch(input.notifyUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${input.bearer}`
        },
        body: JSON.stringify({
          type: "INSERT",
          table: "coworker_logs",
          record: {
            id: crypto.randomUUID(),
            business_id: input.businessId,
            task_type: OWNER_SUMMARY_FALLBACK_TASK_TYPE,
            status: "urgent_alert",
            log_payload: {
              message: input.text.slice(0, 1000),
              reason: "sms_rejected",
              phone: input.notifyE164,
              detail,
              run_id: input.callControlId,
              step_index: 0,
              idempotency_key: key
            },
            created_at: new Date().toISOString()
          }
        })
      });
      if (!res.ok) {
        console.error("owner-summary fallback: notify post failed", res.status);
        result = "post_failed";
      } else {
        result = "sent";
      }
    }
  } catch (err) {
    console.error(
      "fallbackOwnerSummary",
      err instanceof Error ? err.message : String(err)
    );
    result = "post_failed";
  }
  await writeOwnerSummaryLog(supabase, {
    business_id: input.businessId,
    source: "voice-bridge",
    level: "warn",
    event: OWNER_SUMMARY_FAILED_EVENT,
    message:
      `Owner summary SMS failed for call ${input.callControlId} to ${input.notifyE164}` +
      (result === "sent"
        ? "; delivered by email/push/dashboard instead."
        : result === "already_sent"
          ? "; the owner already has it by email."
          : "; the email fallback post failed too."),
    payload: {
      idempotency_key: key,
      call_control_id: input.callControlId,
      notify_e164: input.notifyE164,
      detail,
      fallback: result
    }
  });
  return result;
}
