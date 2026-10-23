/**
 * One Square HTTP call. Status codes come back to the caller. Network
 * failures and timeouts throw SquareOAuthError so every caller shares
 * the same two failure modes.
 */
import { SquareOAuthError } from "@/lib/square/errors";
import { SQUARE_REQUEST_TIMEOUT_MS } from "@/lib/square/config";

export type SquareHttpResult = { status: number; body: unknown };

async function readBody(res: Response): Promise<unknown> {
  const text = await res.text();
  if (text.length === 0) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export async function squareHttp(args: {
  url: string;
  method: "GET" | "POST" | "DELETE";
  headers?: Record<string, string>;
  body?: unknown;
  fetchImpl?: typeof fetch;
}): Promise<SquareHttpResult> {
  const fetchImpl = args.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await fetchImpl(args.url, {
      method: args.method,
      headers: {
        Accept: "application/json",
        ...(args.body === undefined ? {} : { "Content-Type": "application/json" }),
        ...args.headers
      },
      ...(args.body === undefined ? {} : { body: JSON.stringify(args.body) }),
      signal: AbortSignal.timeout(SQUARE_REQUEST_TIMEOUT_MS)
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name === "TimeoutError" || name === "AbortError") {
      throw new SquareOAuthError("upstream_timeout", "Square did not respond");
    }
    throw new SquareOAuthError("request_failed", "Square could not be reached");
  }
  return { status: res.status, body: await readBody(res) };
}
