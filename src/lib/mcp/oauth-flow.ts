/**
 * MCP OAuth 2.1 protocol: dynamic registration, authorization code + PKCE,
 * refresh, and revocation.
 *
 * Persistence is injected so the protocol can be tested without a database.
 * The Supabase implementation lives in oauth-store.ts. Routes pass
 * `supabaseMcpOAuthRepo()`.
 */

import { decryptIntegrationSecret, encryptIntegrationSecret } from "@/lib/integrations/secrets";
import { grantMatchesClient, type OAuthGrantClient } from "@/lib/mcp/grants";
import type { McpClient } from "@/lib/mcp/routes";
import {
  formatRefreshToken,
  isMcpOAuthAuthorizationId,
  MCP_ACCESS_TOKEN_TTL_SECONDS,
  MCP_AUTHORIZATION_TTL_MS,
  MCP_OAUTH_AUTHORIZATION_PREFIX,
  MCP_REFRESH_TOKEN_TTL_MS,
  newRefreshHmacKey,
  oauthError,
  parseRefreshToken,
  pkceS256Matches,
  randomToken,
  refreshCounterDecision,
  refreshMacMatches,
  secretsEqual,
  sha256Hex,
  signMcpAccessToken,
  type OAuthErrorBody
} from "@/lib/mcp/oauth-tokens";
import {
  findMcpOAuthAuthorizationByCodeHash,
  getMcpOAuthAuthorization,
  getMcpOAuthClient,
  getMcpOAuthGrant,
  hasLiveMcpOAuthGrant,
  insertMcpOAuthAuthorization,
  insertMcpOAuthClient,
  insertMcpOAuthGrant,
  listLiveMcpOAuthGrantClients,
  revokeMcpOAuthGrant,
  rotateMcpOAuthGrant,
  touchMcpOAuthGrantExpiry,
  transitionMcpOAuthAuthorization,
  type McpOAuthAuthorizationRow,
  type McpOAuthClientRow,
  type McpOAuthGrantRow
} from "@/lib/mcp/oauth-store";

export type McpOAuthRepo = {
  insertClient: typeof insertMcpOAuthClient;
  getClient: typeof getMcpOAuthClient;
  insertAuthorization: typeof insertMcpOAuthAuthorization;
  getAuthorization: typeof getMcpOAuthAuthorization;
  findAuthorizationByCodeHash: typeof findMcpOAuthAuthorizationByCodeHash;
  transitionAuthorization: typeof transitionMcpOAuthAuthorization;
  insertGrant: typeof insertMcpOAuthGrant;
  getGrant: typeof getMcpOAuthGrant;
  rotateGrant: typeof rotateMcpOAuthGrant;
  touchGrantExpiry: typeof touchMcpOAuthGrantExpiry;
  revokeGrant: typeof revokeMcpOAuthGrant;
  listLiveGrantClients: typeof listLiveMcpOAuthGrantClients;
  hasLiveGrant: typeof hasLiveMcpOAuthGrant;
};

export function supabaseMcpOAuthRepo(): McpOAuthRepo {
  return {
    insertClient: insertMcpOAuthClient,
    getClient: getMcpOAuthClient,
    insertAuthorization: insertMcpOAuthAuthorization,
    getAuthorization: getMcpOAuthAuthorization,
    findAuthorizationByCodeHash: findMcpOAuthAuthorizationByCodeHash,
    transitionAuthorization: transitionMcpOAuthAuthorization,
    insertGrant: insertMcpOAuthGrant,
    getGrant: getMcpOAuthGrant,
    rotateGrant: rotateMcpOAuthGrant,
    touchGrantExpiry: touchMcpOAuthGrantExpiry,
    revokeGrant: revokeMcpOAuthGrant,
    listLiveGrantClients: listLiveMcpOAuthGrantClients,
    hasLiveGrant: hasLiveMcpOAuthGrant
  };
}

export type OAuthResult = {
  status: number;
  body: OAuthErrorBody | Record<string, unknown>;
  headers?: Record<string, string>;
};

const TOKEN_HEADERS = { "cache-control": "no-store", pragma: "no-cache" };

function tokenResult(body: Record<string, unknown>): OAuthResult {
  return { status: 200, body, headers: TOKEN_HEADERS };
}

function fail(error: string, description: string, status: number): OAuthResult {
  const result = oauthError(error, description, status);
  return { status: result.status, body: result.body, headers: TOKEN_HEADERS };
}

const AUTH_METHODS = new Set(["none", "client_secret_post", "client_secret_basic"]);

export type RegisterInput = {
  redirectUris: string[];
  clientName?: string | null;
  clientUri?: string | null;
  logoUri?: string | null;
  grantTypes?: string[] | null;
  tokenEndpointAuthMethod?: string | null;
};

export async function registerMcpOAuthClient(
  input: RegisterInput,
  repo: McpOAuthRepo,
  nowMs: number
): Promise<OAuthResult> {
  const redirectUris = (input.redirectUris ?? []).map((u) => u.trim()).filter((u) => u.length > 0);
  if (redirectUris.length === 0) {
    return fail("invalid_client_metadata", "redirect_uris is required", 400);
  }
  for (const uri of redirectUris) {
    if (!redirectUriAllowed(uri)) {
      return fail(
        "invalid_redirect_uri",
        "redirect_uris must be https, loopback http, or a private app scheme",
        400
      );
    }
  }

  const requestedMethod = (input.tokenEndpointAuthMethod ?? "").trim();
  const method = requestedMethod.length > 0 ? requestedMethod : "none";
  if (!AUTH_METHODS.has(method)) {
    return fail("invalid_client_metadata", "unsupported token_endpoint_auth_method", 400);
  }

  const requestedGrants = (input.grantTypes ?? []).filter((g) => g === "authorization_code" || g === "refresh_token");
  const grantTypes = requestedGrants.length > 0 ? requestedGrants : ["authorization_code", "refresh_token"];
  if (!grantTypes.includes("refresh_token")) grantTypes.push("refresh_token");
  if (!grantTypes.includes("authorization_code")) grantTypes.unshift("authorization_code");

  const secret = method === "none" ? null : randomToken("ncwcs_");
  const created = await repo.insertClient({
    clientName: blankToNull(input.clientName),
    clientUri: blankToNull(input.clientUri),
    logoUri: blankToNull(input.logoUri),
    redirectUris,
    grantTypes,
    tokenEndpointAuthMethod: method,
    clientSecretHash: secret ? sha256Hex(secret) : null
  });

  const body: Record<string, unknown> = {
    client_id: created.id,
    client_id_issued_at: Math.floor(nowMs / 1000),
    client_secret_expires_at: 0,
    redirect_uris: created.redirectUris,
    grant_types: created.grantTypes,
    token_endpoint_auth_method: created.tokenEndpointAuthMethod,
    client_name: created.clientName
  };
  if (secret) body.client_secret = secret;
  return { status: 201, body, headers: TOKEN_HEADERS };
}

function blankToNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

const BLOCKED_REDIRECT_SCHEMES = new Set(["javascript", "data", "file", "blob", "vbscript"]);

/**
 * https anywhere, http only on loopback, and private URI schemes for native
 * apps (cursor://, grokbot://). javascript:, data:, and file: are rejected.
 */
function redirectUriAllowed(uri: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol === "http:") {
    return parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  }
  const scheme = parsed.protocol.slice(0, -1);
  // The URL parser already rejected malformed schemes. Block the ones that
  // run code or read local files. Private app schemes (cursor://) stay.
  return !BLOCKED_REDIRECT_SCHEMES.has(scheme);
}

export type SignedInUser = {
  userId: string;
  email: string;
  /**
   * Browser session AAL at this step. aal2 is MFA. Absent or null is not
   * MFA, and a cross-business connector grant will refuse it.
   */
  sessionAal?: "aal1" | "aal2" | null;
};

export type AuthorizeInput = {
  responseType: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope: string;
  state: string | null;
  resource: string | null;
};

export type AuthorizeOutcome =
  | { kind: "redirect"; url: string }
  | { kind: "consent"; authorizationId: string }
  | { kind: "error"; status: number; body: OAuthErrorBody };

/**
 * Start the authorization code flow for a signed-in user.
 *
 * A client the user already approved skips the consent screen and returns
 * a redirect carrying the code. A new client id (Cursor re-registers on
 * every fresh connect) still shows consent.
 */
export async function beginMcpAuthorization(
  input: AuthorizeInput,
  user: SignedInUser,
  repo: McpOAuthRepo,
  nowMs: number
): Promise<AuthorizeOutcome> {
  if (!user.email.trim()) {
    return { kind: "error", ...oauthError("access_denied", "This account has no email", 400) };
  }
  if (input.responseType !== "code") {
    return { kind: "error", ...oauthError("unsupported_response_type", "response_type must be code", 400) };
  }
  const client = await repo.getClient(input.clientId);
  if (!client) {
    return { kind: "error", ...oauthError("invalid_client", "Unknown client", 400) };
  }
  if (!client.redirectUris.includes(input.redirectUri)) {
    return { kind: "error", ...oauthError("invalid_request", "redirect_uri is not registered", 400) };
  }
  if (input.codeChallengeMethod !== "S256" || input.codeChallenge.trim().length === 0) {
    return redirectError(input.redirectUri, input.state, "invalid_request", "S256 PKCE is required");
  }

  const scope = input.scope.trim().length > 0 ? input.scope.trim() : "openid email offline_access";
  const authorization: McpOAuthAuthorizationRow = {
    id: `${MCP_OAUTH_AUTHORIZATION_PREFIX}${cryptoRandomUuid()}`,
    clientId: client.id,
    userId: user.userId,
    email: user.email.trim(),
    redirectUri: input.redirectUri,
    scope,
    resource: blankToNull(input.resource),
    state: input.state,
    codeChallenge: input.codeChallenge.trim(),
    codeChallengeMethod: "S256",
    codeHash: null,
    status: "pending",
    expiresAt: new Date(nowMs + MCP_AUTHORIZATION_TTL_MS).toISOString(),
    sessionAal: user.sessionAal === "aal1" || user.sessionAal === "aal2" ? user.sessionAal : null
  };
  await repo.insertAuthorization(authorization);

  if (await repo.hasLiveGrant(user.userId, client.id)) {
    const approved = await approveAuthorization(authorization, repo);
    if (approved.kind === "redirect") return approved;
    return {
      kind: "error",
      status: approved.status,
      body: { error: "invalid_request", error_description: approved.message }
    };
  }
  return { kind: "consent", authorizationId: authorization.id };
}

function cryptoRandomUuid(): string {
  return globalThis.crypto.randomUUID();
}

function redirectError(
  redirectUri: string,
  state: string | null,
  error: string,
  description: string
): AuthorizeOutcome {
  return { kind: "redirect", url: callbackUrl(redirectUri, { error, error_description: description, state }) };
}

function callbackUrl(
  redirectUri: string,
  params: { code?: string; state?: string | null; error?: string; error_description?: string }
): string {
  const url = new URL(redirectUri);
  if (params.code) url.searchParams.set("code", params.code);
  if (params.error) url.searchParams.set("error", params.error);
  if (params.error_description) url.searchParams.set("error_description", params.error_description);
  if (params.state) url.searchParams.set("state", params.state);
  return url.toString();
}

export type ConsentView =
  | { kind: "invalid"; message: string }
  | { kind: "ready"; clientName: string; scopes: string[] };

export async function loadMcpConsent(
  authorizationId: string,
  user: SignedInUser,
  repo: McpOAuthRepo,
  nowMs = Date.now()
): Promise<ConsentView> {
  if (!isMcpOAuthAuthorizationId(authorizationId)) {
    return { kind: "invalid", message: "Unknown authorization request" };
  }
  const row = await repo.getAuthorization(authorizationId);
  if (!row || row.userId !== user.userId || row.status !== "pending") {
    return { kind: "invalid", message: "This authorization request is invalid or has expired" };
  }
  if (Date.parse(row.expiresAt) <= nowMs) {
    return { kind: "invalid", message: "This authorization request is invalid or has expired" };
  }
  const client = await repo.getClient(row.clientId);
  const scopes = row.scope.split(" ").filter((s) => s.trim().length > 0);
  return { kind: "ready", clientName: client?.clientName?.trim() || "An app", scopes };
}

export type DecisionOutcome =
  | { kind: "redirect"; url: string }
  | { kind: "error"; status: number; message: string };

export async function decideMcpAuthorization(
  authorizationId: string,
  decision: "approve" | "deny",
  user: SignedInUser,
  repo: McpOAuthRepo,
  nowMs: number
): Promise<DecisionOutcome> {
  const row = await repo.getAuthorization(authorizationId);
  if (!row || row.userId !== user.userId) {
    return { kind: "error", status: 400, message: "This authorization request is invalid or has expired" };
  }
  if (row.status !== "pending" || Date.parse(row.expiresAt) <= nowMs) {
    return { kind: "error", status: 400, message: "This authorization request is invalid or has expired" };
  }
  if (decision === "deny") {
    const denied = await repo.transitionAuthorization(authorizationId, "pending", { status: "denied" });
    if (!denied) {
      return { kind: "error", status: 400, message: "This authorization request is invalid or has expired" };
    }
    return {
      kind: "redirect",
      url: callbackUrl(row.redirectUri, {
        error: "access_denied",
        error_description: "The request was denied",
        state: row.state
      })
    };
  }
  // The click is the assurance that matters. The user may have finished
  // MFA after the pending row was created.
  return approveAuthorization(
    { ...row, sessionAal: user.sessionAal === "aal1" || user.sessionAal === "aal2" ? user.sessionAal : null },
    repo
  );
}

async function approveAuthorization(
  row: McpOAuthAuthorizationRow,
  repo: McpOAuthRepo
): Promise<DecisionOutcome> {
  const code = randomToken("ncwac_");
  const approved = await repo.transitionAuthorization(row.id, "pending", {
    status: "approved",
    codeHash: sha256Hex(code),
    sessionAal: row.sessionAal
  });
  if (!approved) {
    return { kind: "error", status: 400, message: "This authorization request is invalid or has expired" };
  }
  return {
    kind: "redirect",
    url: callbackUrl(row.redirectUri, { code, state: row.state })
  };
}

export type ClientCredentials = {
  clientId: string;
  clientSecret: string | null;
};

export function clientCredentialsFromRequest(
  authorizationHeader: string | null,
  form: URLSearchParams
): ClientCredentials | null {
  const header = authorizationHeader?.trim() ?? "";
  if (header.toLowerCase().startsWith("basic ")) {
    const decoded = Buffer.from(header.slice(6).trim(), "base64").toString("utf8");
    const separator = decoded.indexOf(":");
    if (separator <= 0) return null;
    let clientId: string;
    let clientSecret: string;
    try {
      clientId = decodeURIComponent(decoded.slice(0, separator)).trim();
      clientSecret = decodeURIComponent(decoded.slice(separator + 1));
    } catch {
      return null;
    }
    if (!clientId) return null;
    return { clientId, clientSecret: clientSecret.length > 0 ? clientSecret : null };
  }
  const clientId = form.get("client_id")?.trim() ?? "";
  if (!clientId) return null;
  const secret = form.get("client_secret")?.trim() ?? "";
  return { clientId, clientSecret: secret.length > 0 ? secret : null };
}

async function authenticateClient(
  credentials: ClientCredentials,
  repo: McpOAuthRepo
): Promise<McpOAuthClientRow | OAuthResult> {
  const client = await repo.getClient(credentials.clientId);
  if (!client) return fail("invalid_client", "Unknown client", 401);
  if (client.tokenEndpointAuthMethod === "none") {
    if (credentials.clientSecret) return fail("invalid_client", "Public client does not use a secret", 401);
    return client;
  }
  if (!credentials.clientSecret || !client.clientSecretHash) {
    return fail("invalid_client", "Client authentication required", 401);
  }
  if (!secretsMatchHash(credentials.clientSecret, client.clientSecretHash)) {
    return fail("invalid_client", "Client authentication failed", 401);
  }
  return client;
}

function secretsMatchHash(secret: string, hash: string): boolean {
  return secretsEqual(sha256Hex(secret), hash);
}

function isOAuthResult(value: McpOAuthClientRow | OAuthResult): value is OAuthResult {
  return "status" in value && "body" in value;
}

export async function handleMcpTokenRequest(
  form: URLSearchParams,
  credentials: ClientCredentials | null,
  issuer: string,
  repo: McpOAuthRepo,
  nowMs: number
): Promise<OAuthResult> {
  if (!credentials) return fail("invalid_client", "client_id is required", 401);
  const clientOrError = await authenticateClient(credentials, repo);
  if (isOAuthResult(clientOrError)) return clientOrError;
  const grantType = form.get("grant_type")?.trim() ?? "";
  if (grantType !== "authorization_code" && grantType !== "refresh_token") {
    return fail("unsupported_grant_type", "grant_type must be authorization_code or refresh_token", 400);
  }
  if (!clientOrError.grantTypes.includes(grantType)) {
    return fail("unauthorized_client", "This client cannot use that grant_type", 400);
  }
  if (grantType === "authorization_code") {
    return authorizationCodeGrant(form, clientOrError, issuer, repo, nowMs);
  }
  return refreshGrant(form, clientOrError, issuer, repo, nowMs);
}

async function authorizationCodeGrant(
  form: URLSearchParams,
  client: McpOAuthClientRow,
  issuer: string,
  repo: McpOAuthRepo,
  nowMs: number
): Promise<OAuthResult> {
  const code = form.get("code")?.trim() ?? "";
  const redirectUri = form.get("redirect_uri")?.trim() ?? "";
  const verifier = form.get("code_verifier")?.trim() ?? "";
  const resource = blankToNull(form.get("resource"));
  if (!code || !redirectUri || !verifier) {
    return fail("invalid_request", "code, redirect_uri, and code_verifier are required", 400);
  }
  const found = await repo.findAuthorizationByCodeHash(sha256Hex(code));
  if (!found) return fail("invalid_grant", "Authorization code is invalid", 400);
  if (found.clientId !== client.id) return fail("invalid_grant", "Authorization code is invalid", 400);
  if (found.redirectUri !== redirectUri) return fail("invalid_grant", "redirect_uri does not match", 400);
  if (found.status !== "approved") return fail("invalid_grant", "Authorization code is invalid", 400);
  if (Date.parse(found.expiresAt) <= nowMs) return fail("invalid_grant", "Authorization code has expired", 400);
  if (!found.codeHash || sha256Hex(code) !== found.codeHash) {
    return fail("invalid_grant", "Authorization code is invalid", 400);
  }
  if (!pkceS256Matches(verifier, found.codeChallenge)) {
    return fail("invalid_grant", "PKCE verification failed", 400);
  }
  if (resource && found.resource && resource !== found.resource) {
    return fail("invalid_grant", "resource does not match the authorization", 400);
  }
  const consumed = await repo.transitionAuthorization(found.id, "approved", { status: "consumed" });
  if (!consumed) return fail("invalid_grant", "Authorization code has already been used", 400);

  const audience = resource || found.resource || `${issuer}/api/mcp`;
  return issueGrantTokens(
    {
      clientId: client.id,
      userId: found.userId,
      email: found.email,
      scope: found.scope,
      resource: audience,
      sessionAal: found.sessionAal
    },
    issuer,
    repo,
    nowMs
  );
}

async function issueGrantTokens(
  input: {
    clientId: string;
    userId: string;
    email: string;
    scope: string;
    resource: string;
    sessionAal: "aal1" | "aal2" | null;
  },
  issuer: string,
  repo: McpOAuthRepo,
  nowMs: number
): Promise<OAuthResult> {
  const hmacKey = newRefreshHmacKey();
  const encrypted = encryptIntegrationSecret(hmacKey);
  if (!encrypted) return fail("server_error", "Could not protect the refresh token", 500);
  const expiresAt = new Date(nowMs + MCP_REFRESH_TOKEN_TTL_MS).toISOString();
  const grant = await repo.insertGrant({
    clientId: input.clientId,
    userId: input.userId,
    email: input.email,
    scope: input.scope,
    resource: input.resource,
    hmacKeyEncrypted: encrypted,
    counter: 1,
    rotatedAt: new Date(nowMs).toISOString(),
    expiresAt,
    sessionAal: input.sessionAal
  });
  return tokensForGrant(grant, hmacKey, issuer, nowMs);
}

function tokensForGrant(
  grant: McpOAuthGrantRow,
  hmacKey: string,
  issuer: string,
  nowMs: number
): OAuthResult {
  const access = signMcpAccessToken(
    {
      issuer,
      userId: grant.userId,
      email: grant.email,
      aud: grant.resource ?? `${issuer}/api/mcp`,
      scope: grant.scope,
      clientId: grant.clientId,
      sessionAal: grant.sessionAal
    },
    nowMs
  );
  if (!access) return fail("server_error", "Could not sign an access token", 500);
  return tokenResult({
    access_token: access,
    token_type: "Bearer",
    expires_in: MCP_ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: formatRefreshToken(grant.id, grant.counter, hmacKey),
    scope: grant.scope
  });
}

async function refreshGrant(
  form: URLSearchParams,
  client: McpOAuthClientRow,
  issuer: string,
  repo: McpOAuthRepo,
  nowMs: number
): Promise<OAuthResult> {
  const presented = form.get("refresh_token")?.trim() ?? "";
  const parsed = parseRefreshToken(presented);
  if (!parsed) return fail("invalid_grant", "refresh_token is invalid", 400);
  const grant = await repo.getGrant(parsed.grantId);
  if (!grant || grant.revokedAt) return fail("invalid_grant", "refresh_token is invalid", 400);
  if (grant.clientId !== client.id) return fail("invalid_grant", "refresh_token is invalid", 400);
  if (Date.parse(grant.expiresAt) <= nowMs) return fail("invalid_grant", "refresh_token has expired", 400);
  const hmacKey = decryptIntegrationSecret(grant.hmacKeyEncrypted);
  if (!hmacKey || !refreshMacMatches(parsed.grantId, parsed.counter, hmacKey, parsed.mac)) {
    return fail("invalid_grant", "refresh_token is invalid", 400);
  }

  const decision = refreshCounterDecision(parsed.counter, grant.counter);
  if (decision === "reject") return fail("invalid_grant", "refresh_token is invalid", 400);

  const expiresAt = new Date(nowMs + MCP_REFRESH_TOKEN_TTL_MS).toISOString();
  if (decision === "replay") {
    await repo.touchGrantExpiry(grant.id, expiresAt);
    return tokensForGrant({ ...grant, expiresAt }, hmacKey, issuer, nowMs);
  }

  const rotated = await repo.rotateGrant(grant.id, grant.counter, {
    counter: grant.counter + 1,
    rotatedAt: new Date(nowMs).toISOString(),
    expiresAt
  });
  if (rotated) return tokensForGrant(rotated, hmacKey, issuer, nowMs);

  // Lost the compare-and-swap to a concurrent refresh. The counter moved.
  // Replay the winner instead of revoking the grant.
  const again = await repo.getGrant(grant.id);
  if (!again || again.revokedAt || Date.parse(again.expiresAt) <= nowMs) {
    return fail("invalid_grant", "refresh_token is invalid", 400);
  }
  if (refreshCounterDecision(parsed.counter, again.counter) !== "replay") {
    return fail("invalid_grant", "refresh_token is invalid", 400);
  }
  const againKey = decryptIntegrationSecret(again.hmacKeyEncrypted);
  if (!againKey) return fail("invalid_grant", "refresh_token is invalid", 400);
  await repo.touchGrantExpiry(again.id, expiresAt);
  return tokensForGrant({ ...again, expiresAt }, againKey, issuer, nowMs);
}

export async function handleMcpRevocationRequest(
  form: URLSearchParams,
  credentials: ClientCredentials | null,
  repo: McpOAuthRepo,
  nowMs: number
): Promise<OAuthResult> {
  // RFC 7009: the response is 200 even when the token was already dead, so
  // a caller cannot probe which tokens exist.
  if (!credentials) return { status: 200, body: {} };
  const clientOrError = await authenticateClient(credentials, repo);
  if (isOAuthResult(clientOrError)) return { status: 200, body: {} };
  const token = form.get("token")?.trim() ?? "";
  const parsed = parseRefreshToken(token);
  if (!parsed) return { status: 200, body: {} };
  const grant = await repo.getGrant(parsed.grantId);
  if (!grant || grant.clientId !== clientOrError.id || grant.revokedAt) return { status: 200, body: {} };
  const hmacKey = decryptIntegrationSecret(grant.hmacKeyEncrypted);
  if (!hmacKey || !refreshMacMatches(parsed.grantId, parsed.counter, hmacKey, parsed.mac)) {
    return { status: 200, body: {} };
  }
  if (refreshCounterDecision(parsed.counter, grant.counter) === "reject") return { status: 200, body: {} };
  await repo.revokeGrant(grant.id, new Date(nowMs).toISOString());
  return { status: 200, body: {} };
}

/**
 * Disconnect button: revoke this user's live grants whose registered client
 * looks like the assistant. Unknown clients are left alone, same rule as
 * the Supabase grant revoke.
 */
export async function revokeStoredMcpOAuthGrants(
  userId: string,
  mcpClient: McpClient,
  repo: McpOAuthRepo,
  nowMs: number
): Promise<number> {
  const rows = await repo.listLiveGrantClients(userId);
  let revoked = 0;
  for (const row of rows) {
    const client: OAuthGrantClient = { id: row.grantId, name: row.clientName, uri: row.clientUri };
    if (!grantMatchesClient(client, mcpClient)) continue;
    if (await repo.revokeGrant(row.grantId, new Date(nowMs).toISOString())) revoked += 1;
  }
  return revoked;
}

/** Dynamic client registration body (RFC 7591 JSON). Null when it is not an object. */
export function registerInputFromJson(raw: string): RegisterInput | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const body = parsed as Record<string, unknown>;
  const redirectUris = Array.isArray(body.redirect_uris)
    ? body.redirect_uris.filter((u): u is string => typeof u === "string")
    : [];
  const grantTypes = Array.isArray(body.grant_types)
    ? body.grant_types.filter((g): g is string => typeof g === "string")
    : null;
  return {
    redirectUris,
    clientName: typeof body.client_name === "string" ? body.client_name : null,
    clientUri: typeof body.client_uri === "string" ? body.client_uri : null,
    logoUri: typeof body.logo_uri === "string" ? body.logo_uri : null,
    grantTypes,
    tokenEndpointAuthMethod:
      typeof body.token_endpoint_auth_method === "string" ? body.token_endpoint_auth_method : null
  };
}

export function readOAuthFormBody(contentType: string | null, raw: string): URLSearchParams {
  if ((contentType ?? "").toLowerCase().includes("application/json")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return new URLSearchParams();
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return new URLSearchParams();
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") params.set(key, value);
      else if (typeof value === "number" || typeof value === "boolean") params.set(key, String(value));
    }
    return params;
  }
  return new URLSearchParams(raw);
}

export function authorizationServerMetadata(issuer: string): Record<string, unknown> {
  const base = issuer.replace(/\/+$/, "");
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/api/oauth/token`,
    registration_endpoint: `${base}/api/oauth/register`,
    revocation_endpoint: `${base}/api/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    revocation_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    scopes_supported: ["openid", "email", "profile", "offline_access"]
  };
}

