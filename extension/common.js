/** Replaced by scripts/build-extension.ts with the live site origin. */
export const SITE_ORIGIN = "__SITE_ORIGIN__";

const SESSION_KEY = "ncw.session";
const LAST_BUSINESS_KEY = "ncw.lastBusinessByUser";

export async function loadSession() {
  const stored = await chrome.storage.local.get(SESSION_KEY);
  return stored[SESSION_KEY] ?? null;
}

export async function saveSession(session) {
  await chrome.storage.local.set({ [SESSION_KEY]: session });
}

export async function clearSession() {
  await chrome.storage.local.remove(SESSION_KEY);
}

export async function loadLastBusinessId(userId) {
  const stored = await chrome.storage.local.get(LAST_BUSINESS_KEY);
  const map = stored[LAST_BUSINESS_KEY] ?? {};
  return typeof map[userId] === "string" ? map[userId] : null;
}

export async function saveLastBusinessId(userId, businessId) {
  const stored = await chrome.storage.local.get(LAST_BUSINESS_KEY);
  const map = stored[LAST_BUSINESS_KEY] ?? {};
  map[userId] = businessId;
  await chrome.storage.local.set({ [LAST_BUSINESS_KEY]: map });
}

function base64url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export function randomUrlSafe(byteLength) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64url(bytes);
}

export async function codeChallengeFor(verifier) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

export async function api(path, options = {}, allowRefresh = true) {
  const session = await loadSession();
  const headers = new Headers(options.headers ?? {});
  if (options.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  if (session?.accessToken) headers.set("authorization", `Bearer ${session.accessToken}`);
  const response = await fetch(`${SITE_ORIGIN}${path}`, { ...options, headers });
  if (response.status === 401 && allowRefresh && session?.refreshToken) {
    const refreshed = await refreshSession(session);
    if (refreshed) return api(path, options, false);
  }
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.ok) {
    const message = body?.error?.message || "Request failed";
    const error = new Error(message);
    error.status = response.status;
    throw error;
  }
  return body.data;
}

async function refreshSession(session) {
  const response = await fetch(`${SITE_ORIGIN}/api/extension/auth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ grant_type: "refresh_token", refresh_token: session.refreshToken })
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.ok) {
    await clearSession();
    return false;
  }
  await saveSession({
    accessToken: body.data.accessToken,
    refreshToken: body.data.refreshToken,
    accessExpiresAt: Date.now() + body.data.expiresIn * 1000,
    userId: body.data.user.id,
    email: body.data.user.email
  });
  return true;
}
