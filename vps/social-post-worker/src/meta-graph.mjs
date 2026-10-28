// Meta Graph API client subset for the per-tenant VPS social-post worker.
//
// Port of the publishing-relevant slice of src/lib/meta/client.ts (Graph
// v25.0). Deliberately dependency-free apart from Node's built-in fetch:
// the worker container must not inherit the Next.js server runtime.
//
// Semantics mirror the central client exactly:
//   - 15 s request timeout via AbortController; a timeout maps to
//     "upstream_timeout", any other transport failure to
//     "upstream_unreachable".
//   - A non-2xx response parses Meta's error body for error.code /
//     error.error_subcode, because the HTTP status alone cannot tell a dead
//     token (190) from a gone object (100): both are 400s.
//   - fetch is injectable so tests never touch the network.
//
// What this module does NOT port (central-only concerns, Phase B):
//   - OAuth flows, token exchange, page listing, subscriptions.
//   - pageTokenGrantsPermission (the /me/permissions + /debug_token dance):
//     the VPS worker publishes with the stored page token and treats a 190
//     as the signal to flag the connection, instead of pre-checking scopes.

export const META_GRAPH_VERSION = "v25.0";
export const META_GRAPH_BASE_URL = `https://graph.facebook.com/${META_GRAPH_VERSION}`;
export const META_REQUEST_TIMEOUT_MS = 15_000;

/** Meta's error code for an expired/invalidated access token. */
export const META_ERROR_CODE_BAD_TOKEN = 190;
/** Meta's error code for an object that does not exist. */
export const META_ERROR_CODE_UNKNOWN_OBJECT = 100;

/**
 * Meta's permission-denied codes. These do NOT on their own mean the app
 * lacks an App Review approval: Meta reuses them for a tenant-revoked
 * scope, so a caller may only read them as an approval gap where it
 * independently knows that is the cause.
 */
export const META_ERROR_CODES_PERMISSION_DENIED = new Set([
  10, // "Application does not have permission for this action"
  200, // "(#200) App does not have <permission> permission"
  299, // permission error on a specific edge
]);

export class MetaApiError extends Error {
  /**
   * @param {string} code "request_failed" | "upstream_timeout" | "upstream_unreachable"
   * @param {string} message human-readable detail
   * @param {number} [status] HTTP status, when the call reached Meta
   * @param {number} [metaCode] Meta's own error.code from the response body
   * @param {number} [metaSubcode] Meta's own error.error_subcode
   */
  constructor(code, message, status, metaCode, metaSubcode) {
    super(message);
    this.name = "MetaApiError";
    this.code = code;
    this.status = status;
    this.metaCode = metaCode;
    this.metaSubcode = metaSubcode;
  }
}

/** True when Meta refused because the TOKEN is dead (code 190 only). */
export function isMetaTokenDead(err) {
  return err instanceof MetaApiError && err.metaCode === META_ERROR_CODE_BAD_TOKEN;
}

/** True when Meta refused because the APP lacks the permission. */
export function isMetaPermissionDenied(err) {
  return (
    err instanceof MetaApiError &&
    err.metaCode !== undefined &&
    META_ERROR_CODES_PERMISSION_DENIED.has(err.metaCode)
  );
}

/**
 * True when the publish call's outcome is unknowable: it threw AFTER Meta
 * may have published (timeout, dropped response). Callers must leave the
 * row `publishing` and let container-status resolution decide; stamping
 * failed here would invite a duplicate re-schedule.
 */
export function isAmbiguousGraphError(err) {
  return (
    err instanceof MetaApiError &&
    (err.code === "upstream_timeout" || err.code === "upstream_unreachable")
  );
}

async function graphRequest(path, params, options = {}) {
  const method = options.method ?? "GET";
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = new URL(`${META_GRAPH_BASE_URL}${path}`);
  for (const [k, v] of Object.entries(params)) {
    url.searchParams.set(k, v);
  }

  const ac = new AbortController();
  const timeout = setTimeout(() => ac.abort(), META_REQUEST_TIMEOUT_MS);
  let res;
  try {
    res = await fetchImpl(url.toString(), { method, signal: ac.signal });
  } catch (err) {
    const aborted = err?.name === "AbortError";
    throw new MetaApiError(
      aborted ? "upstream_timeout" : "upstream_unreachable",
      aborted ? "Meta Graph API timed out" : "Meta Graph API unreachable",
    );
  } finally {
    clearTimeout(timeout);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let metaCode;
    let metaSubcode;
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed?.error?.code === "number") metaCode = parsed.error.code;
      if (typeof parsed?.error?.error_subcode === "number") {
        metaSubcode = parsed.error.error_subcode;
      }
    } catch {
      // Non-JSON error body (HTML error page, empty): codes stay undefined.
    }
    throw new MetaApiError(
      "request_failed",
      `Meta Graph API call failed: ${path} (${res.status})`,
      res.status,
      metaCode,
      metaSubcode,
    );
  }
  return res.json();
}

/**
 * Step 1 of the Instagram two-step: POST /{ig_user_id}/media.
 * Returns the media container id. The caller must persist it BEFORE any
 * publish call, so an interrupted publish can be resolved truthfully.
 */
export async function createInstagramMediaContainer(
  igUserId,
  pageToken,
  imageUrl,
  caption,
  options = {},
) {
  const payload = await graphRequest(
    `/${igUserId}/media`,
    { image_url: imageUrl, caption, access_token: pageToken },
    { method: "POST", fetchImpl: options.fetchImpl },
  );
  const id = payload?.id;
  if (typeof id !== "string" || id.length === 0) {
    throw new MetaApiError(
      "request_failed",
      "Instagram media container returned no id",
    );
  }
  return id;
}

/**
 * A media container's publish state (GET /{creation_id}?fields=status_code).
 * PUBLISHED means the post is live even if our publish call's response was
 * lost: the stale-publish pass uses this to resolve interrupted publishes
 * truthfully instead of guessing.
 */
export async function getInstagramContainerStatus(
  creationId,
  pageToken,
  options = {},
) {
  const payload = await graphRequest(
    `/${creationId}`,
    { fields: "status_code", access_token: pageToken },
    { fetchImpl: options.fetchImpl },
  );
  const status = payload?.status_code;
  return typeof status === "string" ? status : "";
}

/**
 * Step 2: publish a previously created container. Returns the published
 * media id (the permalink handle). A container publishes at most once, so
 * this call is safe to retry through the in-flight resolver.
 */
export async function publishInstagramMedia(
  igUserId,
  pageToken,
  creationId,
  options = {},
) {
  const payload = await graphRequest(
    `/${igUserId}/media_publish`,
    { creation_id: creationId, access_token: pageToken },
    { method: "POST", fetchImpl: options.fetchImpl },
  );
  const id = payload?.id;
  if (typeof id !== "string" || id.length === 0) {
    throw new MetaApiError(
      "request_failed",
      "Instagram media publish returned no id",
    );
  }
  return id;
}

/**
 * Publish one photo to a Facebook Page (POST /{page_id}/photos). Meta
 * downloads `imageUrl`, so it must be a public https URL. Returns the
 * photo id and the feed story id (`post_id`). When Meta omits `post_id`,
 * the photo id is the handle we store.
 */
export async function publishFacebookPagePhoto(
  pageId,
  pageToken,
  imageUrl,
  caption,
  options = {},
) {
  const payload = await graphRequest(
    `/${pageId}/photos`,
    { url: imageUrl, caption, published: "true", access_token: pageToken },
    { method: "POST", fetchImpl: options.fetchImpl },
  );
  const photoId = typeof payload?.id === "string" ? payload.id : "";
  if (!photoId) {
    throw new MetaApiError(
      "request_failed",
      "Facebook Page photo returned no id",
    );
  }
  const postId =
    typeof payload?.post_id === "string" && payload.post_id.length > 0
      ? payload.post_id
      : photoId;
  return { photoId, postId };
}

/**
 * Best-effort (never throws): the live post's public URL, so the
 * dashboard can link straight to it. Callers swallow failures.
 */
export async function getInstagramMediaPermalink(
  igMediaId,
  pageToken,
  options = {},
) {
  const payload = await graphRequest(
    `/${igMediaId}`,
    { fields: "permalink", access_token: pageToken },
    { fetchImpl: options.fetchImpl },
  );
  const permalink = payload?.permalink;
  return typeof permalink === "string" ? permalink : null;
}
