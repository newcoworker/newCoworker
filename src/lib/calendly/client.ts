/**
 * Direct Calendly API client (Personal Access Token transport), the ONLY
 * Calendly transport since the Nango OAuth path was removed in the 2026-07
 * dead-code sweep. Requests go straight to api.calendly.com with the
 * tenant's PAT as the bearer, returning the `{ data } | null` contract the
 * calendar-tools Calendly cores expect:
 *   - 401, or a 403 whose body says the token is revoked or invalid → null
 *     (possible auth rejection; callers record it and flip needs_reauth
 *     only after a sustained streak);
 *   - any other 403 → throw (transient, same as a 5xx: an outage body
 *     such as "could not be authorized, try again" is not a dead token);
 *   - other non-2xx → throw (mapped by handlers.ts to calendar_lookup_failed
 *     / calendar_book_failed);
 *   - 2xx with a non-empty non-JSON body → throw (retryable, not a
 *     rejected token). An empty 2xx (204 from DELETE) stays { data: null };
 *   - timeouts/network failures → throw with a typed code.
 */
import { logger } from "@/lib/logger";

export const CALENDLY_API_BASE_URL = "https://api.calendly.com";
/** Outbound budget per API call, fail fast on a stuck upstream. */
export const CALENDLY_REQUEST_TIMEOUT_MS = 15_000;

export class CalendlyApiError extends Error {
  constructor(
    public readonly code: "request_failed" | "upstream_timeout" | "upstream_unreachable",
    message: string,
    public readonly status?: number
  ) {
    super(message);
    this.name = "CalendlyApiError";
  }
}

/**
 * A 5xx, a timeout, or a network failure. These clear an auth-rejection
 * streak. A 401 does not, and neither does a 403 that is only transient.
 */
export function isCalendlyTransientFailure(err: unknown): boolean {
  if (!(err instanceof CalendlyApiError)) return false;
  if (err.code === "upstream_timeout" || err.code === "upstream_unreachable") return true; // pragma: allowlist secret
  return typeof err.status === "number" && err.status >= 500 && err.status <= 599;
}

/** A 403 body that names a revoked or invalid token, not an outage. */
function calendlyBodySaysTokenRejected(body: string): boolean {
  const text = body.toLowerCase();
  if (text.includes("revok")) return true; // pragma: allowlist secret
  // "invalid token", "the access token is invalid", and the same words
  // reversed. The gap allows the short words between them ("access", "is").
  return /invalid[\s\S]{0,40}token|token[\s\S]{0,40}invalid/.test(text);
}

/** Short log body: drop the PAT and bearer material, then clip. */
function redactCalendlyLogBody(body: string, accessToken: string): string {
  let out = body;
  if (accessToken.length > 0) out = out.split(accessToken).join("[redacted]");
  out = out.replace(/\b(bearer)\s+\S+/gi, "$1 [redacted]");
  return out.slice(0, 300);
}

function logCalendlyFailure(
  req: CalendlyDirectRequest,
  status: number,
  body: string,
  accessToken: string
): void {
  logger.warn("calendly direct api call failed", {
    endpoint: req.endpoint,
    status,
    body: redactCalendlyLogBody(body, accessToken)
  });
}

export type CalendlyDirectRequest = {
  /** Path on api.calendly.com, e.g. "/users/me". */
  endpoint: string;
  method: "GET" | "POST" | "DELETE";
  params?: Record<string, string>;
  data?: unknown;
};

/**
 * Authenticated JSON call with the `{ data } | null` contract described in
 * the module doc.
 */
export async function calendlyDirectRequest(
  accessToken: string,
  req: CalendlyDirectRequest
): Promise<{ data: unknown } | null> {
  const url = new URL(`${CALENDLY_API_BASE_URL}${req.endpoint}`);
  for (const [k, v] of Object.entries(req.params ?? {})) {
    url.searchParams.set(k, v);
  }

  const ac = new AbortController();
  const timeout = setTimeout(() => ac.abort(), CALENDLY_REQUEST_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url.toString(), {
      method: req.method,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
        ...(req.data === undefined ? {} : { "Content-Type": "application/json" })
      },
      ...(req.data === undefined ? {} : { body: JSON.stringify(req.data) }),
      signal: ac.signal
    });
  } catch (err) {
    const aborted = (err as Error)?.name === "AbortError";
    throw new CalendlyApiError(
      aborted ? "upstream_timeout" : "upstream_unreachable",
      aborted ? "Calendly API timed out" : "Calendly API unreachable"
    );
  } finally {
    clearTimeout(timeout);
  }

  const bodyText = await res.text().catch(() => "");
  if (res.status === 401 || res.status === 403) {
    logCalendlyFailure(req, res.status, bodyText, accessToken);
    // Only 401 is an auth rejection by itself. A 403 counts only when the
    // body says the token is revoked or invalid. Calendly's outage 403
    // ("could not be authorized, try again") is transient.
    if (res.status === 401 || calendlyBodySaysTokenRejected(bodyText)) return null;
    throw new CalendlyApiError(
      "request_failed",
      `Calendly API ${req.method} ${req.endpoint} failed (${res.status})`,
      res.status
    );
  }
  if (!res.ok) {
    logCalendlyFailure(req, res.status, bodyText, accessToken);
    throw new CalendlyApiError(
      "request_failed",
      `Calendly API ${req.method} ${req.endpoint} failed (${res.status})`,
      res.status
    );
  }
  if (bodyText.trim().length === 0) {
    // 204 / empty success (webhook DELETE). Not an auth signal.
    return { data: null };
  }
  try {
    return { data: JSON.parse(bodyText) as unknown };
  } catch {
    throw new CalendlyApiError(
      "request_failed",
      `Calendly API ${req.method} ${req.endpoint} returned a non-JSON body (${res.status})`,
      res.status
    );
  }
}

export type CalendlyTokenVerification =
  | { ok: true; userUri: string; name: string | null; email: string | null }
  | { ok: false; reason: "invalid_token" | "request_failed" };

/**
 * Verify a PAT end-to-end (GET /users/me) and capture the connected
 * account's identity for the dashboard card. Never throws, the connect
 * flow reports the outcome instead of 500ing.
 */
export async function verifyCalendlyToken(
  accessToken: string
): Promise<CalendlyTokenVerification> {
  try {
    const res = await calendlyDirectRequest(accessToken, {
      endpoint: "/users/me",
      method: "GET"
    });
    if (!res) return { ok: false, reason: "invalid_token" };
    const resource = (res.data as {
      resource?: { uri?: string; name?: string; email?: string };
    })?.resource;
    // The user URI is the account's stable identity, the multi-connection
    // dedupe key. A /users/me success without one is not a usable account.
    if (typeof resource?.uri !== "string" || resource.uri.length === 0) {
      return { ok: false, reason: "invalid_token" };
    }
    return {
      ok: true,
      userUri: resource.uri,
      name: typeof resource?.name === "string" ? resource.name : null,
      email: typeof resource?.email === "string" ? resource.email : null
    };
  } catch {
    return { ok: false, reason: "request_failed" };
  }
}
