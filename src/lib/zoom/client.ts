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
import {
  ZOOM_PAST_PARTICIPANT_SCOPE,
  zoomTokenLacksPastParticipantScope
} from "@/lib/bookings/attendance-core";
import {
  classifyProviderSignal,
  isTransientProviderStatus
} from "@/lib/connections/health";
import { providerCallBlocked, recordProviderSignal } from "@/lib/connections/health-monitor";

/** Refresh when less than this much validity remains. */
export const ZOOM_TOKEN_REFRESH_MARGIN_MS = 60_000;
/** Outbound budget per API call, fail fast on a stuck upstream. */
export const ZOOM_API_TIMEOUT_MS = 15_000;

export class ZoomApiError extends Error {
  constructor(
    public readonly code:
      | "request_failed"
      | "upstream_timeout"
      | "upstream_unreachable"
      | "missing_scope",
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
      await noteZoomHealth({
        provider: "zoom",
        businessId,
        connectionId: row.id,
        status: "needs_reauth",
        notify: false
      });
      return null;
    }
    if (
      err instanceof ZoomOAuthError &&
      (err.code === "upstream_timeout" ||
        err.code === "upstream_unreachable" ||
        isTransientProviderStatus(err.status))
    ) {
      await noteZoomHealth({
        provider: "zoom",
        businessId,
        connectionId: row.id,
        status: "degraded",
        httpStatus: err.status ?? null
      });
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
    await noteZoomHealth({
      provider: "zoom",
      businessId,
      connectionId: row.id,
      status: "healthy",
      notify: false,
      // A refresh does not prove a missing Zoom scope was added.
      preserveMissingScope: true // pragma: allowlist secret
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
  if (await providerCallBlocked("zoom", row.id)) {
    throw new ZoomApiError("request_failed", "Zoom API skipped during provider backoff", 503);
  }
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

type ZoomApiCallResult =
  | { data: unknown }
  | { rejected: 401 | 403; health: "needs_reauth" | "degraded" | "missing_scope" | "healthy" | "other" };

async function callZoomApi(
  accessToken: string,
  req: ZoomApiRequestSpec
): Promise<ZoomApiCallResult> {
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

  const failureText = res.ok ? "" : await res.text().catch(() => "");
  const failureClass = res.ok
    ? "other"
    : classifyProviderSignal({ httpStatus: res.status, body: failureText });
  if (failureClass === "missing_scope") {
    throw new ZoomApiError(
      "missing_scope",
      `Zoom API ${req.method} ${req.endpoint} is missing a scope (${res.status})`,
      res.status
    );
  }
  if (res.status === 401 || res.status === 403) {
    // 401, and a 403 whose body says the token was revoked, need a reconnect.
    // Any other 403 is a permission, plan, or resource denial: still "not
    // connected" to the caller, and not a health change.
    return { rejected: res.status, health: failureClass };
  }
  if (!res.ok) {
    if (failureClass !== "degraded") {
      logger.warn("zoom direct api call failed", {
        endpoint: req.endpoint,
        status: res.status,
        body: failureText.slice(0, 300)
      });
    }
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
 * Authenticated JSON call with the resolver-compatible contract described
 * in the module doc. 204s resolve to `{ data: null }`. 401 and a non-scope
 * 403 resolve to null.
 */
export async function zoomApiRequest(
  accessToken: string,
  req: ZoomApiRequestSpec
): Promise<{ data: unknown } | null> {
  const result = await callZoomApi(accessToken, req);
  if ("rejected" in result) return null;
  return result;
}

type ZoomHealthSignal = {
  businessId: string;
  connectionId: string;
  status: "healthy" | "degraded" | "needs_reauth" | "missing_scope";
  httpStatus?: number | null;
  detail?: string | null;
  notify?: boolean;
  preserveMissingScope?: boolean;
  provider?: "zoom";
};

/**
 * Health rows are advisory. A write failure must not hide a finished refresh
 * or a finished API call: the new Zoom refresh token is already the only one
 * that works, and creating a meeting is not idempotent.
 */
/**
 * A finished Zoom reconnect. A listed scope that still omits the attendance
 * permission stays missing. A blank scope string is not proof it was added.
 */
export async function recordZoomReconnectHealth(
  businessId: string,
  connectionId: string,
  scope: string | null | undefined
): Promise<void> {
  if (zoomTokenLacksPastParticipantScope(scope)) {
    await noteZoomHealth({
      businessId,
      connectionId,
      status: "missing_scope",
      detail: ZOOM_PAST_PARTICIPANT_SCOPE,
      notify: false
    });
    return;
  }
  const blank = typeof scope !== "string" || scope.trim().length === 0;
  await noteZoomHealth({
    businessId,
    connectionId,
    status: "healthy",
    notify: false,
    preserveMissingScope: blank
  });
}

async function noteZoomHealth(signal: ZoomHealthSignal): Promise<void> {
  try {
    await recordProviderSignal({
      provider: "zoom",
      businessId: signal.businessId,
      connectionId: signal.connectionId,
      status: signal.status,
      httpStatus: signal.httpStatus,
      detail: signal.detail,
      notify: signal.notify,
      preserveMissingScope: signal.preserveMissingScope
    });
  } catch (err) {
    logger.warn("zoom connection health note failed", {
      businessId: signal.businessId,
      connectionId: signal.connectionId,
      status: signal.status,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

async function noteZoomRequestHealth(
  businessId: string,
  signal: Omit<ZoomHealthSignal, "businessId" | "connectionId" | "provider">
): Promise<void> {
  try {
    const row = await getZoomConnection(businessId);
    if (!row) return;
    await noteZoomHealth({ ...signal, businessId, connectionId: row.id });
  } catch (err) {
    logger.warn("zoom connection health note failed", {
      businessId,
      status: signal.status,
      error: err instanceof Error ? err.message : String(err)
    });
  }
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
  let result: ZoomApiCallResult;
  try {
    result = await callZoomApi(accessToken, req);
  } catch (err) {
    if (err instanceof ZoomApiError && err.code === "missing_scope") {
      await noteZoomRequestHealth(businessId, {
        status: "missing_scope",
        httpStatus: err.status,
        detail: "missing scope"
      });
      return null;
    }
    if (err instanceof ZoomApiError && isTransientProviderStatus(err.status)) {
      await noteZoomRequestHealth(businessId, {
        status: "degraded",
        httpStatus: err.status
      });
    }
    throw err;
  }
  // A 503 writes degraded. A later 2xx has to clear it, or the dashboard
  // stays on "Provider outage" and an old degraded_since makes the next
  // blip look like a six-hour outage. A 401 is a dead grant. A non-scope
  // 403 is not, and a success on one endpoint must not clear a missing
  // permission that belongs to a different scope.
  if ("rejected" in result) {
    if (result.health === "needs_reauth") {
      await noteZoomRequestHealth(businessId, {
        status: "needs_reauth",
        httpStatus: result.rejected,
        notify: false
      });
    }
    return null;
  }
  await noteZoomRequestHealth(businessId, {
    status: "healthy",
    notify: false,
    preserveMissingScope: true // pragma: allowlist secret
  });
  return result;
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
