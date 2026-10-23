/**
 * Direct Zoom API client (first-party OAuth transport).
 *
 * `getZoomAccessToken` is the token manager: it returns a live access token
 * for the business's direct connection, refreshing when <60s of validity
 * remain. Zoom ROTATES refresh tokens (the presented token is single-use),
 * so refreshes are single-flighted per business and the new pair is
 * persisted BEFORE the access token is handed out, two concurrent callers
 * racing a rotation would otherwise strand the connection.
 *
 * Cross-instance races (the in-process single-flight can't see other
 * servers) are handled with an optimistic-concurrency fence on updated_at:
 * a losing refresher re-reads the row and adopts the winner's rotation
 * instead of flagging the connection or clobbering the newer pair.
 *
 * `zoomApiRequest` mirrors the calendly-direct response contract:
 *   - 401/403 → null (revoked token, "not connected" semantics);
 *   - other non-2xx → throw ZoomApiError("request_failed");
 *   - timeouts/network failures → throw with a typed code.
 */
import { logger } from "@/lib/logger";
import {
  getZoomConnection,
  updateZoomConnectionIdentity,
  updateZoomTokens,
  type ZoomConnectionRow
} from "@/lib/db/zoom-connections";
import {
  fetchZoomUserProfile,
  refreshZoomTokens,
  ZOOM_API_BASE_URL,
  ZoomOAuthError
} from "@/lib/zoom/oauth";
import { markConnectionNeedsReauth, stampConnectionHealthy } from "@/lib/connections/reauth";
import { noteZoomTokenScopes } from "@/lib/bookings/attendance";

/** Refresh when less than this much validity remains. */
export const ZOOM_TOKEN_REFRESH_MARGIN_MS = 60_000;
/** Outbound budget per API call, fail fast on a stuck upstream. */
export const ZOOM_API_TIMEOUT_MS = 15_000;

export class ZoomApiError extends Error {
  constructor(
    public readonly code: "request_failed" | "upstream_timeout" | "upstream_unreachable",
    message: string,
    public readonly status?: number
  ) {
    super(message);
    this.name = "ZoomApiError";
  }
}

/**
 * In-flight refreshes keyed by business, every concurrent caller awaits the
 * same rotation instead of burning the single-use refresh token twice.
 */
const inflightRefreshes = new Map<string, Promise<string | null>>();

/** Test-only: reset the single-flight table between cases. */
export function resetZoomRefreshStateForTests(): void {
  inflightRefreshes.clear();
}

async function refreshAndPersist(
  businessId: string,
  row: ZoomConnectionRow
): Promise<string | null> {
  let tokens;
  try {
    // The row's own client env, never the allow list: a grant refreshes
    // against whichever Marketplace client issued it.
    tokens = await refreshZoomTokens(row.refreshToken, row.oauth_client_env);
  } catch (err) {
    if (err instanceof ZoomOAuthError && err.code === "invalid_grant") {
      // Zoom rejected the grant itself. Either the owner revoked access, or
      // ANOTHER INSTANCE already consumed this single-use refresh token
      // (the in-process single-flight can't see other servers). Re-read
      // before concluding: if the row rotated since we read it, use the
      // newer pair instead of flagging a healthy connection as needs_reauth.
      const latest = await getZoomConnection(businessId);
      if (latest && latest.is_active && !latest.needs_reauth && latest.updated_at !== row.updated_at) {
        return latest.accessToken;
      }
      logger.warn("zoom refresh token rejected; connection needs reconnect", {
        businessId,
        connectionId: row.id
      });
      await markConnectionNeedsReauth("zoom_connections", row.id);
      return null;
    }
    throw err;
  }
  // The scope string rides on the token response only. A warning must not
  // fail the rotation: the refresh token Zoom just issued is already the
  // only one that works.
  try {
    await noteZoomTokenScopes(businessId, tokens.scope);
  } catch (err) {
    logger.warn("zoom scope note failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
  // Persist the rotated pair BEFORE handing the access token out, the old
  // refresh token is already dead on Zoom's side. The updated_at fence keeps
  // a slower concurrent refresher from clobbering a newer rotation.
  const stored = await updateZoomTokens(businessId, tokens, row.updated_at);
  if (!stored) {
    const latest = await getZoomConnection(businessId);
    if (latest && latest.is_active && !latest.needs_reauth) return latest.accessToken;
  } else {
    await stampConnectionHealthy("zoom_connections", row.id).catch((err) => {
      logger.warn("zoom last_healthy_at stamp failed", {
        businessId,
        connectionId: row.id,
        error: String(err)
      });
    });
  }
  return tokens.accessToken;
}

/**
 * A live access token for the business's ACTIVE direct connection, or null
 * when there is no usable connection (none stored, soft-disabled, or the
 * refresh grant was rejected). Transient refresh failures throw.
 */
export async function getZoomAccessToken(
  businessId: string,
  now = Date.now()
): Promise<string | null> {
  const row = await getZoomConnection(businessId);
  if (!row || !row.is_active || row.needs_reauth) return null;
  // A wiped pair (Zoom-side deauthorization) is not a usable connection,
  // even if the row was later force-reactivated: never send an empty bearer.
  if (row.accessToken.length === 0 || row.refreshToken.length === 0) return null;

  const expiresAt = new Date(row.token_expires_at).getTime();
  if (Number.isFinite(expiresAt) && expiresAt - now > ZOOM_TOKEN_REFRESH_MARGIN_MS) {
    return row.accessToken;
  }

  const existing = inflightRefreshes.get(businessId);
  if (existing) return existing;

  const refresh = refreshAndPersist(businessId, row).finally(() => {
    inflightRefreshes.delete(businessId);
  });
  inflightRefreshes.set(businessId, refresh);
  return refresh;
}

export type ZoomApiRequestSpec = {
  /** Path on api.zoom.us/v2, e.g. "/users/me/meetings". */
  endpoint: string;
  method: "GET" | "POST" | "PATCH" | "DELETE";
  params?: Record<string, string>;
  data?: unknown;
};

/**
 * Authenticated JSON call with the resolver-compatible contract described
 * in the module doc. 204s resolve to `{ data: null }`.
 */
export async function zoomApiRequest(
  accessToken: string,
  req: ZoomApiRequestSpec
): Promise<{ data: unknown } | null> {
  const url = new URL(`${ZOOM_API_BASE_URL}${req.endpoint}`);
  for (const [k, v] of Object.entries(req.params ?? {})) {
    url.searchParams.set(k, v);
  }

  const ac = new AbortController();
  const timeout = setTimeout(() => ac.abort(), ZOOM_API_TIMEOUT_MS);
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
    throw new ZoomApiError(
      aborted ? "upstream_timeout" : "upstream_unreachable",
      aborted ? "Zoom API timed out" : "Zoom API unreachable"
    );
  } finally {
    clearTimeout(timeout);
  }

  if (res.status === 401 || res.status === 403) {
    // Revoked / insufficient token: "not connected" semantics.
    return null;
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    logger.warn("zoom direct api call failed", {
      endpoint: req.endpoint,
      status: res.status,
      body: text.slice(0, 300)
    });
    throw new ZoomApiError(
      "request_failed",
      `Zoom API ${req.method} ${req.endpoint} failed (${res.status})`,
      res.status
    );
  }
  if (res.status === 204) return { data: null };
  return { data: await res.json().catch(() => null) };
}

/**
 * Convenience: resolve the business's token (refreshing as needed) and make
 * the call. Null when the business has no usable direct connection.
 */
export async function zoomRequestForBusiness(
  businessId: string,
  req: ZoomApiRequestSpec
): Promise<{ data: unknown } | null> {
  const accessToken = await getZoomAccessToken(businessId);
  if (accessToken === null) return null;
  return zoomApiRequest(accessToken, req);
}

export type ZoomIdentityBackfillDeps = {
  getConnection?: typeof getZoomConnection;
  getToken?: typeof getZoomAccessToken;
  fetchProfile?: typeof fetchZoomUserProfile;
  persistIdentity?: typeof updateZoomConnectionIdentity;
};

async function backfillZoomIdentityCore(
  businessId: string,
  deps: ZoomIdentityBackfillDeps
): Promise<boolean> {
  /* c8 ignore start -- production defaults; tests inject */
  const getConnection = deps.getConnection ?? getZoomConnection;
  const getToken = deps.getToken ?? getZoomAccessToken;
  const fetchProfile = deps.fetchProfile ?? fetchZoomUserProfile;
  const persistIdentity = deps.persistIdentity ?? updateZoomConnectionIdentity;
  /* c8 ignore stop */

  const row = await getConnection(businessId);
  if (!row || !row.is_active || row.zoom_user_id !== null) return false;

  const token = await getToken(businessId);
  if (!token) return false;

  const profile = await fetchProfile(token);
  if (!profile?.zoomUserId) return false;

  await persistIdentity(businessId, {
    zoomUserId: profile.zoomUserId,
    email: profile.email,
    displayName: profile.displayName
  });
  return true;
}

/**
 * Lazy identity repair: a connect whose users/me fetch failed leaves
 * `zoom_user_id` null, and webhook host routing (transcript auto-import,
 * deauthorization) can never match that tenant. Called from the connection
 * GET route so the next dashboard visit heals the row. Best-effort, never
 * throws; true when the row was repaired.
 */
export async function backfillZoomIdentityIfMissing(
  businessId: string,
  deps: ZoomIdentityBackfillDeps = {}
): Promise<boolean> {
  try {
    return await backfillZoomIdentityCore(businessId, deps);
  } catch (err) {
    logger.warn("zoom identity backfill failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return false;
  }
}
