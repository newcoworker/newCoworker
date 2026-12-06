/**
 * Owner SMS turns that do not finish on the platform engine.
 *
 * The SMS worker and /api/internal/owner-sms-turn both decide what an HTTP
 * body means, what a fallback reply is allowed to claim, and how an unhandled
 * text is stored. Those two runtimes cannot import each other, so the
 * decisions live here.
 */

export const OWNER_OPERATOR_FALLBACK_MARKER = "owner_operator_fallback";
export const OWNER_OPERATOR_OVER_CAP_MARKER = "owner_operator_over_cap";
/**
 * The flat reply for an owner SMS turn refused on the shared AI budget.
 * Brian's exact words. Kept in lockstep with the same string in
 * src/lib/dashboard-chat/routing.ts (AI_BUDGET_EXHAUSTED_MESSAGE) and
 * vps/chat-worker/worker.mjs (OWNER_CHAT_OVER_CAP_MESSAGE): the three
 * runtimes cannot import each other, so the copies must match verbatim.
 */
export const OWNER_SMS_OVER_CAP_MESSAGE = "Usage reached, please buy more in billing.";
/**
 * Set the moment a slow turn is accepted and will finish after the HTTP
 * response. While the job is still processing, this means the platform owns
 * it: the worker must not also answer with Rowboat. If the platform dies,
 * stale recovery puts the job back to pending with this marker still set,
 * and the next claim treats it as a fallback.
 */
export const OWNER_OPERATOR_INFLIGHT_MARKER = "owner_operator_inflight";

export const OWNER_SMS_DEFERRED_ALERT_KIND = "owner_sms_deferred";
export const OWNER_SMS_DEFERRED_ASK_LIMIT = 5;

/** What the owner is told when a fallback reply would have claimed a write. */
export const OWNER_FALLBACK_PASSED_ON_REPLY =
  "I've passed your request on, and it will be handled.";

const PASSED_ON = /passed (?:your |the |this )?request on/i;

/**
 * A completion verb anywhere in the reply. Used when the model already
 * says it passed the request on and then also says the work is done.
 */
const COMPLETION_VERB =
  /\b(?:made|saved|set|recorded|updated|changed|stored|noted|logged|enabled|disabled|scheduled|booked|added|captured|written)\b/i;

const PAST_OR_PRESENT =
  /\b(?:i(?:'ve| have)?|we(?:'ve| have)?)\s+(?:just\s+|already\s+)?(?:made|saved|set|recorded|updated|changed|stored|noted|logged|enabled|disabled|scheduled|booked|added|captured|written|turned)\b/i;

const FUTURE =
  /\b(?:i(?:'ll| will)|we(?:'ll| will))\s+(?:just\s+)?(?:make|save|set|record|update|change|store|note|log|enable|disable|schedule|book|add|capture|write|turn)\b/i;

const PASSIVE =
  /\b(?:preference|setting|automation|record|memory|alerts?)\b[^.?\n]{0,48}\b(?:saved|updated|set|changed|recorded|stored)\b/i;

export type OwnerOperatorPayload = {
  ok?: boolean;
  reply?: string;
  detail?: string;
  accepted?: boolean;
} | null;

export type OwnerOperatorInterpretation =
  | { outcome: "reply"; reply: string }
  | { outcome: "accepted" }
  | { outcome: "fallback"; reason: "over_cap" | "http_error" | "bad_payload"; detail?: string };

/**
 * What the worker should do with one platform response. A reply wins over
 * `accepted` so a body that already has the text is sent now.
 */
export function interpretOwnerOperatorResponse(
  httpOk: boolean,
  status: number,
  payload: OwnerOperatorPayload
): OwnerOperatorInterpretation {
  const detail =
    typeof payload?.detail === "string" && payload.detail.length > 0
      ? payload.detail.slice(0, 200)
      : undefined;
  if (!httpOk) {
    return {
      outcome: "fallback",
      reason: "http_error",
      detail: detail ? `${status} ${detail}` : String(status)
    };
  }
  const reply = typeof payload?.reply === "string" ? payload.reply.trim() : "";
  if (payload?.ok && reply) return { outcome: "reply", reply };
  if (payload?.ok && payload.accepted === true) return { outcome: "accepted" };
  if (detail === "over_cap") return { outcome: "fallback", reason: "over_cap", detail };
  return { outcome: "fallback", reason: "bad_payload", detail };
}

/**
 * A job claimed again after the platform already decided this attempt.
 * `inflight` on a new claim means the detached turn died: answer with the
 * fallback persona rather than running the engine a second time.
 */
export function ownerOperatorRetryDisposition(
  lastError: string | null | undefined
): "run" | "fallback" | "over_cap" {
  if (
    lastError === OWNER_OPERATOR_FALLBACK_MARKER ||
    lastError === OWNER_OPERATOR_INFLIGHT_MARKER
  ) {
    return "fallback";
  }
  if (lastError === OWNER_OPERATOR_OVER_CAP_MARKER) return "over_cap";
  // A cut-off owner reply is not a reason to run the operator again. The
  // first turn may already have committed tools. The worker dead-letters
  // that job; if one is still pending with this marker, stay on the
  // fallback persona.
  if (typeof lastError === "string" && lastError.startsWith("incomplete_sms:")) {
    return "fallback";
  }
  return "run";
}

/** True only while this same attempt's platform turn is still finishing. */
export function platformOwnsOwnerTurn(lastError: string | null | undefined): boolean {
  return lastError === OWNER_OPERATOR_INFLIGHT_MARKER;
}

/**
 * After the worker aborts the owner-sms-turn call, the platform may already
 * have finished that same attempt. A finished turn clears the inflight
 * marker, caches its reply, and sets the job back to pending, so an inflight
 * check alone looks unowned. Sending the Rowboat fallback from this
 * invocation would text the owner again when the next claim delivers the
 * cached reply.
 *
 * Stand down when this attempt no longer owns a processing row, when a reply
 * is already cached, or when the platform has stamped inflight, fallback, or
 * over-cap. A missing row is not evidence the platform finished, so the
 * caller still falls back and the owner is not left in silence.
 */
export function abortedOwnerTurnShouldStandDown(
  snapshot: {
    status: string | null;
    lastError: string | null;
    replyCached: string | null;
  } | null
): boolean {
  if (!snapshot) return false;
  if (snapshot.status !== "processing") return true;
  if ((snapshot.replyCached ?? "").trim().length > 0) return true;
  if (platformOwnsOwnerTurn(snapshot.lastError)) return true;
  if (
    snapshot.lastError === OWNER_OPERATOR_FALLBACK_MARKER ||
    snapshot.lastError === OWNER_OPERATOR_OVER_CAP_MARKER
  ) {
    return true;
  }
  return false;
}

/** Failed attempts are queued. A spend-cap refusal and a config skip are not. */
export function shouldQueueOwnerFallback(reason: string): boolean {
  return reason === "http_error" || reason === "bad_payload" || reason === "request_failed";
}

function normalizeApostrophes(text: string): string {
  return text.replace(/[\u2018\u2019]/g, "'");
}

export function ownerFallbackClaimsAWrite(reply: string): boolean {
  const text = normalizeApostrophes(reply);
  return PAST_OR_PRESENT.test(text) || FUTURE.test(text) || PASSIVE.test(text);
}

/**
 * A fallback reply must not claim a change. Write-claims are replaced.
 * Anything else keeps the model's words and still says the request was
 * passed on, because the text is queued either way.
 */
export function coerceOwnerFallbackReply(reply: string): string {
  const text = reply.trim();
  if (!text || ownerFallbackClaimsAWrite(text)) return OWNER_FALLBACK_PASSED_ON_REPLY;
  if (PASSED_ON.test(text)) {
    return COMPLETION_VERB.test(text) ? OWNER_FALLBACK_PASSED_ON_REPLY : text;
  }
  return `${text}\n\n${OWNER_FALLBACK_PASSED_ON_REPLY}`;
}

export type DeferredAskRow = {
  business_id: string;
  job_id: string;
  owner_e164: string;
  ask_text: string;
};

export function deferredOwnerAskRow(args: {
  businessId: string;
  jobId: string;
  ownerE164: string;
  askText: string;
}): DeferredAskRow {
  return {
    business_id: args.businessId,
    job_id: args.jobId,
    owner_e164: args.ownerE164,
    ask_text: args.askText.trim().slice(0, 4000)
  };
}

export type DeferredAskAlert = {
  kind: string;
  summary: string;
  payload: { taskType: string; askPreview: string };
};

export function deferredOwnerAskAlert(askText: string): DeferredAskAlert {
  return {
    kind: OWNER_SMS_DEFERRED_ALERT_KIND,
    summary:
      "A text from you could not be handled just now. It was passed on and will be picked up on your next message.",
    payload: {
      taskType: OWNER_SMS_DEFERRED_ALERT_KIND,
      askPreview: askText.trim().slice(0, 180)
    }
  };
}

/**
 * Prompt block for open asks. At most OWNER_SMS_DEFERRED_ASK_LIMIT lines;
 * the caller consumes only the rows it included here.
 */
export function deferredOwnerAskBlock(asks: readonly string[]): string | null {
  const lines = asks
    .map((ask) => ask.trim())
    .filter((ask) => ask.length > 0)
    .slice(0, OWNER_SMS_DEFERRED_ASK_LIMIT);
  if (lines.length === 0) return null;
  return [
    "EARLIER REQUESTS THAT WERE NOT HANDLED",
    "The owner sent these earlier and was told they were passed on. Nothing was changed, saved, set, or recorded for them. Handle each one now if your tools can. Say only what a tool result in this turn confirms.",
    ...lines.map((line) => `- ${line.slice(0, 500)}`)
  ].join("\n");
}

export type DeferredAskWriteError = { code?: string; message: string } | null;

function isUniqueViolation(error: { code?: string; message: string }): boolean {
  return error.code === "23505" || /duplicate key/i.test(error.message);
}

/**
 * Insert the ask, then the dashboard alert. A duplicate job_id is the
 * worker and the detached turn both queueing the same text: one alert.
 * If the insert fails for another reason, the alert still goes out so the
 * request is not only in a failed write.
 */
export async function recordDeferredOwnerAsk(
  args: {
    businessId: string;
    jobId: string;
    ownerE164: string;
    askText: string;
  },
  deps: {
    insertAsk: (row: DeferredAskRow) => Promise<{ error: DeferredAskWriteError }>;
    insertAlert: (alert: DeferredAskAlert) => Promise<{ error: DeferredAskWriteError }>;
  }
): Promise<"queued" | "duplicate" | "failed"> {
  const row = deferredOwnerAskRow(args);
  if (!row.ask_text) return "failed";
  const inserted = await deps.insertAsk(row);
  if (inserted.error && isUniqueViolation(inserted.error)) return "duplicate";
  // Alert even when the insert failed: the dashboard row is the backup
  // for a request that did not land in the queue.
  await deps.insertAlert(deferredOwnerAskAlert(row.ask_text));
  if (inserted.error) return "failed";
  return "queued";
}
