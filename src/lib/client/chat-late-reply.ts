/**
 * What the dashboard chat client does when POST /api/dashboard/chat comes
 * back as a non-JSON 5xx (Cloudflare 524 after about 100 seconds, or a
 * Vercel HTML 502). The route writes the user message before the slow
 * inline turn, then keeps running until maxDuration (300s) and saves the
 * assistant reply. Treating that gateway page like a rejected send put the
 * text back in the composer, and the owner re-sent it (BA Fitness,
 * Oct 8 2026: two overlapping turns, one of which edited a flow and a
 * later one said nothing was applied).
 *
 * Contract: keep the user bubble, do not hand the text back, poll the
 * thread until the assistant row lands. Hand the text back when successful
 * reads show the user message was never saved, including when a fresh send
 * keeps returning the previous active thread. If the reply has not landed
 * when the window ends, surface an error with a check-again action that
 * polls once more and does not POST.
 */

import { GATEWAY_TIMEOUT_ERROR_CODE, parseEnvelope } from "@/lib/client/api-envelope";

export const LATE_REPLY_PENDING_MESSAGE =
  "Your message was saved. Your coworker is still working on a reply.";

const LATE_REPLY_TIMEOUT_MESSAGE =
  "Your message was saved. The reply has not come back yet.";

const LATE_REPLY_NOT_SAVED_MESSAGE =
  "That message did not reach your coworker. Please try again.";

export const LATE_REPLY_CHECK_AGAIN_LABEL = "Check again";

/** How often to re-read the thread while the origin may still be writing. */
export const LATE_REPLY_POLL_INTERVAL_MS = 2_000;

/**
 * How long to wait for the assistant row after the gateway already gave up.
 * Cloudflare cuts the browser off around 100s. The route's maxDuration is
 * 300s, so about four more minutes covers the rest of a legitimate turn.
 */
export const LATE_REPLY_POLL_TIMEOUT_MS = 240_000;

/**
 * A successful read that never shows this user message means the insert did
 * not happen. Confirm that for a short window (the row is written before
 * the slow model call, so it is either there quickly or not at all), then
 * hand the text back. Failed reads do not count: they prove nothing.
 */
export const LATE_REPLY_ABSENT_CONFIRM_MS = 20_000;

const ATTACHED_PREFIX = "[Attached: ";

export type LateReplyMessage = {
  id: number | string;
  role: "user" | "assistant" | "system";
  content: string;
  createdAt?: string;
};

type LateReplyPendingJob = {
  id: string;
  userMessageId: number | string;
};

export type LateReplyLoadResult =
  | {
      ok: true;
      threadId: string | null;
      messages: LateReplyMessage[];
      pendingJob: LateReplyPendingJob | null;
    }
  | { ok: false };

export type LateReplyWatchResult =
  | {
      status: "reply";
      threadId: string;
      messages: LateReplyMessage[];
      restoreInput: false;
    }
  | {
      status: "pending-job";
      threadId: string;
      jobId: string;
      messages: LateReplyMessage[];
      restoreInput: false;
    }
  | {
      status: "timeout";
      threadId: string | null;
      messages: LateReplyMessage[] | null;
      error: string;
      restoreInput: false;
      canCheckAgain: true;
    }
  | { status: "not-saved"; error: string; restoreInput: true }
  | { status: "aborted"; restoreInput: false };

export function isChatGatewayTimeout(status: number, errorCode: string): boolean {
  return status >= 500 && errorCode === GATEWAY_TIMEOUT_ERROR_CODE;
}

/**
 * The server stores file turns as `[Attached: filename] <text>`. A plain
 * turn is stored exactly as sent.
 */
function storedContentMatchesSent(stored: string, sentText: string): boolean {
  if (stored === sentText) return true;
  if (!stored.startsWith(ATTACHED_PREFIX)) return false;
  const markerEnd = stored.indexOf("] ");
  if (markerEnd < ATTACHED_PREFIX.length) return false;
  return stored.slice(markerEnd + 2) === sentText;
}

function findPersistedUserMessage(
  messages: readonly LateReplyMessage[],
  sentText: string,
  baselineIds: ReadonlySet<string>
): LateReplyMessage | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== "user") continue;
    if (baselineIds.has(String(message.id))) continue;
    if (storedContentMatchesSent(message.content, sentText)) return message;
  }
  return null;
}

/** The assistant row for this user message, before any later user turn. */
function findAssistantReplyAfter(
  messages: readonly LateReplyMessage[],
  userMessageId: string
): LateReplyMessage | null {
  const start = messages.findIndex((message) => String(message.id) === userMessageId);
  for (let i = start + 1; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === "user") return null;
    if (message.role === "assistant") return message;
  }
  return null;
}

export async function pollForLateAssistantReply(args: {
  sentText: string;
  baselineIds: ReadonlySet<string>;
  /**
   * Previous active thread while a fresh send mints a new one. Its rows are
   * not this send, but a read of it still counts as the new message being
   * absent. Skipping it entirely left absentSince null, so a fresh send that
   * never inserted waited out the full window and then claimed the message
   * was saved.
   */
  excludedThreadId: string | null;
  signal: AbortSignal;
  load: () => Promise<LateReplyLoadResult>;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  now: () => number;
  intervalMs: number;
  timeoutMs: number;
  absentConfirmMs: number;
  onProgress?: (progress: { threadId: string; messages: LateReplyMessage[] }) => void;
}): Promise<LateReplyWatchResult> {
  const deadline = args.now() + args.timeoutMs;
  let absentSince: number | null = null;
  let lastSeen: { threadId: string; messages: LateReplyMessage[] } | null = null;

  while (!args.signal.aborted) {
    let loaded: LateReplyLoadResult;
    try {
      loaded = await args.load();
    } catch {
      if (args.signal.aborted) return { status: "aborted", restoreInput: false };
      loaded = { ok: false };
    }
    if (args.signal.aborted) return { status: "aborted", restoreInput: false };

    if (loaded.ok) {
      const excludedHit =
        args.excludedThreadId !== null &&
        loaded.threadId !== null &&
        loaded.threadId === args.excludedThreadId;
      // No thread yet, or still the previous active thread: this send's row
      // is not in the snapshot. Count it. Do not match messages on the
      // excluded thread, or its old assistant reply would look like ours.
      if (excludedHit || loaded.threadId === null) {
        absentSince = noteAbsence(absentSince, args.now());
        if (absenceConfirmed(absentSince, args.now(), args.absentConfirmMs)) {
          return notSaved();
        }
      } else {
        const user = findPersistedUserMessage(
          loaded.messages,
          args.sentText,
          args.baselineIds
        );
        if (!user) {
          absentSince = noteAbsence(absentSince, args.now());
          if (absenceConfirmed(absentSince, args.now(), args.absentConfirmMs)) {
            return notSaved();
          }
        } else {
          absentSince = null;
          const firstSight = lastSeen === null;
          lastSeen = { threadId: loaded.threadId, messages: loaded.messages };
          if (firstSight) {
            args.onProgress?.({ threadId: loaded.threadId, messages: loaded.messages });
          }
          const reply = findAssistantReplyAfter(loaded.messages, String(user.id));
          if (reply) {
            return {
              status: "reply",
              threadId: loaded.threadId,
              messages: loaded.messages,
              restoreInput: false
            };
          }
          if (
            loaded.pendingJob &&
            String(loaded.pendingJob.userMessageId) === String(user.id)
          ) {
            return {
              status: "pending-job",
              threadId: loaded.threadId,
              jobId: loaded.pendingJob.id,
              messages: loaded.messages,
              restoreInput: false
            };
          }
        }
      }
    }

    if (args.now() >= deadline) {
      return {
        status: "timeout",
        threadId: lastSeen?.threadId ?? null,
        messages: lastSeen?.messages ?? null,
        error: LATE_REPLY_TIMEOUT_MESSAGE,
        restoreInput: false,
        canCheckAgain: true
      };
    }

    await args.sleep(args.intervalMs, args.signal);
    if (args.signal.aborted) return { status: "aborted", restoreInput: false };
  }

  return { status: "aborted", restoreInput: false };
}

function noteAbsence(absentSince: number | null, markedAt: number): number {
  return absentSince === null ? markedAt : absentSince;
}

function absenceConfirmed(absentSince: number, markedAt: number, confirmMs: number): boolean {
  return markedAt - absentSince >= confirmMs;
}

function notSaved(): LateReplyWatchResult {
  return {
    status: "not-saved",
    error: LATE_REPLY_NOT_SAVED_MESSAGE,
    restoreInput: true
  };
}

type ActivePayload = {
  threadId: string | null;
  messages: LateReplyMessage[];
  pendingJob?: { id: string; threadId: string } | null;
};

type ThreadPayload = {
  threadId: string;
  messages: LateReplyMessage[];
};

type JobPayload = {
  id: string;
  userMessageId: number | string;
};

function isAbort(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

async function getEnvelope<T>(
  fetchImpl: typeof fetch,
  url: string,
  signal: AbortSignal
): Promise<T | null> {
  const res = await fetchImpl(url, { cache: "no-store", signal });
  const env = await parseEnvelope<T>(res);
  if (!env.ok) return null;
  return env.data;
}

function matchingPendingId(
  pending: { id: string; threadId: string } | null | undefined,
  threadId: string | null
): string | null {
  if (!threadId || !pending) return null;
  if (pending.threadId !== threadId) return null;
  return pending.id;
}

async function readJobById(
  fetchImpl: typeof fetch,
  businessId: string,
  jobId: string,
  signal: AbortSignal
): Promise<LateReplyPendingJob | null> {
  try {
    const job = await getEnvelope<JobPayload>(
      fetchImpl,
      `/api/dashboard/chat/jobs/${encodeURIComponent(jobId)}?businessId=${encodeURIComponent(businessId)}`,
      signal
    );
    if (!job) return null;
    return { id: job.id, userMessageId: job.userMessageId };
  } catch (err) {
    if (isAbort(err)) throw err;
    return null;
  }
}

async function readPendingJobForThread(
  fetchImpl: typeof fetch,
  businessId: string,
  threadId: string,
  signal: AbortSignal
): Promise<LateReplyPendingJob | null> {
  try {
    const active = await getEnvelope<ActivePayload>(
      fetchImpl,
      `/api/dashboard/chat?businessId=${encodeURIComponent(businessId)}`,
      signal
    );
    const jobId = matchingPendingId(active === null ? null : active.pendingJob, threadId);
    if (!jobId) return null;
    return await readJobById(fetchImpl, businessId, jobId, signal);
  } catch (err) {
    if (isAbort(err)) throw err;
    return null;
  }
}

/**
 * Read the thread we already know, or the active thread when a fresh send
 * has not told us the new id yet. A pending job is included only when it
 * belongs to that same thread, so a stale job cannot steal the watch.
 */
export async function loadLateReplySnapshot(args: {
  businessId: string;
  threadId: string | null;
  signal: AbortSignal;
  fetchImpl: typeof fetch;
}): Promise<LateReplyLoadResult> {
  try {
    if (args.threadId) {
      const thread = await getEnvelope<ThreadPayload>(
        args.fetchImpl,
        `/api/dashboard/chat/threads/${encodeURIComponent(args.threadId)}/messages`,
        args.signal
      );
      if (!thread) return { ok: false };
      const pendingJob = await readPendingJobForThread(
        args.fetchImpl,
        args.businessId,
        args.threadId,
        args.signal
      );
      return {
        ok: true,
        threadId: thread.threadId,
        messages: thread.messages,
        pendingJob
      };
    }

    const active = await getEnvelope<ActivePayload>(
      args.fetchImpl,
      `/api/dashboard/chat?businessId=${encodeURIComponent(args.businessId)}`,
      args.signal
    );
    if (!active) return { ok: false };
    const jobId = matchingPendingId(active.pendingJob, active.threadId);
    const pendingJob = jobId
      ? await readJobById(args.fetchImpl, args.businessId, jobId, args.signal)
      : null;
    return {
      ok: true,
      threadId: active.threadId,
      messages: active.messages,
      pendingJob
    };
  } catch {
    return { ok: false };
  }
}
