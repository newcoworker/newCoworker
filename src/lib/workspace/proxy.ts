/**
 * The single seam every workspace (Gmail / Calendar / Microsoft Graph) API call
 * goes through.
 *
 * Every live connection is first-party OAuth. The row's `transport` column is
 * `direct`, and this module holds the access token and calls the provider.
 * A leftover `transport = 'nango'` row is dead even when `is_active` is true:
 * the broker is gone, so the call returns null and nothing is contacted.
 *
 * ## Two entry points, deliberately
 *
 * `workspaceProxyForBusiness` THROWS on any non-2xx. Most callers only want
 * "did this work", and the throw is what keeps a send Gmail refused from being
 * reported as a success, or a 500 from an email poll being read as "no new
 * mail".
 *
 * `workspaceProxyStatusForBusiness` returns `{ status, data }` for a provider
 * ERROR response, so a caller that must tell a 403 (scope revoked, reconnect)
 * from a 429 (back off) from a 404 (fall through to a scan) can branch on it. A
 * transport failure carrying no response still throws, because there is no
 * status to report and inventing one would be worse than propagating.
 *
 * A `null` return means "no usable connection": no row for this business, a
 * leftover nango-transport row, or a direct row whose grant is dead. Callers
 * surface `email_not_connected` rather than an error.
 */
import { getWorkspaceOAuthConnectionByNangoIds } from "@/lib/db/workspace-oauth-connections";
import { providerFromKey } from "@/lib/voice-tools/connections";
import { getMicrosoftAccessToken } from "@/lib/microsoft/client";
import { GRAPH_API_BASE_URL } from "@/lib/microsoft/oauth";
import { getGoogleAccessToken } from "@/lib/google/client";
import { GOOGLE_API_BASE_URL } from "@/lib/google/oauth";
import { isDeadNangoWorkspaceTransport } from "./dead-nango";
import { DirectTransportUnreachable, directProviderRequest } from "./direct-transport";
import type { WorkspaceLink, WorkspaceProxyArgs, WorkspaceProxyResponse } from "./types";

export type { WorkspaceLink, WorkspaceProxyArgs, WorkspaceProxyResponse } from "./types";

/**
 * Where each first-party provider's API lives, and how to get a live token for
 * it. Adding a provider is one entry here plus its own oauth/client pair.
 *
 * TOTAL, not `Partial`. `providerFromKey` can only answer `google` or
 * `microsoft`, so with both present a lookup can no longer miss, and the type
 * now says so: a third provider added to that union will fail to compile until
 * it has a client here.
 */
type DirectClient = {
  baseUrl: string;
  getAccessToken(connectionRowId: string): Promise<string | null>;
};

const DIRECT_CLIENTS: Record<"google" | "microsoft", DirectClient> = {
  microsoft: {
    baseUrl: GRAPH_API_BASE_URL,
    getAccessToken: getMicrosoftAccessToken
  },
  google: {
    baseUrl: GOOGLE_API_BASE_URL,
    getAccessToken: getGoogleAccessToken
  }
};

/**
 * Which transport serves this connection.
 *
 * Returns `null` for "no usable connection": no row, a leftover nango row
 * (active or not), or a direct row whose grant is dead.
 */
function deadlineElapsed(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function timeoutNow(): never {
  throw new DirectTransportUnreachable("upstream_timeout", "Provider request timed out");
}

async function directProxy(
  businessId: string,
  link: WorkspaceLink,
  config: WorkspaceProxyArgs
): Promise<WorkspaceProxyResponse | null> {
  if (deadlineElapsed(config.signal)) timeoutNow();
  const row = await getWorkspaceOAuthConnectionByNangoIds(
    businessId,
    link.providerConfigKey,
    link.connectionId
  );
  if (deadlineElapsed(config.signal)) timeoutNow();
  // A nango row is unusable even when is_active is true. Any other non-direct
  // value is unusable too: only a direct grant has a token we can spend.
  if (!row || isDeadNangoWorkspaceTransport(row.transport) || row.transport !== "direct") {
    return null;
  }

  const client = DIRECT_CLIENTS[providerFromKey(row.provider_config_key)];

  // Token refresh is not tied to the deadline. A refresh that has started
  // finishes and writes the new token on its own cap. The fetch below does not.
  const accessToken = await client.getAccessToken(row.id);
  if (deadlineElapsed(config.signal)) timeoutNow();
  if (!accessToken) return null;

  return directProviderRequest(client.baseUrl, accessToken, {
    endpoint: config.endpoint,
    method: config.method,
    data: config.data,
    params: config.params,
    headers: config.headers,
    signal: config.signal,
    timeoutMs: config.signal ? undefined : config.timeoutMs
  });
}

/**
 * Calls a provider API on behalf of one connected workspace account.
 *
 * `link` must match a row in `workspace_oauth_connections` for `businessId`;
 * the lookup re-verifies that before spending a token, so a caller cannot
 * reach another tenant's connection by guessing ids.
 *
 * Returns `null` when no usable connection exists for this business. Throws
 * when the provider rejects the request.
 */
export async function workspaceProxyForBusiness(
  businessId: string,
  link: WorkspaceLink,
  config: WorkspaceProxyArgs
): Promise<WorkspaceProxyResponse | null> {
  return directProxy(businessId, link, config);
}

/**
 * Same request as `workspaceProxyForBusiness`, but a provider ERROR response
 * comes back as `{ status, data }` instead of throwing, for callers that branch
 * on the code. A transport failure with no response still throws.
 *
 * Use this only where the status actually changes what the caller does.
 */
export async function workspaceProxyStatusForBusiness(
  businessId: string,
  link: WorkspaceLink,
  config: WorkspaceProxyArgs
): Promise<WorkspaceProxyResponse | null> {
  try {
    return await directProxy(businessId, link, config);
  } catch (err) {
    const normalized = directErrorResponse(err);
    if (!normalized) throw err;
    return normalized;
  }
}

/**
 * Reads the HTTP status off a rejected DIRECT call, or undefined when the
 * failure carried no response at all (DNS, timeout, socket reset), which still
 * has to propagate: there is no status to report and inventing one would be
 * worse.
 */
function directErrorResponse(err: unknown): WorkspaceProxyResponse | undefined {
  if (!err || typeof err !== "object") return undefined;
  const response = (err as { response?: unknown }).response;
  if (!response || typeof response !== "object") return undefined;
  const { status, data } = response as { status?: unknown; data?: unknown };
  if (typeof status !== "number" || !Number.isFinite(status)) return undefined;
  if (status < 100 || status > 599) return undefined;
  return { status, data };
}
