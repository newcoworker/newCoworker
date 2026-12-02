/**
 * Report an agreed callback from the SMS worker to the app.
 *
 * The SMS worker cannot call the recorder directly (it runs in Deno,
 * the recorder in Node), so it POSTs to /api/internal/agreed-callback,
 * which calls recordAgreedCallback. This module holds that POST so the
 * worker's timeout is testable from vitest: the worker's index.ts runs
 * under Deno and cannot be imported by the Node suite, while this
 * module is pure except for the injected fetch, like every other
 * `_shared` module.
 *
 * The pre-filter is zone independent: hasAgreedCallback checks only the
 * shape (agreement + anchor). A "today" or "tonight" time that is past
 * on the business clock may still be ahead for the contact, so the
 * report must not drop it here; the recorder applies the contact zone
 * and does the due-time past check, and a retried post is safe.
 *
 * Best-effort by design: the report is awaited inline on the
 * delivered-reply path, so a hung POST must never stall the reply. The
 * POST times out after 8 s, like the worker's other app calls, and any
 * failure is only logged, never thrown, so the reply path keeps going.
 *
 * Deno-compatible, no imports: fetch, AbortSignal, Intl and Date only.
 */

import { hasAgreedCallback } from "./agreed_callback.ts";

/** The report POST times out after 8 s, like the worker's other app calls. */
export const AGREED_CALLBACK_REPORT_TIMEOUT_MS = 8_000;

/** Minimal fetch shape, injected so the transport is testable. */
export type AgreedCallbackReportFetch = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  }
) => Promise<unknown>;

export type AgreedCallbackReportArgs = {
  businessId: string;
  contactE164: string;
  /** The AI reply the callback was agreed in. */
  reply: string;
  /** The lead's message this reply answers; gates "tomorrow ... works". */
  leadText: string;
  jobId: string;
  isStaff: boolean;
};

export type AgreedCallbackReportDeps = {
  /** Injected fetch; the real `fetch` in the worker. */
  fetchImpl: AgreedCallbackReportFetch;
  /** Platform base URL; empty means this deployment cannot report. */
  base: string;
  /** Gateway token; empty means this deployment cannot report. */
  token: string;
  /** Override for tests; defaults to AGREED_CALLBACK_REPORT_TIMEOUT_MS. */
  timeoutMs?: number;
};

/**
 * POST one agreed callback to the app, or nothing when there is nothing
 * to report. Never throws: a hung POST is aborted after `timeoutMs`
 * and the failure is only logged, so the delivered-reply path that
 * awaits this keeps going.
 */
export async function reportAgreedCallback(
  deps: AgreedCallbackReportDeps,
  args: AgreedCallbackReportArgs
): Promise<void> {
  if (args.isStaff) return;
  if (!args.contactE164 || args.reply.trim().length === 0) return;
  if (!deps.base || !deps.token) return;
  try {
    if (!hasAgreedCallback([args.reply], [args.leadText])) return;
    await deps.fetchImpl(`${deps.base}/api/internal/agreed-callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${deps.token}` },
      body: JSON.stringify({
        businessId: args.businessId,
        contactE164: args.contactE164,
        aiText: args.reply,
        leadText: args.leadText,
        jobId: args.jobId
      }),
      signal: AbortSignal.timeout(deps.timeoutMs ?? AGREED_CALLBACK_REPORT_TIMEOUT_MS)
    });
  } catch (e) {
    console.error("agreed-callback report", e instanceof Error ? e.message : String(e));
  }
}
