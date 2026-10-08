/**
 * Client-side companion to `src/lib/api-response.ts`.
 *
 * The server envelope is `{ ok: true, data }` on success and
 * `{ ok: false, error: { code, message } }` on failure. Every browser fetch
 * against our own Next.js API routes goes through `parseEnvelope`, which
 * (a) always returns the envelope shape (never throws) and
 * (b) synthesises a canonical error when the body is missing or not JSON,
 *     so callers can narrow on `ok` without a try/catch. A non-JSON 5xx
 *     uses GATEWAY_TIMEOUT_ERROR_CODE; any other non-JSON body stays
 *     INTERNAL_SERVER_ERROR.
 *
 * Kept separate from `api-response.ts` because that file imports
 * `next/server` (Node-only) and cannot be pulled into a `"use client"`
 * component.
 */

export type ApiEnvelope<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string } };

/**
 * Non-JSON 5xx (Cloudflare 524, Vercel/HTML 502, empty body). Distinct from
 * a JSON INTERNAL_SERVER_ERROR so dashboard chat can wait for a turn the
 * server already saved instead of asking the owner to resend.
 */
export const GATEWAY_TIMEOUT_ERROR_CODE = "GATEWAY_TIMEOUT";

export async function parseEnvelope<T>(res: Response): Promise<ApiEnvelope<T>> {
  try {
    return (await res.json()) as ApiEnvelope<T>;
  } catch {
    // 5xx + non-JSON usually means a Vercel/Cloudflare gateway page,
    // most often a 502 returned because the function timed out or
    // was killed by the platform reaper. Showing the literal "Unexpected
    // server response" is technically true but actively unhelpful: the
    // owner has no idea whether to retry or call support.
    //
    // 4xx + non-JSON is much rarer (a misconfigured proxy stripping
    // the body, an HTML error page from an upstream load balancer);
    // keep the canonical copy there because "the server is taking
    // longer than usual" would be misleading for an actual 4xx.
    if (res.status >= 500) {
      return {
        ok: false,
        error: {
          code: GATEWAY_TIMEOUT_ERROR_CODE,
          message: "Your coworker is taking longer than usual to reply. Please try again in a moment."
        }
      };
    }
    return {
      ok: false,
      error: {
        code: "INTERNAL_SERVER_ERROR",
        message: "Unexpected server response"
      }
    };
  }
}
