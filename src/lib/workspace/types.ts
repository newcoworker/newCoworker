/**
 * Transport-neutral types for workspace (Gmail / Calendar / Microsoft Graph)
 * API calls.
 *
 * These live in their own module, free of imports, so the proxy and its
 * direct transport can share them without an import cycle.
 *
 * The request shape callers actually use is a small, stable subset. The full
 * set of fields any caller passes today is exactly the five below.
 */

/**
 * Identifies one connected workspace account.
 *
 * Both fields name a row in `workspace_oauth_connections`, which stays the
 * registry of connected accounts regardless of which transport serves it.
 * `providerConfigKey` names the provider (`google`, `outlook`, and the older
 * key spellings). `connectionId` is opaque.
 */
export type WorkspaceLink = {
  connectionId: string;
  providerConfigKey: string;
};

export type WorkspaceProxyMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type WorkspaceProxyArgs = {
  /** Provider-relative path, e.g. `/gmail/v1/users/me/messages`. */
  endpoint: string;
  /** Defaults to GET when omitted. */
  method?: WorkspaceProxyMethod;
  data?: unknown;
  headers?: Record<string, string>;
  params?: Record<string, string>;
  /**
   * Aborts the provider HTTP call and its body after this many milliseconds
   * when `signal` is omitted. Omitted means the transport default (20s).
   * Calendar search passes `signal` instead, so this timer does not start
   * again after a slow token refresh.
   */
  timeoutMs?: number;
  /**
   * Cancels the provider fetch. Token refresh is not tied to this signal:
   * a refresh already started finishes on its own cap, and a fetch is not
   * started once the signal has aborted.
   */
  signal?: AbortSignal;
};

/**
 * The narrow response contract.
 *
 * Callers only ever read `.status` and `.data`, so this is everything they get.
 * That is the point: an axios response type would keep a client library in
 * the signature of every consumer. Callers only need status and data.
 *
 * `data` is `unknown` rather than `any` so callers must cast deliberately. They
 * already do, at every site.
 */
export type WorkspaceProxyResponse = {
  status: number;
  data: unknown;
};
